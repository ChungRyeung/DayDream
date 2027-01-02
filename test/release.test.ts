import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { backup } from 'node:sqlite'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { setTimeout as pause, setImmediate as next } from 'node:timers/promises'
import type { RunInput } from '../shared/contracts.ts'
import { sha } from '../shared/local.ts'
import { Store } from '../daemon/store.ts'
import { transferProfile } from '../daemon/transition.ts'
import { exportFile } from '../daemon/export.ts'
import { mobileFixture, original, fixed } from './fixtures/mobile.ts'

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(join(import.meta.dirname, 'recovery-drill-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const [home, project, out] = ['private', 'project', 'export'].map((name) => join(root, name))
  for (const location of [home, project, out]) await fs.mkdir(location)
  const source = join(project, 'total.mjs')
  await fs.writeFile(source, original)
  return { home, project, out, source }
}

test('source export checks runtime imports, lazy features and styles before writing the destination', async (t) => {
  const { out } = await fixture(t)
  const root = join(import.meta.dirname, '..')
  const stage = join(out, 'source')
  const pack = (cwd: string, output: string) => spawnSync(
    process.execPath, ['tools/release.mjs', '--source', output],
    { cwd, windowsHide: true, encoding: 'utf8', timeout: 15000 },
  )
  const result = pack(root, stage)
  assert.equal(result.status, 0, result.stderr)
  const manifest = join(stage, 'tools', 'release-files.json')
  const names: string[] = JSON.parse(await fs.readFile(manifest, 'utf8'))
  assert.deepEqual((await fs.readdir(stage)).sort(), [...new Set(names.map(n => n.split('/')[0]))].sort())
  for (const [i, missing] of ['daemon/private-worktree.ts', 'cli/project-registration.ts', 'web/split.css'].entries()) {
    assert.ok(names.includes(missing))
    const destination = join(out, 'invalid-' + i)
    // Leave the file physically present. An omitted export must fail even
    // when development imports could resolve against the working tree.
    await fs.writeFile(manifest, JSON.stringify(names.filter(n => n !== missing)))
    const refused = pack(stage, destination)
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /Missing dependency in/)
    assert.ok(refused.stderr.includes(missing.split('/').at(-1)!), refused.stderr)
    await assert.rejects(fs.access(destination), { code: 'ENOENT' })
  }
})

test('V38 · SQLite FULL rolls back claim, partial proposal and event together; no retry on restart', async (t) => {
  const { home, project, source } = await fixture(t)
  const input: RunInput = {
    recipe: 'single',
    dir: project,
    files: ['total.mjs'],
    tests: [],
    goal: '배송비 점검',
    base: 'current',
    scope: 'proposal_only',
    expectedHash: sha(original),
    allowSend: true,
  }
  const started = randomUUID(),
    failed = randomUUID()
  const store = new Store(home)
  let id: string
  try {
    const live = store.claim(started, 'run', project, input, () => store.create(started, input))
    id = live.receipt.runId
    const before = store.advance(id, { state: 'running', phase: 'model', delivery: 'accepted' })
    const events = store.events(undefined, 0)
    // The limit is local to this connection. Force a real SQLITE_FULL with
    // a small overflow record without filling the user's drive.
    const pages = Number(store.db.prepare('PRAGMA page_count').get()?.page_count)
    assert.ok(Number.isSafeInteger(pages) && pages > 0)
    store.db.exec('PRAGMA max_page_count=' + pages)
    const large = 'x'.repeat(128 * 1024)
    const full = { status: 507, message: 'PROFILE_NO_SPACE' }
    assert.throws(
      () =>
        store.claim(failed, 'run', project, input, () => {
          const next = store.create(failed, input)
          return { id: next.id, actionResult: large }
        }),
      full,
    )
    assert.equal(store.db.isTransaction, false)
    assert.equal(store.receipt(failed), undefined)
    assert.throws(
      () => store.advance(id, { state: 'proposal_ready', phase: 'complete', patchHash: sha(large) }, large),
      full,
    )
    assert.equal(store.db.isTransaction, false)
    assert.deepEqual(store.list(), [before])
    assert.deepEqual(store.events(undefined, 0), events)
    assert.deepEqual(store.receipt(started), live.receipt)
    assert.throws(() => store.patch(id), /NO_PATCH/)
  } finally {
    store.close()
  }
  const restarted = new Store(home)
  try {
    assert.equal(restarted.db.prepare('PRAGMA quick_check').get()?.quick_check, 'ok')
    assert.equal(restarted.receipt(failed), undefined)
    assert.equal(restarted.get(id).delivery, 'unknown')
    assert.equal(restarted.get(id).reason, 'DAEMON_RESTARTED')
    assert.equal(restarted.claim(started, 'run', project, input, () => assert.fail('duplicate')).fresh, false)
    assert.equal(restarted.list().length, 1)
    assert.equal(await fs.readFile(source, 'utf8'), original)
  } finally {
    restarted.close()
  }
})

test('V91 · no space before patch, report or backup export never publishes a partial directory entry', async (t) => {
  const { home, project, source, out } = await fixture(t)
  const old = join(out, 'existing.json')
  await fs.writeFile(old, 'unchanged')
  const disk = t.mock.method(fs, 'statfs', async () => ({ bavail: 0n, bsize: 4096n }))
  try {
    syncBuiltinESMExports()
    for (const kind of ['patch', 'report', 'backup'] as const) {
      const destination = join(out, kind === 'patch' ? 'fix.patch' : kind + '.json')
      await assert.rejects(
        exportFile({ kind, destination, roots: [project], home, data: '{}' }),
        /EXPORT_NO_SPACE/,
      )
    }
    assert.equal(disk.mock.callCount(), 3)
    assert.deepEqual(await fs.readdir(out), ['existing.json'])
    assert.equal(await fs.readFile(old, 'utf8'), 'unchanged')
    assert.equal(await fs.readFile(source, 'utf8'), original)
  } finally {
    disk.mock.restore()
    syncBuiltinESMExports()
  }
})

test('V38 · in-flight call, repeated observation, online WAL backup, owner cancellation and isolated restart', async (t) => {
  const { home: cold } = await fixture(t)
  const f = await mobileFixture()
  t.after(f.close)
  let calls = 0,
    aborts = 0
  f.engine.model = async ({ signal, onSession }) => {
    calls++
    onSession('release-drill')
    // Hold the dispatch at its accepted boundary, not for a fixed wall time.
    await new Promise<never>((_, reject) => {
      const abort = () => {
        aborts++
        reject(signal.reason)
      }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    })
    throw Error('UNREACHABLE')
  }
  const input = { dir: f.dir, files: f.files, tests: [], base: 'current' }
  const preview = await f.api('preview', input)
  const request = {
    ...input,
    goal: '배송비 점검',
    recipe: 'single',
    scope: 'proposal_only',
    allowSend: true,
    expectedHash: preview.baseHash,
  }
  const { id, requestKey } = await f.api('runs', request)
  for (let i = 0; i < 400 && f.store.get(id).delivery !== 'accepted'; i++) await pause(25)
  const live = f.store.get(id)
  assert.equal(live.delivery, 'accepted', live.reason)
  const running = f.engine.slots.get(id)!
  assert.ok(running)
  for (let n = 0; n < 3; n++) {
    assert.equal((await f.api('health')).active, 1)
    assert.equal((await f.api('runs/' + id)).state, 'running')
    assert.equal((await f.api('requests/' + requestKey)).run.id, id)
  }
  const sourceEvents = f.store.events(id, 0)
  const receipt = f.store.receipt(requestKey)
  assert.ok(receipt)
  assert.equal(calls, 1)
  // Copy via SQLite's backup API, never copy the live main file by itself.
  assert.ok((await backup(f.store.db, join(cold, 'canvas.sqlite'))) > 0)
  for (const marker of ['profile.v1', 'profile.v2'])
    await fs.copyFile(join(f.store.dir, marker), join(cold, marker))
  await f.api('runs/' + id + '/cancel', { stateVersion: live.stateVersion })
  await running.done
  assert.equal(f.store.get(id).state, 'cancelled')
  assert.equal(f.store.get(id).delivery, 'unknown')
  assert.equal(f.engine.slots.size, 0)
  assert.equal(aborts, 1)
  const report = transferProfile(cold)
  assert.deepEqual(report.unresolved, [])
  assert.equal(transferProfile(cold, report.digest).digest, report.digest)
  // A second restart must not duplicate the interruption event.
  for (let n = 0; n < 2; n++) {
    const restored = new Store(cold)
    try {
      assert.equal(restored.profileId, f.store.profileId)
      assert.equal(restored.db.prepare('PRAGMA quick_check').get()?.quick_check, 'ok')
      assert.deepEqual(restored.receipt(requestKey), receipt)
      const run = restored.get(id)
      assert.equal(run.attemptId, live.attemptId)
      assert.equal(run.submissionId, live.submissionId)
      assert.equal(run.state, 'unknown')
      assert.equal(run.delivery, 'unknown')
      assert.equal(run.reason, 'DAEMON_RESTARTED')
      const events = restored.events(id, 0)
      assert.deepEqual(events.slice(0, -1), sourceEvents)
      assert.equal(events.at(-1)?.phase, 'interrupted')
      assert.equal(
        restored.claim(requestKey, 'run', f.dir, request, () => assert.fail('duplicate dispatch')).fresh,
        false,
      )
    } finally {
      restored.close()
    }
  }
  assert.equal(calls, 1)
  assert.equal(await fs.readFile(join(f.dir, 'total.mjs'), 'utf8'), original)
})

test('V38 · virtual 8h provider wait then 24h pause expires at the boundary, no automatic application', async (t) => {
  const f = await mobileFixture()
  t.after(f.close)
  const reply = Promise.withResolvers<void>()
  let calls = 0
  f.engine.model = async ({ signal, onSession }) => {
    calls++
    onSession('long-release-drill')
    signal.addEventListener('abort', () => reply.resolve(), { once: true })
    await reply.promise
    signal.throwIfAborted()
    return { summary: '검토 완료', edits: [{ path: 'total.mjs', content: fixed }] }
  }
  const input = { dir: f.dir, files: f.files, tests: [], base: 'current' }
  const preview = await f.api('preview', input)
  const { id } = await f.api('runs', {
    ...input,
    goal: '긴 실행',
    recipe: 'single',
    scope: 'proposal_only',
    allowSend: true,
    expectedHash: preview.baseHash,
  })
  for (let i = 0; i < 400 && f.store.get(id).delivery !== 'accepted'; i++) await pause(25)
  const run = f.store.get(id)
  assert.equal(run.delivery, 'accepted', run.reason)
  const slot = f.engine.slots.get(id)!
  const hour = 60 * 60 * 1000
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  try {
    t.mock.timers.tick(8 * hour)
    const pausing = await f.api('runs/' + id + '/pause', { stateVersion: run.stateVersion })
    assert.equal(pausing.phase, 'pausing')
    assert.equal(pausing.state, 'running')
    reply.resolve()
    await next()
    assert.equal(f.store.get(id).state, 'paused')
    t.mock.timers.tick(24 * hour - 1)
    await next()
    assert.equal(f.store.get(id).state, 'paused')
    t.mock.timers.tick(1)
    await slot.done
  } finally {
    reply.resolve()
    t.mock.timers.reset()
  }
  const expired = f.store.get(id)
  assert.equal(expired.state, 'failed')
  assert.equal(expired.reason, 'PAUSE_EXPIRED')
  assert.equal(expired.receiptId, undefined)
  assert.equal(calls, 1)
  assert.equal(await fs.readFile(join(f.dir, 'total.mjs'), 'utf8'), original)
})

test('origin changes at slot close quarantine only that run after publication', async (t) => {
  const { store, engine, api, dir, files, close } = await mobileFixture()
  t.after(close)
  const advance = store.advance.bind(store)
  t.mock.method(store, 'advance', (...args: Parameters<Store['advance']>) => {
    const row = advance(...args)
    if (row.state === 'proposal_ready') {
      const stamp = store.read<Record<string, unknown>>('origin-stamp', row.id)
      store.save('origin-stamp', row.id, { ...stamp, identity: 'previous-directory' })
    }
    return row
  })
  const selection = { dir, files, tests: [], base: 'current' }
  const { id } = await api('runs', { ...selection, recipe: 'single', goal: '배송비 점검',
    scope: 'proposal_only', allowSend: true, expectedHash: (await api('preview', selection)).baseHash })
  await engine.slots.get(id)?.done
  const held = store.get(id)
  assert.equal(held.state, 'failed')
  assert.equal(held.reason, 'REPO_TAMPERED')
  assert.equal(held.failurePhase, 'complete')
  assert.equal(held.receiptId, undefined)
  assert.equal(engine.stopped, false)
  assert.equal(await fs.readFile(join(dir, 'total.mjs'), 'utf8'), original)
})

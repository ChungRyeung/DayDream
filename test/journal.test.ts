import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { spawnSync } from 'node:child_process'
import { databaseReport, transferProfile } from '../daemon/transition.ts'
import { Store } from '../daemon/store.ts'
import { Engine } from '../daemon/engine.ts'
import { Writer } from '../daemon/journal.ts'
import { createServer } from '../daemon/server.ts'
import { Ownership } from '../daemon/ownership.ts'
import type { Run, ReceiptView } from '../shared/contracts.ts'

const initial = 'export const n = 1\nexport const other = 2\n'
const candidate = initial.replace('n = 1', 'n = 3')
const suite = `import test from 'node:test'
import assert from 'node:assert/strict'
import {n} from './price.mjs'
test('result',()=>assert.equal(n,3))
`

async function fixture(t: TestContext, { existing = false, edit = false, second = false, post = '' } = {}) {
  const dir = await mkdtemp(join(import.meta.dirname, 'ac-journal-'))
  const [home, project, registry] = ['private', '개발 상점', 'owners'].map((p) => join(dir, p))
  for (const path of [home, project, registry]) await mkdir(path)
  const file = join(project, 'price.mjs')
  await writeFile(file, initial)
  if (second) await writeFile(join(project, 'two.mjs'), 'export const x = 1\n')
  await writeFile(
    join(project, 'price.test.mjs'),
    suite +
      (existing ? "test('legacy',()=>assert.equal(1,2))\n" : '') +
      (post === 'missing'
        ? "if(process.cwd().includes('post-')) process.exit(0)\n"
        : post === 'regression'
          ? "test('late',()=>assert.equal(process.cwd().includes('post-'), false))\n"
          : ''),
  )
  const start = () => {
    const store = new Store(home)
    const engine = new Engine(
      store,
      home,
      async (input) => {
        input.onSession('agent')
        if (edit) await writeFile(file, initial.replace('other = 2', 'other = 9'))
        return {
          summary: 'fix',
          edits: [
            { path: 'price.mjs', content: candidate },
            ...(second ? [{ path: 'two.mjs', content: 'export const x = 2\n' }] : []),
          ],
        }
      },
      registry,
    )
    const app = createServer(engine, 'local', () => {})
    async function close() {
      await engine.stop()
      await app.close()
      engine.close()
      store.close()
    }
    return { store, engine, app, close }
  }
  let ctx = start()
  t.after(async () => {
    await ctx.close()
    await rm(dir, { recursive: true, force: true })
  })
  const call = async (url: string, body?: object, key = randomUUID() as string, status = 200) => {
    const res = await ctx.app.inject({
      url: '/api' + url,
      method: body ? 'POST' : 'GET',
      headers: { host: '127.0.0.1:8765', 'x-canvas': 'local', 'idempotency-key': key },
      payload: body,
    })
    assert.equal(res.statusCode, status, url + ' ' + res.body)
    return res.json()
  }
  const selection = {
    dir: project,
    files: second ? ['price.mjs', 'two.mjs'] : ['price.mjs'],
    tests: ['price.test.mjs'],
    base: 'current',
  }
  const preview = await call('/preview', selection)
  const run: Run = await call('/runs', {
    ...selection,
    goal: 'fix',
    scope: 'applicable',
    recipe: 'single',
    expectedHash: preview.baseHash,
    allowSend: true,
    targets: ['result'],
  })
  const root = '/runs/' + run.id
  const wait = async () => {
    for (let i = 0; i < 500; i++) {
      const r = ctx.store.get(run.id)
      if (['waiting_approval', 'review_blocked', 'failed', 'unknown'].includes(r.state)) return r
      if (r.state === 'waiting_tool_approval') {
        await call('/tool-requests/' + r.tool!.id + '/decision', {
          stateVersion: r.stateVersion,
          fingerprint: r.tool!.fingerprint,
          decision: 'allow_once',
        })
      }
      await pause(30)
    }
    assert.fail('timeout')
  }
  const ready = await wait()
  assert.equal(ready.state, 'waiting_approval', ready.phase + ' ' + ready.reason)
  const final = await call(root + '/final')
  const approval = {
    stateVersion: final.stateVersion,
    reviewHash: final.reviewHash,
    generation: final.generation,
    postTest: false,
  }
  async function crash(phase: string, undo = false, key = randomUUID(), mode: 'restart' | 'transfer' = 'restart') {
    await ctx.close()
    const result = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, 'fixtures', 'crash.ts'),
        home,
        registry,
        run.id,
        phase,
        undo ? 'undo' : 'apply',
        key,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 30000 },
    )
    assert.equal(result.status, 77, result.stderr + ' ' + result.stdout)
    if (mode === 'transfer') {
      const transfer = (confirm?: string, boundary?: (stage: string) => void) =>
        transferProfile(home, confirm, boundary, registry)
      const report = (resume?: string) => databaseReport(home, resume, registry)
      const source = transfer()
      assert.equal(source.unresolved.length, 1)
      assert.equal(source.ownershipConfirmed, true)
      // A matching profile digest cannot substitute for the registry holding the pending write.
      assert.throws(
        () => transferProfile(home, source.digest, undefined, join(dir, 'missing-owners')),
        { status: 423, message: 'OWNERSHIP_UNCONFIRMED' },
      )
      const stop = undo ? 'switched' : 'verified'
      assert.throws(
        () =>
          transfer(source.digest, (s) => {
            if (s === stop) throw new Error('simulate power loss')
          }),
        /simulate power loss/,
      )
      assert.throws(() => transfer(), /DATABASE_RECOVERY_ONLY/)
      assert.throws(() => transfer(source.digest), /DATABASE_RECOVERY_ONLY/)
      const pending = report()
      assert.ok('confirm' in pending && pending.confirm)
      assert.equal(pending.stages.at(-1), stop)
      assert.deepEqual(pending.unresolved, source.unresolved)
      assert.throws(() => report(source.digest), /TRANSFER_STALE/)
      const reconciled = report(pending.confirm)
      assert.ok('keptActive' in reconciled && reconciled.keptActive)
      assert.deepEqual(reconciled.pending, [])
      assert.deepEqual(transfer(), source)
      const migrated = transfer(source.digest)
      assert.equal(migrated.digest, source.digest)
      // A transferred pending receipt must be resolved offline before a normal restart.
      assert.throws(() => new Store(home), { status: 503, message: 'FILE_RECOVERY_REQUIRED' })
      const offline = new Store(home, true)
      try {
        const owners = new Ownership(offline, registry)
        try {
          const writer = new Writer(offline, owners)
          const id = source.unresolved[0]
          const preview = await writer.recoverOffline(id, false)
          assert.ok('confirm' in preview && preview.confirm)
          await assert.rejects(writer.recoverOffline(id, false, source.digest), /STALE_CONFIRMATION/)
          await writer.recoverOffline(id, false, preview.confirm)
          assert.equal(owners.markers().length, 0)
        } finally {
          owners.close()
        }
      } finally {
        offline.close()
      }
      assert.deepEqual(transfer().unresolved, [])
    }
    ctx = start()
    const after = ctx.store.get(run.id)
    return ctx.engine.writer.receipt(after.receiptId!)
  }
  return {
    call,
    ready,
    root,
    final,
    approval,
    crash,
    file,
    project,
    dir,
    registry,
    wait,
    engine: () => ctx.engine,
  }
}
for (const post of ['missing', 'regression', 'edit', 'interrupted']) {
  test('V90 · post-apply ' + post + ' keeps receipt and user bytes without automatic rollback', async (t) => {
    const f = await fixture(t, { post })
    if (post === 'edit')
      f.engine().writer.boundary = (phase) => {
        if (phase === 'applied') writeFileSync(f.file, 'operator saved a newer version')
      }
    const receipt =
      post === 'interrupted'
        ? await f.crash('applied')
        : await f.call(f.root + '/apply', { ...f.approval, postTest: true })
    assert.equal(receipt.state, 'applied')
    assert.ok(receipt.backupHash)
    assert.equal(
      receipt.postTest,
      post === 'regression' ? 'failed' : post === 'interrupted' ? 'interrupted' : 'unverified',
    )
    assert.equal(receipt.postEvidence.location, 'isolated_copy')
    assert.equal(
      receipt.postEvidence.input,
      post === 'edit' ? 'changed' : post === 'interrupted' ? 'unconfirmed' : 'unchanged',
    )
    assert.equal(
      receipt.postEvidence.reason,
      {
        edit: 'STALE_INPUT',
        interrupted: 'DAEMON_RESTARTED',
        regression: 'REGRESSION',
        missing: 'INCOMPLETE_REPORT',
      }[post],
    )
    assert.equal(
      await readFile(f.file, 'utf8'),
      post === 'edit' ? 'operator saved a newer version' : candidate,
    )
    assert.equal(f.engine().writer.registry.markers().length, 0)
    const observed = await f.call('/receipts/' + receipt.id + '/inspect')
    assert.equal(observed.actual[0].matches, post !== 'edit')
  })
}
test('review the merged bytes, single approval, verified backup, post-test, Undo', async (t) => {
  const f = await fixture(t, { edit: true })
  assert.match(f.final.patch, /other = 9/)
  const approval = { ...f.approval, postTest: true }
  const key = randomUUID()
  const [first, second] = await Promise.all([
    f.call(f.root + '/apply', approval, key),
    f.call(f.root + '/apply', approval),
  ])
  // Either guardOrigin call can finish first. Its peer receives the same
  // receipt while backup is still in progress and must never write twice.
  assert.equal(first.id, second.id)
  assert.ok([first, second].some(receipt => receipt.state === 'applied' && receipt.postTest === 'passed'))
  const a = await f.call('/receipts/' + first.id)
  assert.equal(a.state, 'applied', JSON.stringify(a))
  assert.equal(a.postTest, 'passed')
  assert.equal((await f.call(f.root + '/apply', approval, key)).id, a.id)
  await f.call(f.root + '/apply', f.approval, undefined, 409)
  assert.equal(await readFile(f.file, 'utf8'), candidate.replace('other = 2', 'other = 9'))
  const run = await f.call(f.root)
  const destination = join(f.dir, 'backup.json')
  const exp = await f.call(f.root + '/exports', {
    kind: 'backup',
    receiptId: a.id,
    backupHash: a.backupHash,
    destination,
    stateVersion: run.stateVersion,
    patchHash: run.patchHash,
  })
  assert.equal(exp.status, 'completed', JSON.stringify(exp))
  const ours = initial.replace('other = 2', 'other = 9')
  assert.equal(JSON.parse(await readFile(destination, 'utf8')).files[0].content, ours)
  const u = await f.call('/receipts/' + a.id + '/undo', { version: a.version })
  assert.equal(u.state, 'undone', JSON.stringify(u))
  assert.equal(await readFile(f.file, 'utf8'), ours)
})
test('stale approval aborts before writes, fresh prepare cannot revive old approval', async (t) => {
  const f = await fixture(t)
  await writeFile(f.file, initial.replace('other = 2', 'other = 8'))
  const receipt = await f.call(f.root + '/apply', f.approval)
  assert.equal(receipt.state, 'aborted_before_write', JSON.stringify(receipt))
  assert.match(await readFile(f.file, 'utf8'), /other = 8/)
  const run = await f.call(f.root)
  await f.call(f.root + '/prepare', { stateVersion: run.stateVersion, full: true })
  const ready = await f.wait()
  assert.equal(ready.generation, 2)
  assert.equal(ready.state, 'waiting_approval')
  await f.call(f.root + '/apply', f.approval, undefined, 409)
  await f.call(f.root + '/reject', { stateVersion: ready.stateVersion, generation: 2 })
  assert.equal((await f.call(f.root)).state, 'reject_pending')
})
test('existing failures require the specific reviewed evidence', async (t) => {
  const f = await fixture(t, { existing: true })
  assert.deepEqual(f.final.existing, ['legacy'])
  await f.call(f.root + '/apply', f.approval, undefined, 409)
  const r = await f.call(f.root + '/apply', { ...f.approval, acceptExisting: f.final.acceptExisting })
  assert.equal(r.state, 'applied')
})
test('hard stop before backup cannot auto-apply', async (t) => {
  const f = await fixture(t)
  const r = await f.crash('preparing')
  assert.equal(r.state, 'aborted_before_write')
  assert.equal(await readFile(f.file, 'utf8'), initial)
})
for (const [phase, expected] of [
  ['backup_verified', 'aborted_before_write'],
  ['after_os_write', 'failed_rolled_back'],
  ['effect_confirmed', 'undone'],
] as const) {
  test('offline recovery after profile transfer at ' + phase, async (t) => {
    const f = await fixture(t, { second: true })
    const undo = phase === 'effect_confirmed'
    if (undo) assert.equal((await f.call(f.root + '/apply', f.approval)).state, 'applied')
    const receipt = await f.crash(phase, undo, randomUUID(), 'transfer')
    assert.equal(receipt.state, expected)
    assert.equal(await readFile(f.file, 'utf8'), initial)
    assert.equal(await readFile(join(f.project, 'two.mjs'), 'utf8'), 'export const x = 1\n')
    assert.equal(f.engine().writer.registry.markers().length, 0)
  })
}
test('restart between backup verification and pending writes retains an exportable backup', async t => {
  const f = await fixture(t)
  const key = randomUUID()
  const r = await f.crash('backup_verified', false, key)
  assert.equal(r.state, 'aborted_before_write')
  assert.equal(await readFile(f.file, 'utf8'), initial)
  assert.ok(r.backupHash)
  const writer = f.engine().writer
  assert.equal(JSON.parse(await writer.backupData(writer.journal(r.id))).files[0].content, initial)
  assert.equal((await f.call('/backups')).rows.find((row: { receipt: string }) => row.receipt === r.id)?.undo, false)
  assert.deepEqual(f.engine().store.receipt(key)?.result, r)
})
test('hard stop between OS effect and receipt confirmation, recovery via existing file ID', async (t) => {
  const f = await fixture(t, { second: true })
  const key = randomUUID()
  const r = await f.crash('after_os_write', false, key)
  assert.equal(r.state, 'partial')
  assert.equal(f.engine().store.receipt(key)?.status, 'partial')
  assert.equal('request' in r, false)
  const alt = join(f.dir, 'another-profile')
  await mkdir(alt)
  const store = new Store(alt),
    registry = new Ownership(store, f.registry)
  try {
    assert.throws(() => registry.check(f.project), { status: 423 })
  } finally {
    registry.close()
    store.close()
  }
  const url = '/receipts/' + r.id
  const review = await f.call(url + '/inspect')
  const restored = await f.call(url + '/recover', { version: r.version, observation: review.observation })
  assert.equal(restored.state, 'failed_rolled_back', JSON.stringify(restored))
  assert.equal(await readFile(f.file, 'utf8'), initial)
  assert.deepEqual(await f.call(f.root + '/apply', f.approval, key), r)
  assert.equal((await f.call(url)).state, 'failed_rolled_back')
})
for (const edited of [false, true]) {
  const suffix = edited ? ' and requires confirmation for an editor save' : ''
  test('interrupted Undo resumes only its unfinished operations' + suffix, async (t) => {
    const f = await fixture(t, { second: true })
    const receipt: ReceiptView = await f.call(f.root + '/apply', f.approval)
    assert.equal(receipt.state, 'applied', JSON.stringify(receipt))
    const key = randomUUID()
    const r = await f.crash('effect_confirmed', true, key)
    assert.equal(r.state, 'partial')
    const other = join(f.project, 'two.mjs')
    if (edited) await writeFile(other, '// new editor save')
    const url = '/receipts/' + r.id
    const { observation } = await f.call(url + '/inspect')
    const done = await f.call(url + '/recover', { version: r.version, observation })
    if (edited) {
      assert.equal(done.state, 'partial')
      assert.equal(done.problem, 'UNDO_CONFLICT')
      assert.equal(await readFile(other, 'utf8'), '// new editor save')
      await f.call(url + '/confirm-kept', { version: done.version, observation }, undefined, 409)
      const fresh = await f.call(url + '/inspect')
      const kept = await f.call(url + '/confirm-kept', { version: done.version, observation: fresh.observation })
      assert.equal(kept.state, 'recovered_with_changes')
    } else {
      assert.equal(done.state, 'undone', JSON.stringify(done))
    }
    assert.equal(await readFile(other, 'utf8'), edited ? '// new editor save' : 'export const x = 1\n')
    assert.equal(await readFile(f.file, 'utf8'), initial)
    assert.deepEqual(await f.call(url + '/undo', { version: receipt.version }, key), r)
    assert.equal((await f.call(url)).state, edited ? 'recovered_with_changes' : 'undone')
    assert.equal(f.engine().writer.registry.markers().length, 0)
  })
}
test('a damaged backup at the first native barrier stops Apply before any original write', async t => {
  const f = await fixture(t)
  const writer = f.engine().writer
  const key = randomUUID()
  writer.boundary = (phase, id) => {
    if (phase === 'pending') writeFileSync(join(f.dir, 'private', 'backups', id + '.json'), 'damaged')
  }
  const aborted = await f.call(f.root + '/apply', f.approval, key)
  assert.equal(aborted.state, 'aborted_before_write')
  assert.equal(aborted.problem, 'BACKUP_CHANGED')
  assert.equal(await readFile(f.file, 'utf8'), initial)
  assert.equal(writer.registry.markers().length, 0)
  assert.deepEqual(f.engine().store.receipt(key)?.result, aborted)
})
test('applied and undone outcomes are committed before their completion notifications', async t => {
  const f = await fixture(t)
  const apply = randomUUID(), undo = randomUUID()
  const engine = f.engine()
  const snapshots: unknown[] = []
  engine.writer.boundary = phase => {
    if (phase === 'applied') snapshots.push(engine.store.receipt(apply)?.result)
    if (phase === 'undone') snapshots.push(engine.store.receipt(undo)?.result)
  }
  const receipt = await f.call(f.root + '/apply', f.approval, apply)
  assert.equal(receipt.state, 'applied')
  const restored = await f.call('/receipts/' + receipt.id + '/undo', { version: receipt.version }, undo)
  assert.equal(restored.state, 'undone')
  assert.deepEqual(snapshots, [receipt, restored])
  assert.deepEqual(await f.call(f.root + '/apply', f.approval, apply), receipt)
  assert.equal(await readFile(f.file, 'utf8'), initial)
})
test('new IDE saves during apply survive rollback and require explicit confirmation when in conflict', async (t) => {
  for (const conflict of [false, true]) {
    const f = await fixture(t, { second: true })
    const other = join(f.project, 'two.mjs')
    const writer = f.engine().writer
    writer.boundary = (phase) => {
      if (phase === 'effect_confirmed') {
        writer.boundary = undefined
        writeFileSync(conflict ? f.file : other, '// user edit')
      }
    }
    const r = await f.call(f.root + '/apply', f.approval)
    if (!conflict) {
      assert.equal(r.state, 'failed_rolled_back', JSON.stringify(r))
      assert.equal(await readFile(f.file, 'utf8'), initial)
      assert.equal(await readFile(other, 'utf8'), '// user edit')
      continue
    }
    assert.equal(r.state, 'partial', JSON.stringify(r))
    const url = '/receipts/' + r.id
    const before = await f.call(url + '/inspect')
    await writeFile(f.file, '// newer changes')
    await f.call(
      url + '/confirm-kept',
      { version: r.version, observation: before.observation },
      undefined,
      409,
    )
    const fresh = await f.call(url + '/inspect')
    const kept = await f.call(url + '/confirm-kept', { version: r.version, observation: fresh.observation })
    assert.equal(kept.state, 'recovered_with_changes')
    assert.equal(await readFile(f.file, 'utf8'), '// newer changes')
  }
})
test('backup creation failure makes no original effect', async (t) => {
  const f = await fixture(t)
  await writeFile(join(f.dir, 'private', 'backups'), 'not a directory')
  const aborted = await f.call(f.root + '/apply', f.approval)
  assert.equal(aborted.state, 'aborted_before_write')
  assert.equal(await readFile(f.file, 'utf8'), initial)
})

import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile, rm, rmdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Engine, inspectInput } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'
import { Ownership } from '../daemon/ownership.ts'
import { previewCleanup, cleanAttempts, registerAttemptGit } from '../daemon/gc.ts'
import { preview, snapshot, propose } from '../daemon/workspace.ts'
import type { RunInput } from '../shared/contracts.ts'

async function setup(t: TestContext, git: boolean) {
  const parent = await mkdtemp(join(import.meta.dirname, 'ac-gc-'))
  const dir = join(parent, 'project')
  const home = join(parent, 'private')
  const common = join(parent, 'coordination')
  await Promise.all([dir, home, common].map((x) => mkdir(x)))
  const store = new Store(home)
  const registry = new Ownership(store, common)
  t.after(async () => {
    registry.close()
    store.close()
    await rm(parent, { recursive: true, force: true })
  })
  await writeFile(join(dir, 'main.mjs'), 'base')
  if (git) {
    const cmd = (...args: string[]) =>
      execFileSync(
        join(process.env.ProgramFiles!, 'Git', 'cmd', 'git.exe'),
        [
          '-c',
          'core.hooksPath=NUL',
          '-c',
          'user.name=Test',
          '-c',
          'user.email=demo@example.invalid',
          ...args,
        ],
        {
          cwd: dir,
          windowsHide: true,
          env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL' },
        },
      )
    cmd('init', '--quiet', '--template=')
    cmd('add', '--', 'main.mjs')
    cmd('commit', '--quiet', '-m', 'test')
  }
  return { store, home, dir, registry, common }
}
async function fixture(t: TestContext, git = false) {
  const { store, home, dir, registry } = await setup(t, git)
  const selection = { dir, base: 'current' as const, files: ['main.mjs'] }
  const input: RunInput = {
    ...selection,
    tests: [],
    recipe: 'single',
    scope: 'proposal_only',
    goal: 'demo',
    allowSend: true,
    expectedHash: (await preview(selection)).baseHash,
  }
  await mkdir(join(home, 'attempts'))
  const run = store.create(randomUUID(), input)
  const root = join(home, 'attempts', run.attemptId)
  await mkdir(root)
  await writeFile(join(root, '.ac-attempt'), run.attemptId)
  const snap = await snapshot({ ...selection, attemptDir: root, expectedHash: input.expectedHash })
  registerAttemptGit(store, run)
  const { patch, patchHash, candidate } = await propose(snap, [{ path: 'main.mjs', content: 'after' }])
  store.save('trees', run.id, { base: snap.files, candidate })
  store.advance(run.id, { state: 'proposal_ready', phase: 'complete', patchHash }, patch)
  return { store, root, home, dir, run, registry, patch }
}

test('only the exact short or legacy review directory layout is eligible', async (t) => {
  const { store, root, registry } = await fixture(t)
  for (const name of ['r-01234567-a', 'review-' + randomUUID()]) await mkdir(join(root, name))
  assert.equal((await previewCleanup(store, 0, registry)).items[0].protected, false)
  for (const name of ['r-12345678', 'r-12345678-a0', 'r-12345678-x', 'r-12345678-a-extra', 'review']) {
    await mkdir(join(root, name))
    assert.equal((await previewCleanup(store, 0, registry)).items[0].protected, true, name)
    await rmdir(join(root, name))
  }
})

test('an expired Git attempt with real approval, post-check and undo can be collected', async (t) => {
  const { store, home, dir, registry, common } = await setup(t, true)
  const source = 'export const n=1\n'
  await writeFile(join(dir, 'main.mjs'), source)
  await writeFile(
    join(dir, 'main.test.mjs'),
    [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import {n} from './main.mjs'",
      "test('value',()=>assert.equal(n,2))",
    ].join('\n'),
  )
  const selection = { dir, base: 'current' as const, files: ['main.mjs'], tests: ['main.test.mjs'] }
  const input: RunInput = {
    ...selection,
    recipe: 'single',
    scope: 'applicable',
    goal: 'set n to 2',
    allowSend: true,
    expectedHash: (await inspectInput(home, selection)).baseHash,
  }
  const engine = new Engine(
    store,
    home,
    async (request) => {
      request.onSession('gc-test')
      return { edits: [{ path: 'main.mjs', content: 'export const n=2\n' }], summary: 'done' }
    },
    common,
  )
  try {
    const run = store.create(randomUUID(), input)
    const aged = store.advance(run.id, { createdAt: new Date(Date.now() - 4 * 86400000).toISOString() })
    engine.start(aged)
    const deadline = Date.now() + 30000
    while (engine.slots.has(run.id)) {
      const r = store.get(run.id)
      if (r.state === 'waiting_tool_approval' && r.tool) {
        engine.decide(r.tool.id, r.stateVersion, r.tool.fingerprint, 'allow_once')
        engine.signalDecision(run.id, 'allow_once')
      }
      assert.ok(Date.now() < deadline, 'timeout at ' + r.phase)
      await pause(25)
    }
    const ready = store.get(run.id)
    assert.equal(ready.state, 'waiting_approval', ready.reason)
    const applied = await engine.writer.apply(randomUUID(), run.id, {
      stateVersion: ready.stateVersion,
      generation: ready.review!.generation,
      reviewHash: ready.review!.reviewHash,
      postTest: true,
    })
    assert.equal(applied.state, 'applied')
    assert.equal((await previewCleanup(store, 3, registry)).items[0].protected, true)
    const undone = await engine.writer.restore(randomUUID(), applied.id, 'undo', { version: applied.version })
    assert.equal(undone.state, 'undone')
    const plan = await previewCleanup(store, 3, registry)
    assert.equal(plan.items[0].protected, false, plan.items[0].reason)
    assert.deepEqual((await cleanAttempts(store, 3, plan.previewHash, registry)).removed, [run.attemptId])
    assert.equal(await readFile(join(dir, 'main.mjs'), 'utf8'), source)
    assert.equal(engine.writer.receipt(applied.id).state, 'undone')
    assert.ok(store.patch(run.id))
  } finally {
    await engine.stop()
    engine.close()
  }
})

test('approved preview cleans only a collected attempt and retains original, patch, backups and records', async (t) => {
  const { store, root, home, dir, run, registry, patch } = await fixture(t, true)
  const saved = join(home, 'backups')
  await mkdir(saved)
  await writeFile(join(saved, 'untouched'), 'protected')
  const recent = await previewCleanup(store, 3, registry)
  assert.equal(recent.items[0].reason, 'RETAINED')
  const preview = await previewCleanup(store, 0, registry)
  assert.equal(preview.items[0].protected, false, JSON.stringify(preview))
  assert.ok(preview.items[0].bytes > 0)
  const result = await cleanAttempts(store, 0, preview.previewHash, registry)
  assert.deepEqual(result, { removed: [run.attemptId], deferred: [], bytes: preview.items[0].bytes })
  assert.equal(existsSync(root), false)
  assert.equal(await readFile(join(dir, 'main.mjs'), 'utf8'), 'base')
  assert.equal(await readFile(join(saved, 'untouched'), 'utf8'), 'protected')
  assert.equal(store.patch(run.id), patch)
  assert.equal((await previewCleanup(store, 0, registry)).items[0].reason, 'REMOVED')
  assert.equal(registry.markers().length, 0)
})

test('GC protects interrupted receipts and conflicting ownership, refuses stale plans and unknown files', async (t) => {
  const { store, root, dir, run, registry } = await fixture(t)
  const plan = await previewCleanup(store, 0, registry)
  const lock = randomUUID()
  const epoch = registry.reserve(dir, lock)
  assert.equal((await previewCleanup(store, 0, registry)).items[0].protected, true)
  registry.release(lock, epoch)
  const receipt = randomUUID()
  store.save('receipt', receipt, { runId: run.id, id: receipt, state: 'partial' })
  assert.equal((await previewCleanup(store, 0, registry)).items[0].reason, 'RECEIPT_PROTECTED')
  await assert.rejects(cleanAttempts(store, 0, plan.previewHash, registry), /STALE_CLEANUP/)
  store.save('receipt', receipt, { runId: run.id, id: receipt, state: 'failed_rolled_back' })
  await writeFile(join(root, 'notes.txt'), 'user data')
  const unsafe = await previewCleanup(store, 0, registry)
  assert.equal(unsafe.items[0].protected, true)
  assert.deepEqual((await cleanAttempts(store, 0, unsafe.previewHash, registry)).removed, [])
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'user data')
})

test('uncollected edits in a managed file and invalid marker both prevent deletion', async (t) => {
  const { store, root, registry } = await fixture(t)
  const candidate = join(root, 'b', 'main.mjs')
  await writeFile(candidate, 'external')
  assert.equal((await previewCleanup(store, 0, registry)).items[0].protected, true)
  await writeFile(candidate, 'after')
  await writeFile(join(root, '.ac-attempt'), 'different')
  assert.equal((await previewCleanup(store, 0, registry)).items[0].protected, true)
})
test('a file open without delete sharing is deferred and rechecked on the next cleanup', async (t) => {
  const { store, root, registry, run } = await fixture(t)
  const env = { SystemRoot: process.env.SystemRoot!, AC_TEST_PATH: join(root, 'a', 'main.mjs') }
  const blocker = spawn(
    join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; $handle=[IO.File]::OpenRead($env:AC_TEST_PATH); [Console]::WriteLine('ready'); [Console]::ReadLine() | Out-Null; $handle.Dispose()",
    ],
    { windowsHide: true, env, stdio: 'pipe' },
  )
  const closed = once(blocker, 'close')
  try {
    await Promise.race([once(blocker.stdout, 'data'), closed.then(() => assert.fail('lock failed'))])
    const preview = await previewCleanup(store, 0, registry)
    assert.deepEqual((await cleanAttempts(store, 0, preview.previewHash, registry)).deferred, [run.attemptId])
  } finally {
    blocker.stdin.end('\n')
    await closed
  }
  const retry = await previewCleanup(store, 0, registry)
  assert.equal(retry.items[0].reason, 'DEFERRED')
  assert.deepEqual((await cleanAttempts(store, 0, retry.previewHash, registry)).removed, [run.attemptId])
})
test('a nested junction cannot cause deletion of an original file', async (t) => {
  const { store, dir, root, registry } = await fixture(t)
  try {
    await symlink(dir, join(root, 'provider'), 'junction')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Sandbox forbids junctions')
    throw e
  }
  const preview = await previewCleanup(store, 0, registry)
  assert.equal(preview.items[0].protected, true)
  assert.deepEqual((await cleanAttempts(store, 0, preview.previewHash, registry)).removed, [])
  assert.equal(await readFile(join(dir, 'main.mjs'), 'utf8'), 'base')
})

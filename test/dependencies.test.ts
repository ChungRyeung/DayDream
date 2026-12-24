import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { selectedInstall } from '../daemon/dependencies.ts'
import { checkSlot, pairedSlot } from '../daemon/checks.ts'
import { Engine, inspectInput } from '../daemon/engine.ts'
import { createServer } from '../daemon/server.ts'
import { cleanAttempts, previewCleanup } from '../daemon/gc.ts'
import { textFile } from '../daemon/workspace.ts'
import { Store } from '../daemon/store.ts'
import { hashBody } from '../shared/local.ts'

const tests = ['calc.test.mjs']
function sources(version: number) {
  const dependencies = { rates: 'file:vendor/rates' }
  const pkg = { name: 'rates', version: version + '.0.0', main: 'index.mjs' }
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': { dependencies },
      'node_modules/rates': { resolved: 'vendor/rates', link: true },
      'vendor/rates': { name: pkg.name, version: pkg.version },
    },
  }
  return [
    textFile('package.json', JSON.stringify({ dependencies })),
    textFile('package-lock.json', JSON.stringify(lock)),
    textFile('vendor/rates/package.json', JSON.stringify(pkg)),
    textFile('vendor/rates/index.mjs', 'export default ' + version + '\n'),
    textFile(
      'calc.test.mjs',
      "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport value from 'rates'\ntest('price',()=>assert.equal(value,2))\n",
    ),
  ]
}
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(import.meta.dirname, 'ac-installs-'))
  const [home, dir, registry, attempt] = ['home', 'source', 'owners', 'scratch'].map((n) => join(root, n))
  for (const folder of [home, dir, registry, attempt]) await mkdir(folder)
  const store = new Store(home)
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const slot = join(attempt, 'check-candidate')
  const module = join(slot, 'node_modules', 'rates', 'index.mjs')
  return { home, dir, registry, attempt, store, slot, module, signal: AbortSignal.timeout(40000) }
}
const win = { skip: process.platform !== 'win32' || process.arch !== 'x64' }
test(
  'P1-10 · same slot installs changed then reverted package-lock and preserves both host fingerprints',
  win,
  async (t) => {
    const { attempt, store, slot, module, signal } = await fixture(t)
    const check = pairedSlot(store, attempt, tests, signal)
    assert.equal((await check(sources(2)))?.[0].status, 'passed')
    assert.equal(await readFile(module, 'utf8'), 'export default 2\n')
    assert.equal((await check(sources(1)))?.[0].status, 'failed')
    assert.equal(await readFile(module, 'utf8'), 'export default 1\n')
    assert.deepEqual((await readdir(slot)).sort(), [
      'calc.test.mjs',
      'node_modules',
      'package-lock.json',
      'package.json',
      'vendor',
    ])
    const keys = store.keys('dependency-install')
    assert.equal(keys.length, 2)
    for (const key of keys) assert.equal(hashBody(store.read('dependency-install', key)), key)
    await assert.rejects(check(sources(2)), /UNSAFE_CHECK_SLOT/)
  },
)
test(
  'P1-10 · an unexpected file blocks slot retirement and cannot be copied into a second tree',
  win,
  async (t) => {
    const { attempt, store, slot, signal } = await fixture(t)
    const check = pairedSlot(store, attempt, tests, signal)
    await check(sources(1))
    await writeFile(join(slot, 'operator.txt'), 'keep')
    await assert.rejects(check(sources(2)), /COPY_CHANGED/)
    assert.equal(await readFile(join(slot, 'operator.txt'), 'utf8'), 'keep')
    assert.equal(store.keys('dependency-install').length, 1)
  },
)
test('P1-10 · offline npm v2 cross-checks legacy links and copies only selected files', win, async (t) => {
  const { attempt, store, signal } = await fixture(t)
  const files = sources(2)
  const v2 = (dependencies: object) => {
    files[1].content = JSON.stringify({ ...JSON.parse(files[1].content), lockfileVersion: 2, dependencies })
  }
  const rates = { version: 'file:vendor/rates' }
  for (const other of [
    {},
    { rates: { version: 'file:elsewhere' } },
    { rates, other: rates },
    { rates: { ...rates, requires: { other: '1' } } },
  ]) {
    v2(other)
    assert.throws(() => selectedInstall(files), /DEPENDENCY/)
  }
  v2({ rates })
  const result = await pairedSlot(store, attempt, tests, signal)(files)
  assert.equal(result?.[0].status, 'passed')
})
test('V83 · installer rejects scripts, out-of-root references, registry, stale lock and missing input', async (t) => {
  const { attempt, store, signal } = await fixture(t)
  for (const ref of [
    'file:../bad',
    'file:/bad',
    'file:C:/bad',
    'file:node_modules/other',
    'https://example.invalid',
    'latest',
  ]) {
    const files = sources(1)
    for (const f of files) f.content = f.content.replace('file:vendor/rates', ref)
    assert.throws(() => selectedInstall(files), /UNSAFE_PATH|UNSUPPORTED_DEPENDENCY/)
  }
  const stale = sources(2)
  stale[1] = sources(1)[1]
  assert.throws(() => selectedInstall(stale), /LOCK_MISMATCH/)
  assert.throws(() => selectedInstall(stale.slice(0, 2)), /FILES_REQUIRED/)
  const scripted = sources(1)
  scripted[2].content = JSON.stringify({
    ...JSON.parse(scripted[2].content),
    scripts: { postinstall: 'will not run' },
  })
  await assert.rejects(
    checkSlot(join(attempt, 'bad'), scripted, tests, signal, undefined, undefined, store),
    /UNSUPPORTED_DEPENDENCY/,
  )
  await assert.rejects(
    checkSlot(join(attempt, 'bot'), sources(1), tests, signal, undefined, 'bot-precheck', store),
    /DEPENDENCY_PC_APPROVAL_REQUIRED/,
  )
  assert.equal(store.keys('dependency-install').length, 0)
})

async function approvalFixture(t: TestContext) {
  const { home, dir, registry, store } = await fixture(t)
  const original = sources(1)
  for (const f of original) {
    const path = join(dir, f.path)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, f.content)
  }
  await writeFile(join(dir, 'vendor', 'rates', 'ignored.mjs'), 'unselected')
  const selection = {
    base: 'current' as const,
    dir,
    tests,
    files: original.slice(0, -1).map((f) => f.path),
  }
  const input = {
    ...selection,
    recipe: 'single' as const,
    goal: 'update local dependency',
    allowSend: true as const,
    expectedHash: (await inspectInput(home, selection)).baseHash,
  }
  const engine = new Engine(
    store,
    home,
    async () => ({ summary: 'update rates', edits: sources(2).slice(1, -1) }),
    registry,
  )
  return { engine, store, original, input, dir }
}

test('V83 · offline permission names the lockfile and denial leaves no staged dependency', win, async (t) => {
  const { engine, store, input, dir } = await approvalFixture(t)
  try {
    const run = store.create(randomUUID(), { ...input, scope: 'applicable' })
    engine.start(run)
    const slot = engine.slots.get(run.id)!
    const deadline = Date.now() + 35000
    while (engine.slots.has(run.id) && !store.get(run.id).tool && Date.now() < deadline) await delay(25)
    const { tool, stateVersion } = store.get(run.id)
    assert.ok(tool?.sensitive)
    assert.match(tool.command[0], /package-lock\.json.*오프라인.*네트워크 차단/)
    store.tx(() => engine.decide(tool.id, stateVersion, tool.fingerprint, 'deny'))
    engine.signalDecision(run.id, 'deny')
    await slot.done
    assert.equal(store.get(run.id).state, 'review_blocked')
    assert.equal(store.get(run.id).reason, 'CHECK_DENIED')
    assert.equal(store.keys('dependency-install').length, 0)
    await assert.rejects(readdir(join(dir, 'node_modules')), { code: 'ENOENT' })
  } finally {
    await engine.stop()
    engine.close()
  }
})

test(
  'V83/P1-10 · proposal stays unverified, PC consent binds installs through post-test, Undo and cleanup',
  win,
  async (t) => {
    const { engine, store, original, input, dir } = await approvalFixture(t)
    const api = createServer(engine, 'owner', () => {})
    const request = async (path: string, body: object) => {
      return await api.inject({
        url: '/api/' + path,
        method: 'POST',
        headers: { host: '127.0.0.1:8765', 'x-canvas': 'owner', 'idempotency-key': randomUUID() },
        payload: body,
      })
    }
    try {
      const proposal = store.create(randomUUID(), { ...input, scope: 'proposal_only' })
      engine.start(proposal)
      await engine.slots.get(proposal.id)!.done
      assert.equal(store.get(proposal.id).state, 'proposal_ready')
      assert.equal(store.get(proposal.id).check.reason, 'CHECK_INPUT_CHANGED')
      assert.equal(store.keys('dependency-install').length, 0)
      const run = store.create(randomUUID(), { ...input, scope: 'applicable' })
      engine.start(run)
      const deadline = Date.now() + 35000
      while (engine.slots.has(run.id)) {
        const r = store.get(run.id)
        if (r.state === 'waiting_tool_approval' && r.tool) {
          assert.ok(r.tool.sensitive)
          assert.ok(r.tool.command[0].includes('package-lock.json'))
          const route = 'tool-requests/' + r.tool.id + '/decision'
          const decision = {
            decision: 'allow_once',
            fingerprint: r.tool.fingerprint,
            stateVersion: r.stateVersion,
          }
          assert.equal((await request(route, decision)).statusCode, 409)
          assert.equal(store.keys('dependency-install').length, 0)
          assert.equal(
            (await request(route, { ...decision, acceptedChanges: r.tool.binding })).statusCode,
            200,
          )
        }
        assert.ok(Date.now() < deadline, 'timed out at ' + r.state)
        await delay(25)
      }
      const r = store.get(run.id)
      assert.equal(r.state, 'waiting_approval', r.reason)
      assert.equal(store.keys('dependency-install').length, 2)
      const applied = await engine.writer.apply(randomUUID(), run.id, {
        generation: r.review!.generation,
        reviewHash: r.review!.reviewHash,
        stateVersion: r.stateVersion,
        postTest: true,
      })
      assert.equal(applied.state, 'applied', applied.problem)
      assert.equal(applied.postTest, 'passed')
      await assert.rejects(readdir(join(dir, 'node_modules')), { code: 'ENOENT' })
      assert.equal(await readFile(join(dir, 'vendor', 'rates', 'index.mjs'), 'utf8'), 'export default 2\n')
      const undone = await engine.writer.restore(randomUUID(), applied.id, 'undo', {
        version: applied.version,
      })
      assert.equal(undone.state, 'undone')
      for (const f of original) assert.equal(await readFile(join(dir, f.path), 'utf8'), f.content)
      const plan = await previewCleanup(store, 0, engine.writer.registry)
      const item = plan.items.find((it) => it.runId === run.id)!
      assert.equal(item.protected, false, item.reason)
      const cleaned = await cleanAttempts(store, 0, plan.previewHash, engine.writer.registry)
      assert.ok(cleaned.removed.includes(run.attemptId))
      assert.equal(store.keys('dependency-install').length, 2)
    } finally {
      await engine.stop()
      await api.close()
      engine.close()
    }
  },
)

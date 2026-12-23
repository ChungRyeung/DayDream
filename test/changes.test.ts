import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Engine, inspectInput } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'
import type { RunInput } from '../shared/contracts.ts'
const windows = { skip: process.platform !== 'win32' || process.arch !== 'x64' }
const before = '// owner: 0\n// note: 0\nexport const twice=n=>n\n'
const candidate = before.replace('=>n', '=>n*2')
const source = 'src/fn.mjs',
  old = 'src/예전 이름.txt',
  moved = '이동 완료.txt',
  fresh = 'new.txt',
  removed = 'src/obsolete.txt'
const tests = ['fn.test.mjs']
async function applyFixture(t: TestContext, gitMode = false) {
  const root = await realpath(await mkdtemp(join(import.meta.dirname, 'ac-operations-')))
  const home = join(root, 'profile'),
    dir = join(root, '대상 모듈'),
    registry = join(root, 'owners')
  for (const path of [home, dir, registry, join(dir, 'src')]) await mkdir(path)
  const put = (path: string, content: string) => writeFile(join(dir, path), content)
  const read = (path: string) => readFile(join(dir, path), 'utf8')
  const absent = (path: string) => assert.rejects(read(path), { code: 'ENOENT' })
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=local@example.invalid',
        '-c',
        'core.hooksPath=NUL',
        '-c',
        'core.autocrlf=false',
        ...args,
      ],
      {
        cwd: dir,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_GLOBAL: 'NUL',
          GIT_CONFIG_NOSYSTEM: '1',
        },
      },
    )
  await put(source, before)
  await put(
    tests[0],
    [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import {twice} from './src/fn.mjs'",
      "test('two copies',()=>assert.equal(twice(5),10))",
    ].join('\n'),
  )
  const staged = before.replace('owner: 0', 'owner: 1')
  const local = staged.replace('note: 0', 'note: 2')
  if (gitMode) {
    git('init', '-q', '--template=')
    git('add', '.')
    git('commit', '-qm', 'initial')
    await put(source, staged)
    git('add', '--', source)
    await put(source, local)
  } else {
    await put(old, 'move me\r\n')
    await put(removed, 'keep in backup\n')
  }
  const selected = {
    dir,
    base: gitMode ? ('commit' as const) : ('current' as const),
    tests,
    files: gitMode ? [source] : [source, old, removed],
    moves: gitMode ? [] : [{ from: old, to: moved }],
    create: gitMode ? [] : [fresh],
    remove: gitMode ? [] : [removed],
  }
  const expectedHash = (await inspectInput(home, selected)).baseHash
  const input: RunInput = {
    ...selected,
    scope: 'applicable',
    recipe: 'single',
    goal: '두 배 반환',
    allowSend: true,
    expectedHash,
  }
  const store = new Store(home)
  const engine = new Engine(
    store,
    home,
    async (request) => {
      assert.equal(request.files.find((x) => x.path === source)?.content, before)
      assert.ok(!request.files.some((f) => tests.includes(f.path)))
      request.onSession('fake-engine')
      const edits = [{ path: source, content: candidate }]
      if (!gitMode) edits.push({ path: fresh, content: 'new file\n' })
      return { edits, summary: 'fixture' }
    },
    registry,
  )
  t.after(async () => {
    await engine.stop()
    engine.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const key = randomUUID()
  const {
    receipt: { runId },
  } = store.claim(key, 'run', dir, input, () => store.create(key, input))
  engine.start(store.get(runId))
  const deadline = Date.now() + 35_000
  while (engine.slots.has(runId)) {
    const run = store.get(runId)
    if (run.state === 'waiting_tool_approval' && run.tool) {
      const tool = run.tool
      const body = { decision: 'allow_once', stateVersion: run.stateVersion, fingerprint: tool.fingerprint }
      const op = store.claim(randomUUID(), 'decide', tool.id, body, () =>
        engine.decide(tool.id, run.stateVersion, tool.fingerprint, 'allow_once'),
      )
      assert.ok(op.fresh)
      engine.signalDecision(runId, 'allow_once')
    }
    assert.ok(Date.now() < deadline, 'timeout at ' + run.phase)
    await pause(25)
  }
  const ready = store.get(runId)
  assert.equal(ready.state, 'waiting_approval', JSON.stringify([ready.phase, ready.reason, ready.check]))
  assert.ok(ready.review)
  assert.equal(await read(source), gitMode ? local : before)
  const receipt = await engine.writer.apply(randomUUID(), runId, {
    stateVersion: ready.stateVersion,
    generation: ready.review.generation,
    reviewHash: ready.review.reviewHash,
    postTest: false,
  })
  assert.equal(receipt.state, 'applied', JSON.stringify(receipt))
  const undo = (version: number, groups?: string[], key: string = randomUUID()) =>
    engine.writer.restore(key, receipt.id, 'undo', { version, groups })
  return { engine, receipt, read, put, absent, undo, git, staged, local }
}

test(
  'multi-file changes back up absence, group moves and undo only the outstanding operations',
  windows,
  async (t) => {
    const { engine, receipt, read, put, absent, undo } = await applyFixture(t)
    const group = receipt.groups.find((g) => g.paths.includes(old))
    assert.deepEqual(group?.paths, [old, moved])
    assert.equal(receipt.groups.length, 4)
    assert.equal(await read(source), candidate)
    assert.equal(await read(moved), 'move me\r\n')
    await absent(old)
    await absent(removed)
    assert.equal(await read(fresh), 'new file\n')
    const data = JSON.parse(await engine.writer.backupData(engine.writer.journal(receipt.id)))
    const backup = new Map<string, string | null>(
      data.files.map((f: { path: string; content: string | null }) => [f.path, f.content]),
    )
    assert.equal(backup.get(moved), null)
    assert.equal(backup.get(fresh), null)
    assert.equal(backup.get(old), 'move me\r\n')
    assert.equal(backup.get(removed), 'keep in backup\n')
    assert.equal(backup.get(source), before)
    await assert.rejects(undo(receipt.version, [old]), /INVALID_GROUP/)
    const firstKey = randomUUID()
    const groups = [group!.id, receipt.groups.find((g) => g.paths.includes(removed))!.id]
    const partial = await undo(receipt.version, groups, firstKey)
    assert.equal(partial.state, 'partially_undone')
    assert.equal(await read(old), 'move me\r\n')
    assert.equal(await read(removed), 'keep in backup\n')
    await absent(moved)
    assert.equal(await read(source), candidate)
    await put(old, 'new user edit after first undo\n')
    assert.equal((await undo(receipt.version, groups, firstKey)).state, 'partially_undone')
    const all = await undo(partial.version)
    assert.equal(all.state, 'undone')
    assert.equal(await read(old), 'new user edit after first undo\n')
    assert.equal(await read(source), before)
    await absent(fresh)
    assert.equal(
      all.groups.every((g) => g.restored),
      true,
    )
  },
)

test(
  'a conflicting move blocks the entire undo before any write, leaving independent groups selectable',
  windows,
  async (t) => {
    const { engine, receipt, read, put, absent, undo } = await applyFixture(t)
    await put(moved, 'manual edit\n')
    await assert.rejects(undo(receipt.version), /UNDO_CONFLICT/)
    assert.equal(await read(source), candidate)
    assert.equal(await read(moved), 'manual edit\n')
    assert.equal(await read(fresh), 'new file\n')
    await absent(old)
    await absent(removed)
    assert.equal(engine.writer.receipt(receipt.id).version, receipt.version)
    const safe = receipt.groups.filter((g) => !g.paths.includes(moved)).map((g) => g.id)
    const partial = await undo(receipt.version, safe)
    assert.equal(partial.state, 'partially_undone')
    assert.equal(await read(source), before)
    await absent(fresh)
    await absent(old)
    assert.equal(await read(moved), 'manual edit\n')
    await assert.rejects(undo(partial.version), /UNDO_CONFLICT/)
  },
)

test(
  'preserve a staged edit and local edit during apply, refuse automatic undo after staging or committing',
  windows,
  async (t) => {
    const { receipt, read, undo, git, staged, local } = await applyFixture(t, true)
    const merged = local.replace('=>n', '=>n*2')
    assert.equal(await read(source), merged)
    assert.equal(git('show', ':' + source).toString(), staged)
    git('add', '--', source)
    await assert.rejects(undo(receipt.version), /REPOSITORY_CHANGED/)
    assert.equal(await read(source), merged)
    git('commit', '-qm', 'user commit')
    await assert.rejects(undo(receipt.version), /REPOSITORY_CHANGED/)
    assert.equal(await read(source), merged)
    assert.equal(git('show', 'HEAD:' + source).toString(), merged)
  },
)

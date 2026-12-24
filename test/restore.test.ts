import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm, utimes, unlink, readdir } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Engine, inspectInput } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'
import { preview } from '../daemon/workspace.ts'
import { previewCleanup } from '../daemon/gc.ts'
import { join } from 'node:path'
import { preflight, readDisk, probeRestoration, replaceDisk, type DiskFile } from '../daemon/effects.ts'

const win = { skip: process.platform !== 'win32' || process.arch !== 'x64' }
const source = '이전.txt',
  target = '새 이름.txt'
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(import.meta.dirname, 'restore-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = (p: string) => join(dir, p)
  const write = (p: string, data: string) => writeFile(file(p), data)
  const content = async (p: string) => readFile(file(p), 'utf8')
  const inspect = async (...paths: string[]) =>
    preflight(dir, await Promise.all(paths.map((p) => readDisk(dir, p))))
  const flags = (p: string, ...args: string[]) =>
    execFileSync(join(process.env.SystemRoot!, 'System32', 'attrib.exe'), [...args, file(p)], {
      windowsHide: true,
    })
  await write(source, '원래 내용\r\n')
  await utimes(file(source), 946684800, 946684800)
  return { dir, file, write, content, inspect, flags }
}

test('V60 · preserve NTFS file attributes and original write time on move and restore', win, async (t) => {
  const { dir, inspect, flags } = await fixture(t)
  flags(source, '+I')
  const [before, absent] = await inspect(source, target)
  assert.equal(before.attributes!.flags & 8192, 8192)
  assert.equal(absent.attributes, null)
  await probeRestoration(dir, [before, { path: target, attributes: before.attributes }])
  const move = async (...args: [DiskFile, string | null]) =>
    replaceDisk(
      dir,
      ...args,
      async () => {},
      () => {},
      undefined,
      before.attributes,
    )
  const created = await move(absent, before.content)
  const removed = await move(before, null)
  assert.deepEqual(created.attributes, before.attributes)
  const restored = await move(removed, before.content)
  await move(created, null)
  assert.deepEqual(restored.attributes, before.attributes)
  assert.deepEqual((await inspect(source))[0].attributes, before.attributes)
  assert.deepEqual(await readdir(dir), [source])
})

test('V60 · reject files whose cleared archive bit cannot be preserved through commit', win, async (t) => {
  const { dir, inspect, flags } = await fixture(t)
  flags(source, '-A')
  await assert.rejects(inspect(source, target), /UNSAFE_FILE_ATTRIBUTES/)
  assert.deepEqual(await readdir(dir), [source])
})

test('V60 · reject protected ACLs before review without changing the original', win, async (t) => {
  const { file, inspect, content, dir } = await fixture(t)
  const before = await content(source)
  // Disable inheritance only on this new fixture while retaining all its ACEs.
  execFileSync(join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [file(source), '/inheritance:d'], {
    windowsHide: true,
  })
  // A restricted Windows token can make icacls report success while
  // leaving the fixture's DACL inherited. Check that precondition separately.
  const protectedAcl = execFileSync(
    join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', '(Get-Acl -LiteralPath $env:AC_TEST_PATH -ErrorAction Stop).AreAccessRulesProtected'],
    { env: { SystemRoot: process.env.SystemRoot, AC_TEST_PATH: file(source) }, windowsHide: true, encoding: 'utf8' },
  ).trim()
  if (protectedAcl === 'False') return t.skip('Windows sandbox kept the fixture ACL inherited')
  assert.equal(protectedAcl, 'True')
  await assert.rejects(inspect(source, target), /UNSAFE_FILE_ATTRIBUTES/)
  assert.equal(await content(source), before)
  assert.deepEqual(await readdir(dir), [source])
})

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'core.hooksPath=NUL', '-c', 'core.autocrlf=false', ...args], {
    cwd: dir,
    windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: 'NUL',
    },
  })
test(
  'V60 · reject alias, canonical Unicode and staged-name collisions before generating a proposal',
  win,
  async (t) => {
    const { dir, write, file, content } = await fixture(t)
    const plan = (from: string, to: string) =>
      preview({ dir, files: [from], base: 'current', moves: [{ from, to }] })
    await write('Keep.txt', 'user')
    await write('café.txt', 'owner')
    await assert.rejects(plan(source, 'keep.txt'), /DUPLICATE_PATH/)
    await assert.rejects(plan('KEEP.txt', target), /DUPLICATE_PATH/)
    await assert.rejects(plan(source, 'cafe\u0301.txt'), /DUPLICATE_PATH/)
    await assert.rejects(plan('Keep.txt', 'KEEP.TXT'), /DUPLICATE_PATH/)
    await assert.rejects(
      preview({
        dir,
        files: ['Keep.txt', source],
        base: 'current',
        moves: [
          { from: source, to: 'First.txt' },
          { from: 'Keep.txt', to: 'FIRST.txt' },
        ],
      }),
      /DUPLICATE_PATH/,
    )
    git(dir, 'init', '-q', '--template=')
    git(dir, 'add', '--', 'Keep.txt')
    await unlink(file('Keep.txt'))
    await assert.rejects(plan(source, 'keep.txt'), /DESTINATION_TRACKED/)
    assert.equal(git(dir, 'show', ':Keep.txt').toString(), 'user')
    assert.equal(await content(source), '원래 내용\r\n')
  },
)
test('V60 · ADS and hidden files are refused before staging changes', win, async (t) => {
  const { dir, file, inspect, flags, content } = await fixture(t)
  flags(source, '+H')
  await assert.rejects(inspect(source, target), /UNSAFE_FILE_ATTRIBUTES/)
  flags(source, '-H')
  await writeFile(file(source) + ':custom', 'owner data')
  await assert.rejects(inspect(source, target), /UNSAFE_FILE_ATTRIBUTES/)
  assert.equal(await readFile(file(source) + ':custom', 'utf8'), 'owner data')
  assert.equal(await content(source), '원래 내용\r\n')
  assert.deepEqual(await readdir(dir), [source])
})

async function batch(t: TestContext, unborn = false) {
  const root = await mkdtemp(join(import.meta.dirname, 'ac-journal-'))
  const [home, registry, dir] = ['private', 'owners', '사용자'].map((n) => join(root, n))
  for (const folder of [home, registry, dir, join(dir, 'src'), join(dir, 'dst')]) await mkdir(folder)
  const moves = [0, 1, 2].map((n) => ({ from: 'src/' + n + '.txt', to: 'dst/' + n + '.txt' }))
  const path = (p: string) => join(dir, p)
  const read = (p: string) => readFile(path(p), 'utf8')
  const absent = (p: string) => assert.rejects(read(p), { code: 'ENOENT' })
  const flags = (p: string, ...args: string[]) =>
    execFileSync(join(process.env.SystemRoot!, 'System32', 'attrib.exe'), [...args, path(p)], {
      windowsHide: true,
    })
  const files = moves.map((m) => m.from)
  for (const [i, name] of files.entries()) {
    await writeFile(path(name), '\ufeff원본 ' + i + '\r\n')
    await utimes(path(name), 851000000 + i, 851000000 + i)
  }
  flags(files[0], '+I')
  const tests = ['owner.test.mjs']
  await writeFile(
    path(tests[0]),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {existsSync} from 'node:fs'\ntest('move',()=>assert.equal(existsSync('src/0.txt') || existsSync('dst/0.txt'),true))\n",
  )
  if (unborn) {
    git(dir, 'init', '-q', '--template=')
    git(dir, 'add', '--', files[1])
    await writeFile(path(files[1]), '작업본 별도 내용\n')
  }
  const before = await preflight(dir, await Promise.all(files.map((p) => readDisk(dir, p))))
  function open() {
    const db = new Store(home)
    const engine = new Engine(
      db,
      home,
      async () => ({ summary: '명시한 파일 세 건 이동', edits: [] }),
      registry,
    )
    const writer = engine.writer
    const close = async () => {
      await engine.stop()
      engine.close()
      db.close()
    }
    return { db, engine, writer, close }
  }
  let ctx = open()
  t.after(async () => {
    await ctx.close()
    await rm(root, { recursive: true, force: true })
  })
  const selected = { dir, files, tests, base: 'current' as const, moves }
  const input = {
    ...selected,
    expectedHash: (await inspectInput(home, selected)).baseHash,
    goal: '세 파일 이동',
    recipe: 'single' as const,
    scope: 'applicable' as const,
    allowSend: true as const,
  }
  const key = randomUUID()
  const id = ctx.db.claim(key, 'run', dir, input, () => ctx.db.create(key, input)).receipt.runId
  ctx.engine.start(ctx.db.get(id))
  const limit = Date.now() + 45000
  while (ctx.engine.slots.has(id)) {
    const run = ctx.db.get(id)
    if (run.state === 'waiting_tool_approval' && run.tool) {
      const tool = run.tool
      ctx.db.claim(randomUUID(), 'decide', tool.id, {}, () =>
        ctx.engine.decide(tool.id, run.stateVersion, tool.fingerprint, 'allow_once'),
      )
      ctx.engine.signalDecision(id, 'allow_once')
    }
    assert.ok(Date.now() < limit, 'timeout at ' + run.phase)
    await sleep(20)
  }
  const ready = ctx.db.get(id)
  assert.equal(ready.state, 'waiting_approval', JSON.stringify([ready.phase, ready.reason, ready.check]))
  const apply = () =>
    ctx.writer.apply(randomUUID(), id, {
      stateVersion: ready.stateVersion,
      generation: ready.review!.generation,
      reviewHash: ready.review!.reviewHash,
      postTest: false,
    })
  const crash = async (action: 'apply' | 'undo', phase: string) => {
    await ctx.close()
    const stop = spawnSync(
      process.execPath,
      [join(import.meta.dirname, 'fixtures', 'crash.ts'), home, registry, id, phase, action],
      { windowsHide: true, timeout: 50000, encoding: 'utf8' },
    )
    ctx = open()
    assert.equal(stop.status, 77, stop.stderr + stop.stdout)
    const r = ctx.writer.receipt(ctx.db.get(id).receiptId!)
    assert.equal(r.state, 'partial')
    return r
  }
  const recover = async (r: { id: string; version: number }) => {
    const { observation } = await ctx.writer.observe(r.id)
    return ctx.writer.restore(randomUUID(), r.id, 'recover', { version: r.version, observation })
  }
  return { dir, id, home, path, read, absent, flags, moves, before, apply, crash, recover, ctx: () => ctx }
}

test(
  'V60 · unborn Git index is untouched across three moves, partial Undo and final restore',
  win,
  async (t) => {
    const f = await batch(t, true)
    const staged = await readFile(f.path('.git/index'))
    const result = await f.apply()
    const { db, writer } = f.ctx()
    assert.equal(result.state, 'applied', result.problem)
    const backup = JSON.parse(await writer.backupData(writer.journal(result.id)))
    assert.equal(backup.format, 2)
    assert.equal(backup.groups.length, 3)
    assert.equal(backup.files.length, 6)
    for (const [index, m] of f.moves.entries()) {
      const old = backup.files.find((v: DiskFile) => v.path === m.from)
      const next = backup.files.find((v: DiskFile) => v.path === m.to)
      assert.equal(old.group, next.group)
      assert.equal(old.present, true)
      assert.equal(next.present, false)
      assert.equal(next.after.hash, old.hash)
      assert.equal(old.identity, f.before[index].identity)
      assert.deepEqual(old.attributes, f.before[index].attributes)
      assert.deepEqual((await preflight(f.dir, [await readDisk(f.dir, m.to)]))[0].attributes, old.attributes)
      await f.absent(m.from)
    }
    const partial = await writer.restore(randomUUID(), result.id, 'undo', {
      version: result.version,
      groups: [result.groups[0].id],
    })
    assert.equal(partial.state, 'partially_undone', partial.problem)
    const preview = await previewCleanup(db, 0, writer.registry)
    assert.equal(preview.items.find((i) => i.runId === f.id)?.protected, true)
    assert.ok(await writer.backupData(writer.journal(result.id)))
    const undone = await writer.restore(randomUUID(), result.id, 'undo', { version: partial.version })
    assert.equal(undone.state, 'undone', undone.problem)
    for (const [index, m] of f.moves.entries()) {
      assert.equal(await f.read(m.from), f.before[index].content)
      assert.deepEqual(
        (await preflight(f.dir, [await readDisk(f.dir, m.from)]))[0].attributes,
        f.before[index].attributes,
      )
      await f.absent(m.to)
    }
    assert.deepEqual(await readFile(f.path('.git/index')), staged)
  },
)
test(
  'V60 · interrupted first destination reconciles by file ID and restores the absent endpoint',
  win,
  async (t) => {
    const f = await batch(t)
    const interrupted = await f.crash('apply', 'after_os_write')
    const restored = await f.recover(interrupted)
    assert.equal(restored.state, 'failed_rolled_back', restored.problem)
    for (const [i, m] of f.moves.entries()) {
      assert.equal(await f.read(m.from), f.before[i].content)
      await f.absent(m.to)
    }
  },
)
test('V60 · user saves to the other end of a partially written move block its reversal', win, async (t) => {
  const f = await batch(t)
  const interrupted = await f.crash('apply', 'after_os_write')
  const { writer } = f.ctx()
  const started = writer.journal(interrupted.id).operations.find((o) => o.intent)!
  const index = f.moves.findIndex((m) => m.to === started.before.path)
  const m = f.moves[index]
  await writeFile(f.path(m.from), '새 작업 내용')
  const held = await f.recover(interrupted)
  assert.equal(held.state, 'partial')
  assert.equal(await f.read(m.from), '새 작업 내용')
  assert.equal(await f.read(m.to), f.before[index].content)
  assert.throws(() => writer.registry.check(f.dir), { status: 423 })
})
test(
  'V60 · an editor save during interrupted Undo recovery protects the paired destination',
  win,
  async (t) => {
    const f = await batch(t)
    const result = await f.apply()
    assert.equal(result.state, 'applied', result.problem)
    const interrupted = await f.crash('undo', 'effect_confirmed')
    const { writer } = f.ctx()
    const journal = writer.journal(interrupted.id)
    const first = journal.operations.find((o) => o.restored)!
    const index = f.moves.findIndex((m) => m.from === first.before.path)
    const m = f.moves[index]
    writer.boundary = (phase) => {
      if (phase === 'effect_confirmed') {
        writer.boundary = undefined
        writeFileSync(f.path(m.from), '사용자 저장')
      }
    }
    const held = await f.recover(interrupted)
    assert.equal(held.state, 'partial')
    assert.equal(await f.read(m.from), '사용자 저장')
    assert.equal(await f.read(m.to), f.before[index].content)
    const again = await f.recover(held)
    assert.equal(again.state, 'partial')
    for (const [i, other] of f.moves.entries()) {
      if (i === index) continue
      assert.equal(await f.read(other.from), f.before[i].content)
      await f.absent(other.to)
    }
    assert.equal(await f.read(m.from), '사용자 저장')
    assert.equal(await f.read(m.to), f.before[index].content)
  },
)
test('V60 · attribute-only change invalidates the review before the first effect', win, async (t) => {
  const f = await batch(t)
  f.flags(f.moves[1].from, '+I')
  const held = await f.apply()
  assert.equal(held.state, 'aborted_before_write')
  assert.equal(held.problem, 'DISK_CHANGED')
  for (const [i, m] of f.moves.entries()) {
    assert.equal(await f.read(m.from), f.before[i].content)
    await f.absent(m.to)
  }
})

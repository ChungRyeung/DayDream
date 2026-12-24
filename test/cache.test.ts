import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, readdir, writeFile, readFile, symlink, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitPlumbing, preview, snapshot } from '../daemon/workspace.ts'

async function fixture(t: TestContext, large = false) {
  const root = await mkdtemp(join(tmpdir(), 'ac-snap-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'repo')
  const cacheRoot = join(root, 'cache')
  await mkdir(dir)
  await gitPlumbing(dir, ['init', '--quiet', '--template='])
  const selected = ['approved.txt']
  await writeFile(join(dir, 'approved.txt'), 'selected content')
  await writeFile(join(dir, '.env'), 'password=NOT_IN_SNAPSHOT')
  if (large) {
    await mkdir(join(dir, 'src'))
    for (let i = 0; i < 30; i++) {
      const path = 'src/file' + i + '.js'
      selected.push(path)
      await writeFile(join(dir, path), '// ' + i + '\n' + 'let a = 1;\n'.repeat(700))
    }
  }
  await gitPlumbing(dir, ['add', '--', ...selected, '.env'])
  await gitPlumbing(dir, [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@localhost.invalid',
    'commit',
    '--quiet',
    '-m',
    'private original history',
  ])
  const selection = { dir, files: selected, base: 'current' as const }
  const { baseHash, head } = await preview(selection)
  let index = 0
  const run = async (cache: string | undefined = cacheRoot, expectedHash = baseHash) => {
    const attemptDir = join(root, 'attempt-' + index++)
    await mkdir(attemptDir)
    return snapshot({ ...selection, expectedHash, attemptDir, cacheRoot: cache })
  }
  return { root, dir, cacheRoot, run, head, baseHash, selection }
}

for (const large of [false, true])
  test(
    'V52: independent Git cache with ' + (large ? '31 selected files' : 'one selected file'),
    async (t) => {
      const { dir, run, head, selection, baseHash } = await fixture(t, large)
      const baseline = await run('')
      assert.equal(baseline.cache, 'bypass')
      const cold = await run()
      assert.equal(cold.cache, 'miss')
      const warm = await run()
      assert.equal(warm.cache, 'hit')
      assert.equal(warm.detachedHead, cold.detachedHead)
      assert.notEqual(warm.detachedHead, head)
      assert(warm.cacheBytes! > 0)
      const { candidateDir } = warm
      const git = async (args: string[]) => (await gitPlumbing(candidateDir, args)).toString().trim()
      assert.equal(await git(['rev-parse', 'HEAD']), warm.detachedHead)
      assert.equal(await git(['rev-list', '--count', 'HEAD']), '1')
      assert.equal(await git(['status', '--porcelain']), '')
      assert.equal(await git(['ls-tree', '-r', '--name-only', 'HEAD']), selection.files.toSorted().join('\n'))
      assert.equal(await git(['show', 'HEAD:approved.txt']), 'selected content')
      assert.equal(await git(['remote']), '')
      assert.equal(await git(['config', '--local', '--get', 'protocol.allow']), 'never')
      await assert.rejects(git(['cat-file', '-e', head!]))
      await assert.rejects(readFile(join(candidateDir, '.git', 'objects', 'info', 'alternates')))
      const blob = await git(['rev-parse', 'HEAD:approved.txt'])
      for (const root of [dir, cold.candidateDir, candidateDir]) {
        const stat = await lstat(join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2)))
        assert.equal(stat.nlink, 1)
      }
      await writeFile(join(candidateDir, 'approved.txt'), 'different')
      await writeFile(join(candidateDir, '.git', 'config'), 'bad local config')
      const start = Date.now()
      const [a, b] = await Promise.all([run(), run()])
      const simultaneous = Date.now() - start
      assert.notEqual(a.candidateDir, b.candidateDir)
      for (const clone of [a, b]) {
        assert.equal(clone.cache, 'hit')
        assert.equal(
          (await gitPlumbing(clone.candidateDir, ['show', 'HEAD:approved.txt'])).toString(),
          'selected content',
        )
        assert.equal(await readFile(join(clone.candidateDir, 'approved.txt'), 'utf8'), 'selected content')
      }
      assert.equal((await preview(selection)).baseHash, baseHash)
      assert.equal(await readFile(join(dir, '.env'), 'utf8'), 'password=NOT_IN_SNAPSHOT')
      t.diagnostic(
        JSON.stringify({
          baselineMs: baseline.preparationMs,
          coldMs: cold.preparationMs,
          warmMs: warm.preparationMs,
          bytes: warm.cacheBytes,
          simultaneousMs: simultaneous,
        }),
      )
    },
  )

test('private worktree preparation isolates simultaneous cache hits and holds an interrupted attempt', async (t) => {
  const { root, dir, run, selection, cacheRoot, baseHash } = await fixture(t)
  const source = async () =>
    Promise.all([
      readFile(join(dir, '.git', 'config')),
      readFile(join(dir, '.git', 'index')),
      gitPlumbing(dir, ['worktree', 'list', '--porcelain']),
      gitPlumbing(dir, ['for-each-ref']),
      gitPlumbing(dir, ['stash', 'list']),
    ])
  const original = await source()
  await run()
  const start = async (name: string) => {
    const attemptDir = join(root, name)
    await mkdir(attemptDir)
    return snapshot({ ...selection, cacheRoot, expectedHash: baseHash, attemptDir }, true)
  }
  const [a, b] = await Promise.all([start('private-1'), start('private-2')])
  for (const s of [a, b]) {
    assert.equal(s.cache, 'hit')
    assert.ok(s.privateWorktree)
    assert.equal(await readFile(join(s.baseDir, 'approved.txt'), 'utf8'), 'selected content')
    await assert.rejects(lstat(join(s.baseDir, '.git')), { code: 'ENOENT' })
    await assert.rejects(lstat(join(s.candidateDir, '.git', 'worktrees')), { code: 'ENOENT' })
    await assert.rejects(lstat(join(s.candidateDir, '.env')), { code: 'ENOENT' })
  }
  const attemptDir = join(root, 'held')
  await mkdir(join(attemptDir, 'wt'), { recursive: true })
  const manual = join(attemptDir, 'wt', 'manual.txt')
  await writeFile(manual, 'preserve')
  await writeFile(join(attemptDir, '.ac-private-worktree'), 'unknown')
  await assert.rejects(
    snapshot({ ...selection, cacheRoot, expectedHash: baseHash, attemptDir }, true),
    /PRIVATE_WORKTREE_HELD/,
  )
  assert.equal(await readFile(manual, 'utf8'), 'preserve')
  await writeFile(join(dir, '.gitattributes'), '* text eol=crlf\n')
  const attributed = { ...selection, files: [...selection.files, '.gitattributes'] }
  const path = join(root, 'attributes')
  await mkdir(path)
  const fallback = await snapshot(
    { ...attributed, expectedHash: (await preview(attributed)).baseHash, attemptDir: path },
    true,
  )
  assert.equal(fallback.privateWorktree, undefined)
  assert.equal(await readFile(join(fallback.baseDir, 'approved.txt'), 'utf8'), 'selected content')
  assert.deepEqual(await source(), original)
})

test('cache tampering, source change, and overlapping roots never restore stale data', async (t) => {
  const { cacheRoot, dir, run, selection } = await fixture(t)
  assert.equal((await run()).cache, 'miss')
  const [slot] = await readdir(cacheRoot)
  const image = await readFile(join(cacheRoot, slot))
  image[image.length - 4] ^= 1
  await writeFile(join(cacheRoot, slot), image)
  const fresh = await run()
  assert.equal(fresh.cache, 'bypass')
  assert.equal(
    (await gitPlumbing(fresh.candidateDir, ['show', 'HEAD:approved.txt'])).toString(),
    'selected content',
  )
  assert.equal((await run(join(dir, 'cache'))).cache, 'bypass')
  assert.deepEqual(await readdir(dir), ['.env', '.git', 'approved.txt'])
  await writeFile(join(dir, 'approved.txt'), 'new version')
  await assert.rejects(run(), /BASE_CHANGED/)
  const updated = await run(cacheRoot, (await preview(selection)).baseHash)
  assert.notEqual(updated.cache, 'hit')
  assert.equal(
    (await gitPlumbing(updated.candidateDir, ['show', 'HEAD:approved.txt'])).toString(),
    'new version',
  )
})

test('cache directories behind a junction are bypassed', async (t) => {
  const { root, cacheRoot, run } = await fixture(t)
  const outside = join(root, 'outside')
  await mkdir(outside)
  try {
    await symlink(outside, cacheRoot, 'junction')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Sandbox cannot create junctions')
    throw error
  }
  assert.equal((await run()).cache, 'bypass')
  assert.deepEqual(await readdir(outside), [])
})

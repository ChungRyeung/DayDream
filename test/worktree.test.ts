import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  open,
  unlink,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, relative } from 'node:path'
import { gitPlumbing, preview, snapshot } from '../daemon/workspace.ts'
import { isolation } from '../daemon/edition.ts'

// Deliberately confined to a disposable, generated repository. No user path,
// hook, configuration, cleanup command or arbitrary ref is accepted here.
async function bytes(path: string): Promise<number> {
  let total = 0
  for (const f of await readdir(path, { withFileTypes: true })) {
    const p = join(path, f.name)
    if (f.isFile()) total += (await lstat(p)).size
    if (f.isDirectory()) total += await bytes(p)
  }
  return total
}
const git = async (dir: string, ...args: string[]) => (await gitPlumbing(dir, args)).toString('utf8').trim()
const common = async (dir: string) =>
  realpath(await git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
const admin = async (dir: string) => realpath(await git(dir, 'rev-parse', '--absolute-git-dir'))
async function stamp(path: string) {
  const s = await lstat(path, { bigint: true })
  assert.ok(s.isDirectory() && !s.isSymbolicLink())
  return [s.dev, s.ino, s.birthtimeNs].join('/')
}
test('V52 linked checkout: interruption, busy branch, shared writes and ownership-fenced cleanup', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ac-worktree-')))
  t.after(async () => {
    assert.equal(dirname(root), await realpath(tmpdir()))
    await rm(root, { recursive: true, force: true })
  })
  const dir = join(root, 'original'),
    busy = join(root, 'busy'),
    own = join(root, 'owned')
  const attemptDir = join(root, 'attempt')
  for (const p of [dir, attemptDir]) await mkdir(p)
  await git(dir, 'init', '--quiet', '--template=')
  const files = Array.from({ length: 31 }, (_, i) => 'file' + i + '.txt')
  for (const f of files) await writeFile(join(dir, f), f + '\n' + 'abcdef'.repeat(1000))
  await git(dir, 'add', '--', ...files)
  await git(
    dir,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=fixture@localhost.invalid',
    'commit',
    '-q',
    '-m',
    'Original',
  )
  const shared = await common(dir)
  const head = await git(dir, 'rev-parse', 'HEAD')
  await git(dir, 'worktree', 'add', '-b', 'occupied', busy, 'HEAD')
  await writeFile(join(busy, 'private.txt'), 'user edit')
  await git(dir, 'worktree', 'lock', '--reason', 'in use', busy)
  await assert.rejects(git(dir, 'worktree', 'add', join(root, 'duplicate'), 'occupied'), /GIT_READ_FAILED/)
  const state = async () => ({
    refs: await git(dir, 'for-each-ref', '--format=%(refname) %(objectname)'),
    stash: await git(dir, 'stash', 'list'),
    config: await readFile(join(shared, 'config'), 'utf8'),
    head: await git(dir, 'rev-parse', 'HEAD'),
    dirty: await git(dir, 'status', '--porcelain'),
  })
  const before = await state()
  const selection = { dir, files, base: 'current' as const }
  const { baseHash } = await preview(selection)
  const t0 = performance.now()
  const independent = await snapshot({ ...selection, expectedHash: baseHash, attemptDir, cacheRoot: '' })
  const snapshotMs = Math.round(performance.now() - t0)
  assert.notEqual(await common(independent.candidateDir), shared)
  // DEV-36b: even with a locked sibling, the opt-in preparation command
  // touches only a disposable private mirror, never the user's common dir.
  const scratch = join(root, 'private')
  await mkdir(scratch)
  const prepared = await snapshot({ ...selection, expectedHash: baseHash, attemptDir: scratch }, true)
  assert.ok(prepared.privateWorktree)
  assert.ok(prepared.privateWorktree.mirrorBytes > 0)
  assert.equal(prepared.privateWorktree.checkoutBytes, await bytes(prepared.baseDir))
  assert.notEqual(await common(prepared.candidateDir), shared)
  assert.equal((await readdir(scratch)).sort().join(), 'a,b')
  assert.equal(
    (await git(prepared.candidateDir, 'worktree', 'list', '--porcelain')).split('worktree ').length,
    2,
  )
  assert.equal(await git(prepared.candidateDir, 'remote'), '')
  assert.equal(await git(prepared.candidateDir, 'rev-list', '--count', 'HEAD'), '1')
  assert.equal(await readFile(join(busy, 'private.txt'), 'utf8'), 'user edit')
  assert.deepEqual(await state(), before)
  t.diagnostic(
    JSON.stringify({ privatePreparation: prepared.privateWorktree, totalMs: prepared.preparationMs }),
  )
  const receipt = join(root, 'registration.json')
  await writeFile(receipt, JSON.stringify({ own, head, stage: 'intent' }), { flag: 'wx' })
  const start = performance.now()
  await git(dir, 'worktree', 'add', '--detach', own, head)
  const linkedMs = Math.round(performance.now() - start)
  const meta = await admin(own)
  assert.equal(await common(own), shared)
  assert.notEqual(meta, await admin(busy))
  assert.equal(dirname(meta), join(shared, 'worktrees'))
  const linkedBytes = (await bytes(own)) + (await bytes(meta))
  async function recover(path: string) {
    const ticket = JSON.parse(await readFile(receipt, 'utf8'))
    if (
      ticket.stage !== 'registered' ||
      path !== own ||
      ticket.own !== path ||
      (await realpath(path)) !== path ||
      ticket.identity !== (await stamp(path)) ||
      ticket.meta !== (await admin(path)) ||
      ticket.adminId !== (await stamp(ticket.meta)) ||
      ticket.head !== (await git(path, 'rev-parse', 'HEAD')) ||
      (await common(path)) !== shared ||
      ticket.meta !== meta ||
      (await gitPlumbing(path, ['symbolic-ref', '--quiet', 'HEAD'], [0, 1])).length > 0
    )
      return 'hold'
    if (await git(path, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching')) return 'hold'
    try {
      await git(dir, 'worktree', 'remove', path)
      return 'removed'
    } catch {
      return 'hold'
    }
  }
  // Restart after git registered but before the receipt was fully persisted.
  assert.equal(await recover(own), 'hold')
  const ticket = {
    stage: 'registered',
    own,
    head,
    meta,
    identity: await stamp(own),
    adminId: await stamp(meta),
  }
  await writeFile(receipt, JSON.stringify(ticket))
  assert.equal(await recover(busy), 'hold')
  await writeFile(receipt, JSON.stringify({ ...ticket, identity: 'other' }))
  assert.equal(await recover(own), 'hold')
  await writeFile(receipt, JSON.stringify(ticket))
  await writeFile(join(own, files[0]), 'unsaved edits')
  assert.equal(await recover(own), 'hold')
  await assert.rejects(git(dir, 'worktree', 'remove', own), /GIT_READ_FAILED/)
  assert.equal(await readFile(join(own, files[0]), 'utf8'), 'unsaved edits')
  await writeFile(join(own, files[0]), await readFile(join(dir, files[0])))
  await git(dir, 'worktree', 'lock', '--reason', 'fixture', own)
  assert.equal(await recover(own), 'hold')
  await git(dir, 'worktree', 'unlock', own)
  const writable: string[] = []
  for (const item of ['refs', 'refs/heads', 'config']) {
    assert.equal(
      await realpath(await git(own, 'rev-parse', '--path-format=absolute', '--git-path', item)),
      join(shared, item),
    )
    // Probe real write handles in the disposable repository. Don't write any data
    // or put a valid ref in the namespace.
    const config = item === 'config'
    const path = config ? join(shared, item) : join(shared, item, '.ac-write-test')
    const handle = await open(path, config ? 'r+' : 'wx')
    await handle.close()
    if (!config) await unlink(path)
    writable.push(item)
  }
  const stash = await git(own, 'rev-parse', '--path-format=absolute', '--git-path', 'refs/stash')
  assert.equal(relative(shared, stash), join('refs', 'stash'))
  assert.equal(isolation.worktree, false)
  assert.ok(writable.includes('refs') && writable.includes('config'))
  assert.equal(await recover(own), 'removed')
  await assert.rejects(lstat(own), { code: 'ENOENT' })
  await assert.rejects(lstat(meta), { code: 'ENOENT' })
  assert.equal(await readFile(join(busy, 'private.txt'), 'utf8'), 'user edit')
  assert.match(await git(dir, 'worktree', 'list', '--porcelain'), /locked in use/)
  assert.deepEqual(await state(), before)
  t.diagnostic(
    JSON.stringify({
      node: process.version,
      platform: process.platform,
      git: await git(dir, '--version'),
      files: files.length,
      logicalBytes: { independent: await bytes(independent.candidateDir), linkedIncludingAdmin: linkedBytes },
      snapshotMs,
      linkedMs,
      writable,
      stashShared: true,
      release: 'held',
      fallback: isolation.default,
    }),
  )
})

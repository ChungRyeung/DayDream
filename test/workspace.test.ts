import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, link, writeFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { preview, snapshot, propose, collectPatch, selectedGitDiff } from '../daemon/workspace.ts'
import { repositoryIdentity } from '../daemon/merge.ts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ac-workspace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, '프로젝트 1')
  const dir = join(repo, '결제')
  const attemptDir = join(root, 'attempt')
  const path = 'src/계산 함수.ts'
  const file = join(dir, path)
  const text = 'const round = Math.floor\r\n'
  const input = { dir, files: [path], base: 'current' as const }
  await mkdir(join(dir, 'src'), { recursive: true })
  await mkdir(attemptDir)
  await writeFile(file, text)
  return { root, repo, dir, attemptDir, path, file, text, input }
}

function git(cwd: string, args: string[], input?: string) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.hooksPath=disabled',
      ...args,
    ],
    {
      cwd,
      input,
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      },
    },
  )
}

test('current produces an applicable UTF-8 patch without changing the source', async (t) => {
  const { path, file, input, attemptDir, text } = await fixture(t)
  const info = await preview(input)
  assert.equal(info.head, null)
  assert.equal(JSON.stringify(info).includes('Math.floor'), false)
  const copy = await snapshot({ ...input, attemptDir, expectedHash: info.baseHash })
  const content = 'const round = Math.round\r\n'
  const result = await propose(copy, [{ path, content }])
  assert.deepEqual(result.changed, [path])
  assert.equal(result.patchHash, createHash('sha256').update(result.patch).digest('hex'))
  assert.match(result.patch, /\+const round = Math.round\r\n/)
  assert.equal(await readFile(file, 'utf8'), text)
  assert.equal(await readFile(join(copy.baseDir, path), 'utf8'), text)
  assert.equal(await readFile(join(copy.candidateDir, path), 'utf8'), content)
  git(copy.baseDir, ['apply', '--check', '-'], result.patch)
  assert.deepEqual(await preview(input), info)
  await assert.rejects(snapshot({ ...input, attemptDir, expectedHash: info.baseHash }), /EEXIST/)
})

test('V21 · PC diff isolates the selected Git layers and preserves the index', async (t) => {
  const { repo, file, input, attemptDir } = await fixture(t)
  git(repo, ['init', '-q', '--template='])
  git(repo, ['add', '.'])
  git(repo, ['commit', '-qm', 'base'])
  await writeFile(file, 'stage\n')
  git(repo, ['add', '.'])
  const index = await readFile(join(repo, '.git', 'index'))
  await writeFile(file, 'disk\n')
  const get = (mode: string) => selectedGitDiff(input, mode, attemptDir)
  assert.match((await get('staged')).patch, /\+stage/)
  assert.match((await get('unstaged')).patch, /-stage\n\+disk/)
  assert.match((await get('all')).patch, /-const round[\s\S]*\+disk/)
  await assert.rejects(get('../'), /INVALID_INPUT/)
  assert.deepEqual(await readFile(join(repo, '.git', 'index')), index)
  assert.deepEqual(await readdir(attemptDir), [])
})
test('commit, index and disk stay separate for a selected Git subfolder', async (t) => {
  const { repo, dir, file, text, input, path, attemptDir, root } = await fixture(t)
  git(repo, ['init', '-q', '--template='])
  git(repo, ['add', '.'])
  git(repo, ['commit', '-qm', 'base'])
  await writeFile(file, 'const staged = 1\n')
  git(repo, ['add', '.'])
  await writeFile(file, 'const local = 2\n')
  // Any accidental checkout/clean of user files would invoke the required filter.
  await writeFile(join(repo, '.gitattributes'), '*.ts filter=blocked\n')
  git(repo, ['config', 'filter.blocked.required', 'true'])
  const index = await readFile(join(repo, '.git', 'index'))
  const commit = await preview({ ...input, base: 'commit' })
  assert.deepEqual(commit.gitChanges, [{ path, headToIndex: 'modified', indexToDisk: 'not_read' }])
  assert.equal(commit.head, git(repo, ['rev-parse', 'HEAD']).toString().trim())
  const committed = await snapshot({
    dir,
    files: [path],
    base: 'commit',
    attemptDir,
    expectedHash: commit.baseHash,
  })
  assert.deepEqual(committed.files, [{ path, content: text }])
  // A local save invalidates approval, even though the committed input bytes
  // stay identical. Uncommitted text must not be read or sent in this mode.
  await writeFile(file, '-----BEGIN PRIVATE KEY-----\n')
  const refreshed = await preview({ ...input, base: 'commit' })
  assert.equal(refreshed.head, commit.head)
  assert.deepEqual(refreshed.files, commit.files)
  assert.notEqual(refreshed.baseHash, commit.baseHash)
  await assert.rejects(
    snapshot({ ...input, base: 'commit', attemptDir, expectedHash: commit.baseHash }),
    /BASE_CHANGED/,
  )
  await writeFile(file, 'const local = 2\n')
  const selected = await preview({ ...input, base: 'selected' })
  const current = await preview(input)
  assert.deepEqual(current.gitChanges, [{ path, headToIndex: 'modified', indexToDisk: 'different_bytes' }])
  assert.deepEqual(selected.files, current.files)
  assert.notEqual(current.baseHash, selected.baseHash)
  const next = join(root, 'next')
  await mkdir(next)
  const copy = await snapshot({ ...input, attemptDir: next, expectedHash: current.baseHash })
  assert.deepEqual(copy.files, [{ path, content: 'const local = 2\n' }])
  const { patch } = await propose(copy, [{ path, content: 'const local = 3\n' }])
  assert.match(patch, /-const local = 2/)
  assert.doesNotMatch(patch, /staged|Math.floor/)
  assert.deepEqual(await readFile(join(repo, '.git', 'index')), index)
  assert.equal(await readFile(file, 'utf8'), 'const local = 2\n')
})

test('changed input, overlapping workspace, secrets and aliases are refused', async (t) => {
  const { dir, path, file, input, attemptDir } = await fixture(t)
  const { baseHash: expectedHash } = await preview(input)
  await assert.rejects(snapshot({ ...input, attemptDir: dir, expectedHash }), /OVERLAPPING_WORKSPACE/)
  await writeFile(file, 'different')
  await assert.rejects(snapshot({ ...input, attemptDir, expectedHash }), /BASE_CHANGED/)
  assert.deepEqual(await readdir(attemptDir), [])
  await assert.rejects(preview({ ...input, base: 'commit' }), /COMMIT_REQUIRED/)
  for (const blocked of ['../other', 'C:/code', 'a/b:stream', 'src/../file', 'CON', 'f.', '\\\\server\\x']) {
    await assert.rejects(preview({ ...input, files: [blocked] }), /UNSAFE_PATH/)
  }
  await assert.rejects(preview({ ...input, files: [path, path.toUpperCase()] }), /DUPLICATE_PATH/)
  await assert.rejects(preview({ ...input, files: ['.env.local'] }), /SECRET_DETECTED/)
  await writeFile(file, '-----BEGIN PRIVATE KEY-----')
  await assert.rejects(preview(input), /SECRET_DETECTED/)
  await writeFile(file, Buffer.from([0xff, 0x0]))
  await assert.rejects(preview(input), /INVALID_TEXT/)
  await writeFile(file, 'x'.repeat(128 * 1024 + 1))
  await assert.rejects(preview(input), /FILE_TOO_LARGE/)
})

test('junction roots are refused', async (t) => {
  const { dir, root, input } = await fixture(t)
  try {
    await symlink(dir, join(root, 'alias'), 'junction')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Sandbox cannot create junctions')
    throw err
  }
  await assert.rejects(preview({ ...input, dir: join(root, 'alias') }), /UNSAFE_PATH/)
})

test('hardlinked source files are refused', async (t) => {
  const { file, root, input } = await fixture(t)
  try {
    await link(file, join(root, 'outside'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Sandbox cannot create hard links')
    throw err
  }
  await assert.rejects(preview(input), /UNSAFE_PATH/)
})

test('out-of-scope edits and unexpected candidate files cannot enter a proposal', async (t) => {
  const { path, file, input, attemptDir, text } = await fixture(t)
  const { baseHash: expectedHash } = await preview(input)
  const copy = await snapshot({ ...input, attemptDir, expectedHash })
  await assert.rejects(propose(copy, [{ path: '../escape', content: 'x' }]), /OUT_OF_SCOPE/)
  await assert.rejects(propose(copy, [{ path, content: text }]), /NO_CHANGES/)
  await writeFile(join(copy.candidateDir, 'unselected.txt'), 'x')
  await assert.rejects(propose(copy, [{ path, content: 'x' }]), /COPY_CHANGED/)
  assert.equal(await readFile(file, 'utf8'), text)
  assert.equal(await readFile(join(copy.candidateDir, path), 'utf8'), text)
})

test('a detached repository includes only the approved blobs, with no source remote or refs', async (t) => {
  const { repo, input, attemptDir, path, file, text } = await fixture(t)
  await writeFile(join(repo, 'unselected.txt'), 'not part of this request')
  git(repo, ['init', '-q', '--template='])
  git(repo, ['add', '.'])
  git(repo, ['commit', '-qm', 'first'])
  const original = git(repo, ['rev-parse', 'HEAD']).toString().trim()
  const copy = await snapshot({ ...input, attemptDir, expectedHash: (await preview(input)).baseHash })
  const cwd = copy.candidateDir
  assert.equal(git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).toString().trim(), 'HEAD')
  assert.notEqual(copy.detachedHead, original)
  assert.equal(git(cwd, ['remote']).length, 0)
  assert.equal(git(cwd, ['ls-tree', '-rz', '--name-only', 'HEAD']).toString(), path + '\0')
  assert.equal(git(cwd, ['show', 'HEAD:' + path]).toString(), text)
  const result = await propose(copy, [{ path, content: 'const round = Math.round\r\n' }])
  git(cwd, ['add', '.'])
  git(cwd, ['commit', '-qm', 'candidate'])
  assert.equal(await collectPatch(copy, result.candidate), result.patch)
  assert.equal(git(repo, ['rev-parse', 'HEAD']).toString().trim(), original)
  assert.equal(await readFile(file, 'utf8'), text)
})

test('explicit moves, removals and creations are grouped in a patch and never touch the original', async (t) => {
  const { input, dir, path, text, file, attemptDir } = await fixture(t)
  const remove = 'obsolete.mjs'
  await writeFile(join(dir, remove), 'export default 2\n')
  const operations = { create: ['src/new.mjs'], remove: [remove], moves: [{ from: path, to: 'renamed.ts' }] }
  const scope = { ...input, files: [path, remove], ...operations }
  const info = await preview(scope)
  const copy = await snapshot({ ...scope, attemptDir, expectedHash: info.baseHash })
  await assert.rejects(propose(copy, []), /MISSING_CREATION/)
  await assert.rejects(propose(copy, [{ path: remove, content: 'new' }]), /OUT_OF_SCOPE/)
  const result = await propose(copy, [{ path: 'src/new.mjs', content: 'export const x=1\n' }])
  assert.deepEqual(result.candidate, [
    { path: 'renamed.ts', content: text },
    { path: 'src/new.mjs', content: 'export const x=1\n' },
  ])
  assert.equal(result.changed.length, 4)
  assert.match(result.patch, /deleted file mode/)
  assert.match(result.patch, /new file mode/)
  git(copy.baseDir, ['apply', '--check', '--whitespace=nowarn', '-'], result.patch)
  assert.equal(await readFile(file, 'utf8'), text)
  assert.equal(await readFile(join(dir, remove), 'utf8'), 'export default 2\n')
  await assert.rejects(readFile(join(dir, 'renamed.ts')), /ENOENT/)
  await assert.rejects(readFile(join(dir, 'src/new.mjs')), /ENOENT/)
})

test('new targets require an existing approved parent, no alias, and no existing destination', async (t) => {
  const { input, dir, path, attemptDir } = await fixture(t)
  await writeFile(join(dir, 'existing'), 'untouched')
  await assert.rejects(preview({ ...input, create: ['existing'] }), /DESTINATION_EXISTS/)
  await assert.rejects(preview({ ...input, create: ['missing/new'] }), /DESTINATION_PARENT_MISSING/)
  await assert.rejects(preview({ ...input, create: [path.toUpperCase()] }), /DUPLICATE_PATH/)
  await assert.rejects(preview({ ...input, moves: [{ from: 'unknown', to: 'new' }] }), /OUT_OF_SCOPE/)
  await assert.rejects(preview({ ...input, create: ['.env'] }), /SECRET_DETECTED/)
  const createOnly = { ...input, files: [], create: ['new'] }
  const info = await preview(createOnly)
  const copy = await snapshot({ ...createOnly, attemptDir, expectedHash: info.baseHash })
  const result = await propose(copy, [{ path: 'new', content: 'new content' }])
  assert.deepEqual(result.changed, ['new'])
})

test('V60 · creation and deletion reject Unicode aliases and a staged deletion under another spelling', async (t) => {
  const { input, dir, repo } = await fixture(t)
  const name = 'Café.txt',
    alias = 'Cafe\u0301.txt'
  await writeFile(join(dir, name), 'do not touch')
  await assert.rejects(preview({ ...input, create: [alias] }), /DUPLICATE_PATH/)
  await assert.rejects(preview({ ...input, files: ['CAFÉ.txt'], remove: ['CAFÉ.txt'] }), /DUPLICATE_PATH/)
  git(repo, ['init', '-q', '--template='])
  git(repo, ['add', '.'])
  git(repo, ['commit', '-qm', 'base'])
  await unlink(join(dir, name))
  git(dir, ['add', '-u', '--', name])
  const index = await readFile(join(repo, '.git', 'index'))
  await assert.rejects(preview({ ...input, create: [alias] }), /DESTINATION_TRACKED/)
  assert.deepEqual(await readFile(join(repo, '.git', 'index')), index)
  assert.equal((await readdir(dir)).includes(alias), false)
})

test('repository identity tracks the branch and selected index entries, not unrelated staging or disk edits', async (t) => {
  const { repo, dir, path, file } = await fixture(t)
  git(repo, ['init', '-q', '--template='])
  git(repo, ['add', '.'])
  git(repo, ['commit', '-qm', 'first'])
  const read = () => repositoryIdentity(dir, [path, 'future.txt'])
  const initial = await read()
  await writeFile(file, 'user change')
  await writeFile(join(repo, 'unrelated'), 'another')
  git(repo, ['add', 'unrelated'])
  assert.equal(await read(), initial)
  git(repo, ['add', '.'])
  const staged = await read()
  assert.notEqual(staged, initial)
  git(repo, ['switch', '-q', '-c', 'different'])
  assert.notEqual(await read(), staged)
})

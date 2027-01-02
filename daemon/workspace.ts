// Only the approved texts enter the detached Git repository. No source
// history, remote, object sharing or clean/smudge filters are needed.
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, relative, resolve, sep, delimiter } from 'node:path'
import { preparePrivateBase, type CheckoutOwner } from './private-worktree.ts'
import { cachedDetached } from './snapshot-cache.ts'
import { takeWarm } from './warm-pool.ts'
import { assertProjectEdits, pinAttempt, projectFor, samePaths, type ProjectPolicy } from './project-policy.ts'
import { basename } from 'node:path'
import { isolation } from './edition.ts'
import { checkExecution, execution, m6, m7, isolateProject } from './rust-host.ts'
import { runManagedBytes } from './runner.ts'

export type Operations = { create?: string[]; remove?: string[]; moves?: { from: string; to: string }[] }
export type Selection = Operations & { dir: string; files: string[]; base: 'commit' | 'current' | 'selected' }
export type TextFile = { path: string; content: string }
export type Snapshot = Operations & {
  baseDir: string
  candidateDir: string
  files: TextFile[]
  baseHash: string
  detachedHead?: string
  cache?: 'hit' | 'miss' | 'bypass' | 'prepared'
  cacheBytes?: number
  privateWorktree?: { preparationMs: number; mirrorBytes: number; checkoutBytes: number; borrowedBytes?: number }
  preparationMs: number
}

const maxFile = 128 * 1024
const maxTotal = 256 * 1024
export { diskFile as readSelectedFile }
const windows = process.platform === 'win32'
const git = windows
  ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'cmd', 'git.exe')
  : '/usr/bin/git'
const nullFile = windows ? 'NUL' : '/dev/null'
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const key = (name: string) => name.normalize('NFC').toLowerCase()
const metadata = ({ path, content }: TextFile) => ({
  path,
  bytes: Buffer.byteLength(content),
  hash: sha(content),
})

function requireThat(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}

// Reject path aliases, alternate data streams, device names and terminal controls.
const unsafeName =
  /[<>:"|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)|~\d+(?:\.|$)/i
const privateName =
  /^(?:\.git|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker|\.codex|\.claude|\.gemini|\.canvas|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.env(?:\..*)?|id_(?:rsa|dsa|ed25519|ecdsa).*|(?:auth|credentials?|secrets?|service[-_]?account)(?:\..*)?|.*\.(?:pem|pfx|p12|key|jks|kdbx|keystore))$/i
const privateContent =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35})|\bBearer\s+[\w._~-]{12,}|(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret)["']?\s*[:=]\s*["'][^"'\r\n]{5,}["']/i

function approvedPath(value: string) {
  requireThat(typeof value === 'string' && value.length <= 512 && value.isWellFormed(), 'UNSAFE_PATH')
  const parts = value.replaceAll('\\', '/').split('/')
  for (const part of parts) {
    requireThat(part.length > 0 && !unsafeName.test(part), 'UNSAFE_PATH')
    requireThat(
      !privateName.test(part) && !/^(local\.token|canvas\.sqlite.*|\.ac-owner)$/i.test(part),
      'SECRET_DETECTED',
    )
  }
  return parts.join('/')
}

function textFile(path: string, data: string | Buffer): TextFile {
  requireThat(Buffer.byteLength(data) <= maxFile, 'FILE_TOO_LARGE')
  const content = data.toString('utf8')
  if (typeof data === 'string') requireThat(data.isWellFormed(), 'INVALID_TEXT')
  else requireThat(Buffer.from(content).equals(data), 'INVALID_TEXT')
  requireThat(!/[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(content), 'INVALID_TEXT')
  requireThat(!privateContent.test(content), 'SECRET_DETECTED')
  return { path, content }
}

async function stat(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error('PATH_UNAVAILABLE')
  }
}

async function directory(path: string) {
  requireThat(path && (!windows || !/^[\\/]{2}|^[a-z]:[^\\/]/i.test(path)), 'UNSAFE_PATH')
  const absolute = resolve(path)
  const drive = parse(absolute).root
  requireThat(absolute !== drive, 'UNSAFE_PATH')
  let cursor = drive
  for (const part of absolute.slice(drive.length).split(sep)) {
    requireThat(!unsafeName.test(part), 'UNSAFE_PATH')
    cursor = join(cursor, part)
    requireThat((await stat(cursor))?.isDirectory(), 'UNSAFE_PATH')
  }
  const actual = await realpath(absolute)
  requireThat(relative(absolute, actual) === '', 'UNSAFE_PATH')
  return actual
}

function stamp(st: BigIntStats) {
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, st.mode].join(':')
}

async function diskStat(root: string, path: string) {
  let cursor = root
  for (const part of path.split('/').slice(0, -1)) {
    cursor = join(cursor, part)
    const info = await stat(cursor)
    if (!info) return null
    requireThat(info.isDirectory() && !(await stat(join(cursor, '.git'))), 'UNSAFE_PATH')
  }
  const absolute = join(root, path)
  const info = await stat(absolute)
  if (!info) return null
  requireThat(
    info.isFile() && info.nlink === 1n && relative(absolute, await realpath(absolute)) === '',
    'UNSAFE_PATH',
  )
  return info
}

async function diskFile(root: string, path: string) {
  const before = await diskStat(root, path)
  requireThat(before, 'UNSAFE_PATH')
  requireThat(before.size <= maxFile, 'FILE_TOO_LARGE')
  const absolute = join(root, path)
  const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const id = stamp(before)
    requireThat(stamp(await handle.stat({ bigint: true })) === id, 'BASE_CHANGED')
    const buffer = Buffer.alloc(Number(before.size) + 1)
    const { bytesRead } = await handle.read(buffer)
    const after = await stat(absolute)
    requireThat(after && stamp(after) === id && bytesRead === Number(before.size), 'BASE_CHANGED')
    return { file: textFile(path, buffer.subarray(0, bytesRead)), id }
  } finally {
    await handle.close()
  }
}

function plumbing(cwd: string, args: string[], allowed = [0], limit = 1024 * 1024, objects?:string) {
  // No inherited Git state, automatic fetch, pager or shell. Only fixed
  // read-only commands touch source repositories. Writes use private slots.
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: nullFile,
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CEILING_DIRECTORIES: dirname(cwd),
    ...(objects ? { GIT_ALTERNATE_OBJECT_DIRECTORIES:objects } : {}),
  }
  const flags = [
    '--no-pager',
    '--literal-pathspecs',
    '-c',
    'core.hooksPath=' + nullFile,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.autocrlf=false',
    '-c',
    'core.longpaths=true',
    '-c',
    'core.quotePath=false',
    '-c',
    'maintenance.auto=false',
    '-c',
    'gc.auto=0',
  ]
  if (m6) {
    return runManagedBytes(git, [...flags, '-C', cwd, ...args], {
      cwd: dirname(git), env, timeoutMs: 10000, maxBytes: 2 * limit,
    }).then(({ code, stdout, stderr }) => {
      requireThat(stdout.length <= limit && stderr.length <= limit, 'FILE_TOO_LARGE')
      if (code !== 0 && !allowed.includes(code))
        throw new Error(args[0] === 'merge-file' && code <= 127 ? 'MERGE_CONFLICT' : 'GIT_READ_FAILED')
      return stdout
    }, err => {
      if (err?.code === 'OUTPUT_LIMIT') throw new Error('FILE_TOO_LARGE')
      if (err?.code === 'JOB_FAILED') throw new Error('GIT_READ_FAILED')
      throw err
    })
  }
  return new Promise<Buffer>((resolve, reject) => {
    execFile(
      git,
      [...flags, '-C', cwd, ...args],
      { cwd: dirname(git), env, windowsHide: true, encoding: 'buffer', timeout: 10000, maxBuffer: limit },
      (err, output) => {
        if (err && (typeof err.code !== 'number' || !allowed.includes(err.code))) {
          if (args[0] === 'merge-file' && typeof err.code === 'number' && err.code > 0 && err.code <= 127)
            return reject(new Error('MERGE_CONFLICT'))
          reject(
            new Error(
              err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'FILE_TOO_LARGE' : 'GIT_READ_FAILED',
            ),
          )
        } else resolve(output)
      },
    )
  })
}

async function repoInfo(root: string, selected?: string[]) {
  for (let cwd = root; ; cwd = dirname(cwd)) {
    const gitDir = join(cwd, '.git')
    const marker = await stat(gitDir)
    if (marker) {
      requireThat(marker.isDirectory() && !(await stat(join(gitDir, 'commondir'))), 'UNSUPPORTED_WORKTREE')
      for (const name of ['HEAD', 'config', 'index', 'objects', 'objects/info', 'refs']) {
        const part = await stat(join(gitDir, name))
        if (part) requireThat(part.isDirectory() || (part.isFile() && part.nlink === 1n), 'UNSAFE_PATH')
      }
      requireThat(!(await stat(join(gitDir, 'objects/info/alternates'))), 'UNSUPPORTED_ALTERNATES')
      const index = await stat(join(gitDir, 'index'))
      requireThat(!index || index.isFile(), 'UNSAFE_PATH')
      const prefix = relative(cwd, root).split(sep).join('/')
      const names = selected?.map((path) => (prefix ? prefix + '/' + path : path))
      const [resolved, branchName, stage, refs] = await Promise.all([
        plumbing(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], [0, 1]),
        plumbing(cwd, ['symbolic-ref', '--quiet', 'HEAD'], [0, 1]),
        index
          ? plumbing(
              cwd,
              names?.length
                ? ['ls-files', '--stage', '-v', '-z', '--', ...names]
                : ['ls-files', '--unmerged', '-z'],
            )
          : Buffer.alloc(0),
        selected
          ? undefined
          : plumbing(cwd, ['for-each-ref', '--format=%(refname) %(objectname)'], [0], 8 * 1024 * 1024),
      ])
      const head = resolved.toString().trim() || null
      requireThat(!head || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head), 'GIT_READ_FAILED')
      if (!head && index && names?.length) await checkUnbornAliases(cwd, names)
      requireThat(
        selected
          ? !stage
              .toString()
              .split('\0')
              .some((s) => s && !/^. \d+ [a-f0-9]+ 0\t/.test(s))
          : stage.length === 0,
        'UNMERGED_INDEX',
      )
      return {
        cwd,
        head,
        branch: branchName.toString().trim() || null,
        gitId: [String(marker.dev), String(marker.ino)],
        refs: refs && sha(refs),
        indexId: selected ? sha(stage) : index && stamp(index),
      }
    }
    if (cwd === dirname(cwd)) return null
  }
}

// Exclude ordinary saves and index refreshes. Selected index entries are
// checked separately by repositoryIdentity. Never send ref names to clients.
export async function originStamp(root:string){
  const info=await repoInfo(await directory(root))
  if(!info)return {scope:sha(resolve(root).toLowerCase()),git:false,head:null,branch:null,refs:null,stash:null,identity:null}
  const stash=await plumbing(info.cwd,['rev-parse','--verify','--quiet','refs/stash'],[0,1])
  return {scope:sha(resolve(info.cwd).toLowerCase()),git:true,head:info.head,branch:info.branch&&sha(info.branch),
    refs:info.refs??null,stash:stash.length?sha(stash):null,identity:sha(JSON.stringify(info.gitId))}
}

// An uncommitted index may still own a staged file whose working copy
// was deleted. Literal pathspecs alone miss alternate case/Unicode forms.
async function checkUnbornAliases(cwd: string, names: string[], head?: string | null) {
  const normalize = (name: string) => name.normalize('NFC').toUpperCase()
  const allowed = new Map(names.map((name) => [normalize(name), name]))
  const sources = [['ls-files', '--cached', '-z']]
  if (head) sources.push(['ls-tree', '-r', '-z', '--name-only', head])
  for (const args of sources) {
    const tracked = await plumbing(cwd, args, [0], 8 * 1024 * 1024)
    for (const path of tracked.toString('utf8').split('\0')) {
      const exact = allowed.get(normalize(path))
      requireThat(exact === undefined || exact === path, 'DESTINATION_TRACKED')
    }
  }
}

async function gitEntries(cwd: string, head: string | null, root: string, paths: string[]) {
  const prefix = relative(cwd, root).split(sep).join('/')
  const names = paths.map((path) => (prefix ? prefix + '/' + path : path))
  const [tree, index] = await Promise.all([
    head && names.length
      ? plumbing(cwd, ['ls-tree', '--full-tree', '-z', head, '--', ...names])
      : Buffer.alloc(0),
    names.length ? plumbing(cwd, ['ls-files', '--stage', '-z', '--', ...names]) : Buffer.alloc(0),
  ])
  const staged = new Map<string, string>()
  for (const entry of index.toString().split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) ([0-9a-f]{40,64}) 0\t(.+)$/.exec(entry)
    requireThat(match, 'UNSAFE_PATH')
    staged.set(match[2]!, match[1]!)
  }
  const objects = new Map<string, string>()
  for (const entry of tree.toString().split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) blob ([0-9a-f]{40,64})\t(.+)$/.exec(entry)
    requireThat(match, 'UNSAFE_PATH')
    objects.set(match[2]!, match[1]!)
  }
  return paths.map((path, i) => ({ path, head: objects.get(names[i]), index: staged.get(names[i]) }))
}
type GitEntry = Awaited<ReturnType<typeof gitEntries>>[number]

function compareEntry(entry: GitEntry, file: TextFile, absent: boolean, readDisk: boolean) {
  const { head, index, path } = entry
  const headToIndex = head === index ? 'unchanged' : !head ? 'added' : !index ? 'deleted' : 'modified'
  let indexToDisk: string
  if (absent) indexToDisk = index ? 'deleted' : 'absent'
  else if (!index) indexToDisk = 'untracked'
  else if (!readDisk) indexToDisk = 'not_read'
  else {
    // Compare bytes as stored. No clean/smudge driver or project command is executed.
    const blob = createHash(index.length === 64 ? 'sha256' : 'sha1')
      .update('blob ' + Buffer.byteLength(file.content) + '\0')
      .update(file.content)
      .digest('hex')
    indexToDisk = blob === index ? 'same_bytes' : 'different_bytes'
  }
  return { path, headToIndex, indexToDisk }
}

async function commitFiles(cwd: string, entries: GitEntry[]) {
  const files: TextFile[] = []
  for (const { path, head: oid } of entries) {
    requireThat(oid, 'MISSING_FROM_COMMIT')
    files.push(textFile(path, await plumbing(cwd, ['cat-file', 'blob', oid], [0], maxFile)))
  }
  return files
}

// PC inspector only. Never run a project's git diff driver or return an unrelated path.
export async function selectedGitDiff(input: Selection & { tests?: string[] }, mode: string, home: string) {
  requireThat(['staged', 'unstaged', 'all'].includes(mode), 'INVALID_INPUT')
  const root = await directory(input.dir)
  requireThat(!root.split(sep).some((p) => privateName.test(p)), 'SECRET_DETECTED')
  const paths = [
    ...new Set(
      [
        ...input.files,
        ...(input.tests ?? []),
        ...(input.create ?? []),
        ...(input.moves ?? []).map((m) => m.to),
      ].map(approvedPath),
    ),
  ].sort()
  requireThat(paths.length > 0 && paths.length <= 32, 'INVALID_SELECTION')
  const repo = await repoInfo(root, paths)
  requireThat(repo, 'GIT_REQUIRED')
  const rows = await gitEntries(repo.cwd, repo.head, root, paths)
  const stamp = async () => JSON.stringify(await repoInfo(root, paths))
  async function read(side: 'head' | 'index' | 'disk') {
    const out: TextFile[] = []
    let size = 0
    for (const row of rows) {
      const path = row.path
      if (side === 'disk') {
        if (!(await diskStat(root, path))) continue
        out.push((await diskFile(root, path)).file)
      } else {
        const oid = row[side]
        if (!oid) continue
        out.push(textFile(path, await plumbing(repo!.cwd, ['cat-file', 'blob', oid], [0], maxFile)))
      }
      size += Buffer.byteLength(out.at(-1)!.content)
      requireThat(size <= maxTotal, 'FILE_TOO_LARGE')
    }
    return out
  }
  const before = await read(mode === 'unstaged' ? 'index' : 'head')
  const after = await read(mode === 'staged' ? 'index' : 'disk')
  requireThat((await stamp()) === JSON.stringify(repo), 'BASE_CHANGED')
  const parent = await directory(home)
  requireThat(!inside(root, parent) && !inside(parent, root), 'OVERLAPPING_WORKSPACE')
  const tmp = join(parent, 'inspect-' + randomUUID())
  let patch = ''
  if (changedPaths(before, after).length) {
    try {
      patch = await diffTrees(before, after, tmp)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }
  if (mode !== 'staged')
    requireThat(JSON.stringify(after) === JSON.stringify(await read('disk')), 'BASE_CHANGED')
  requireThat((await stamp()) === JSON.stringify(repo), 'BASE_CHANGED')
  return { mode, patch, patchHash: sha(patch), head: repo.head }
}

function normalizeOperations(paths: string[], ops: Operations) {
  const create = (ops.create ?? []).map(approvedPath)
  const remove = (ops.remove ?? []).map(approvedPath)
  const moves = (ops.moves ?? []).map(({ from, to }) => ({ from: approvedPath(from), to: approvedPath(to) }))
  const sources = [...remove, ...moves.map((m) => m.from)]
  const targets = [...create, ...moves.map((m) => m.to)]
  const all = [...paths, ...targets]
  requireThat(all.length >= 1 && all.length <= 32, 'INVALID_SELECTION')
  requireThat(
    new Set(all.map(key)).size === all.length && new Set(sources.map(key)).size === sources.length,
    'DUPLICATE_PATH',
  )
  requireThat(
    sources.every((p) => paths.includes(p)),
    'OUT_OF_SCOPE',
  )
  return { create, remove, moves, targets }
}

// A canonical name collision is a conflict even in a case-sensitive NTFS
// directory. Recheck exact spelling after a pause or a crash so an alias
// can never be substituted for either endpoint of a move.
export async function checkMoveNames(root: string, paths: string[]) {
  if (!paths.length) return
  const names = new Map<string, Map<string, string>>()
  const canonical = (s: string) => s.normalize('NFC').toUpperCase()
  requireThat(new Set(paths.map(canonical)).size === paths.length, 'DUPLICATE_PATH')
  for (const path of paths) {
    let parent = root
    const parts = approvedPath(path).split('/')
    for (const [i, part] of parts.entries()) {
      let table = names.get(parent)
      if (!table) {
        table = new Map()
        // Only directory entries are inspected. No sibling file is opened.
        for (const name of await readdir(await directory(parent))) {
          const k = canonical(name)
          table.set(k, table.has(k) ? '' : name)
        }
        names.set(parent, table)
      }
      const actual = table.get(canonical(part))
      requireThat(actual === undefined || actual === part, 'DUPLICATE_PATH')
      if (i + 1 !== parts.length) {
        requireThat(actual === part, 'DESTINATION_PARENT_MISSING')
        parent = join(parent, part)
      }
    }
  }
}

export async function repositoryIdentity(dir: string, paths: string[]) {
  const root = await directory(dir)
  const selected = paths.map(approvedPath).sort()
  if(m7){
    isolateProject(root)
    const git=JSON.stringify(await repoInfo(root,selected))
    return execution<string>('repository',{root,selected,git},0)
  }
  const parents = new Set([root, ...selected.map((path) => dirname(join(root, path)))])
  const ids = await Promise.all(
    Array.from(parents, async (parent) => {
      const st = await stat(await directory(parent))
      requireThat(st && st.isDirectory(), 'UNSAFE_PATH')
      return [parent, String(st.dev), String(st.ino)]
    }),
  )
  return sha(JSON.stringify([ids, selected, await repoInfo(root, selected)]))
}

// Only the registration preview supplies a prospective policy. Run requests
// cannot choose an older revision or manufacture an exception to the PC scope.
async function collect(input: Selection, prospective?: ProjectPolicy) {
  const { dir, files: selection, base } = input
  requireThat(['current', 'selected', 'commit'].includes(base), 'INVALID_BASE')
  requireThat(Array.isArray(selection) && selection.length <= 32, 'INVALID_SELECTION')
  const paths = selection.map(approvedPath).sort()
  const { create, remove, moves, targets } = normalizeOperations(paths, input)
  const root = await directory(dir)
  requireThat(!root.split(sep).some((part) => privateName.test(part)), 'SECRET_DETECTED')
  await checkMoveNames(root, [...create, ...remove, ...moves.flatMap((m) => [m.from, m.to])])
  const rootId = await stat(root)
  requireThat(rootId && rootId.isDirectory(), 'UNSAFE_PATH')
  const registration=prospective??projectFor(root)
  const project=registration?.enabled?registration:undefined
  if(project) {
    requireThat(!relative(root,project.root)&&project.identity===[rootId.dev,rootId.ino].join(':'),
      'PROJECT_REVISION_CHANGED')
    const allowed=[...project.files,...project.tests]
    requireThat(base===project.base&&(project.allowSubset?
      paths.every(p=>allowed.includes(p))&&project.tests.every(t=>paths.includes(t)):samePaths(paths,allowed))&&
      targets.every(p=>project.operations.includes(p)), 'PROJECT_POLICY_MISMATCH')
  }
  const repo = await repoInfo(root)
  const head = repo?.head ?? null
  const diskIds: string[] = []
  const entries = repo ? await gitEntries(repo.cwd, head, root, paths) : []
  for (const path of targets) {
    requireThat(!(await diskStat(root, path)), 'DESTINATION_EXISTS')
    const parent = await stat(dirname(join(root, path)))
    requireThat(parent && parent.isDirectory(), 'DESTINATION_PARENT_MISSING')
    diskIds.push('new:' + parent.dev + ':' + parent.ino)
  }
  // A missing working file may represent a user's staged or unstaged
  // deletion. Never reinterpret such a path as available for a new file.
  if (targets.length && repo) {
    const prefix = relative(repo.cwd, root).split(sep).join('/')
    const names = targets.map((path) => (prefix ? prefix + '/' + path : path))
    await checkUnbornAliases(repo.cwd, names, head)
    const tracked = await plumbing(repo.cwd, ['ls-files', '--stage', '-z', '--', ...names])
    requireThat(!tracked.length, 'DESTINATION_TRACKED')
    if (head)
      requireThat(
        !(await plumbing(repo.cwd, ['ls-tree', '--full-tree', '-z', head, '--', ...names])).length,
        'DESTINATION_TRACKED',
      )
  }
  const files: TextFile[] = []
  // Older unregistered drafts overlay every selected file. A project can
  // explicitly overlay just the approved subset on the selected HEAD blobs.
  if (base !== 'current') requireThat(head, 'COMMIT_REQUIRED')
  const disk = new Set(base==='commit'?[]:base==='selected'&&project?project.disk.filter(p=>paths.includes(p)):paths)
  const priorChanges:{path:string;to?:string;head:string}[]=[]
  if(project?.absent.length){
    requireThat(repo&&head&&base!=='commit','COMMIT_REQUIRED')
    const missing=project.absent.map(p=>approvedPath(p.path))
    const all=[...paths,...targets,...missing]
    requireThat(all.length<=32&&new Set(all.map(key)).size===all.length,'INVALID_SELECTION')
    const old=await gitEntries(repo.cwd,head,root,missing)
    const destinations=new Set<string>()
    for(const [i,row] of old.entries()){
      const to=project.absent[i].to
      requireThat(row.head&&!(await diskStat(root,row.path)),'PROJECT_REVISION_CHANGED')
      if(to) {
        requireThat(disk.has(to)&&!destinations.has(to)&&entries.some(x=>x.path===to&&!x.head),'INVALID_MOVE')
        destinations.add(to)
      }
      priorChanges.push({path:row.path,to,head:row.head})
    }
  }
  for (const [i,path] of paths.entries()) {
    if (!disk.has(path)) {
      requireThat(repo&&head,'COMMIT_REQUIRED')
      const info = await diskStat(root, path)
      diskIds.push(info ? stamp(info) : 'absent')
      files.push(...await commitFiles(repo.cwd,[entries[i]]))
    } else {
      const { file, id } = await diskFile(root, path)
      diskIds.push(id)
      files.push(file)
    }
  }
  const manifest = files.map(metadata)
  if(project) {
    requireThat(project.configs.every(c=>manifest.some(f=>f.path===c.path&&f.hash===c.hash)),
      'PROJECT_REVISION_CHANGED')
    if(project.refs.length)await sharedProjectFiles(project)
  }
  requireThat(manifest.reduce((sum, file) => sum + file.bytes, 0) <= maxTotal, 'SELECTION_TOO_LARGE')
  const baseHash = sha(
    JSON.stringify([
      root,
      String(rootId.dev),
      String(rootId.ino),
      repo,
      base,
      manifest,
      diskIds,
      create,
      remove,
      moves,
      ...(registration?[registration,priorChanges]:[]),
    ]),
  )
  const gitChanges = entries.map((entry, i) =>
    compareEntry(entry, files[i], diskIds[i + targets.length] === 'absent', disk.has(entry.path)),
  )
  return {
    preview: {
      root,
      head,
      branch: repo?.branch ?? null,
      base,
      baseHash,
      files: manifest,
      create,
      remove,
      moves,
      gitChanges,
      ...(project?{projectPolicy:{revision:project.revision,base,fromDisk:[...disk],
        fromCommit:paths.filter(p=>!disk.has(p)),priorChanges,shared:project.refs.map(f=>f.path),
        stageRefs:project.stageRefs,command:project.command,worktree:project.worktree,
        readPaths:[...project.files,...project.tests],writePaths:project.writePaths,sendPaths:project.sendPaths,
        packages:project.packages,runner:project.runner,allowSubset:project.allowSubset,writable:project.writable}}:{}),
    },
    files,
  }
}

export async function preview(input: Selection) {
  return (await collect(input)).preview
}

export async function previewProject(policy:ProjectPolicy) {
  const {preview}=await collect({dir:policy.root,base:policy.base,files:[...policy.files,...policy.tests],
    create:policy.files.length?undefined:policy.operations},policy)
  return preview
}

// Read only pre-approved, tracked plain files from the current enclosing
// repository. These never enter the original write set or model input.
export async function sharedProjectFiles(policy:ProjectPolicy):Promise<TextFile[]> {
  if(!policy.refs.length)return []
  const cwd=policy.sharedRoot
  requireThat(cwd&&inside(cwd,policy.root)&&relative(cwd,policy.root),'UNSAFE_PATH')
  const root=await directory(policy.root)
  const repo=await repoInfo(root,[])
  requireThat(repo&&!relative(repo.cwd,cwd),'PROJECT_REVISION_CHANGED')
  const st=await stat(await directory(cwd))
  requireThat(st&&[st.dev,st.ino].join(':')===policy.sharedIdentity,'PROJECT_REVISION_CHANGED')
  const files:TextFile[]=[]
  const tracked=await gitEntries(cwd,repo.head,cwd,policy.refs.map(ref=>approvedPath(ref.path)))
  for(const [i,ref] of policy.refs.entries()){
    requireThat(tracked[i].index&&!inside(root,join(cwd,ref.path)),'PROJECT_REVISION_CHANGED')
    const {file}=await diskFile(cwd,ref.path)
    requireThat(sha(file.content)===ref.hash,'PROJECT_REVISION_CHANGED')
    files.push({path:approvedPath('daydream-shared/'+ref.path),content:file.content})
  }
  return files
}

export async function inspectProject(dir: string) {
  const root = await directory(dir)
  requireThat(!root.split(sep).some((part) => privateName.test(part)), 'SECRET_DETECTED')
  const repo = await repoInfo(root)
  return {
    root,
    gitRoot: repo?.cwd ?? null,
    head: repo?.head ?? null,
    supportedBases: repo?.head ? ['commit', 'current', 'selected'] : ['current'],
    fileSelection: 'explicit',
    installScripts: false,
    dependencySetup: 'npm-v2-v3-selected-file-offline',
    repositoryHooks: 'disabled',
    privateWorktree: isolation.privateWorktree && !!repo?.head,
  }
}

function inside(root: string, target: string) {
  const path = relative(root, target)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

export { directory as checkedDirectory, inside, approvedPath }

// A full clone would also include unapproved history and tracked secrets.
// Recreate a detached repository exclusively from the approved raw blobs.
export async function initDetached(cwd: string, files: TextFile[], objects?:string) {
  const run = (dir:string,args:string[])=>plumbing(dir,args,[0],1024*1024,objects)
  await plumbing(cwd, ['init', '--quiet', '--template='])
  await plumbing(cwd, ['config', '--local', 'core.hooksPath', nullFile])
  await plumbing(cwd, ['config', '--local', 'protocol.allow', 'never'])
  if (files.length) {
    const ids = (
      await run(cwd, ['hash-object', '-w', '--no-filters', '--', ...files.map((f) => f.path)])
    )
      .toString()
      .trim()
      .split(/\r?\n/)
    requireThat(
      ids.length === files.length && ids.every((id) => /^[a-f0-9]{40,64}$/.test(id)),
      'GIT_INIT_FAILED',
    )
    await run(cwd, [
      'update-index',
      '--add',
      ...files.flatMap((f, i) => ['--cacheinfo', '100644,' + ids[i] + ',' + f.path]),
    ])
  } else await plumbing(cwd, ['read-tree', '--empty'])
  const tree = (await run(cwd, ['write-tree'])).toString().trim()
  const id = (
    await run(cwd, [
      '-c',
      'user.name=DayDream',
      '-c',
      'user.email=daydream@localhost.invalid',
      'commit-tree',
      tree,
      '-m',
      'Selected base',
    ])
  )
    .toString()
    .trim()
  requireThat(/^[a-f0-9]{40,64}$/.test(id), 'GIT_INIT_FAILED')
  await run(cwd, ['update-ref', '--no-deref', 'HEAD', id])
  return id
}

export async function writeCopy(dir: string, files: TextFile[]) {
  if (m6) {
    const parent = await directory(dirname(dir))
    requireThat(isAbsolute(dir) && relative(join(parent, basename(dir)), dir) === '', 'UNSAFE_PATH')
    requireThat(!(await stat(dir)), 'EEXIST')
    const approved = files.map(({path,content}) => textFile(approvedPath(path),content))
    requireThat(new Set(approved.map(f => key(f.path))).size === approved.length, 'DUPLICATE_PATH')
    requireThat(approved.length <= 512 && approved.reduce((n, f) => n + Buffer.byteLength(f.content), 0)
      <= 2 * 1024 * 1024, 'SELECTION_TOO_LARGE')
    const allocation = randomUUID()
    const staging = join(parent, '.dd-copy-' + allocation)
    const count = await execution<number>('copy', { parent, allocation, files: approved })
    requireThat(count === approved.length, 'COPY_CHANGED')
    // Do not publish a partial tree. A crashed worker leaves a unique private
    // staging directory for the attempt's normal recovery, never a live slot.
    await verifyCopy(staging, approved)
    requireThat((await directory(parent)) === parent && !(await stat(dir)), 'UNSAFE_PATH')
    checkExecution()
    await rename(staging, dir)
    await verifyCopy(dir, approved)
    return
  }
  await mkdir(dir, { mode: 0o700 })
  for (const { path, content } of files) {
    const dest = join(dir, approvedPath(path))
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 })
    await writeFile(dest, content, { flag: 'wx', mode: 0o600 })
  }
}

// The candidate is always detached and self-contained. Only the temporary
// host preparer may use the original project's read-only objects environment.
async function borrowedBase(parent:string, root:string, files:TextFile[], head:string, owner?:CheckoutOwner) {
  const repo=await repoInfo(root,files.map(f=>f.path))
  requireThat(repo && repo.head===head && head.length===40,'BORROW_UNAVAILABLE')
  const objects=await directory(join(repo.cwd,'.git','objects'))
  requireThat(!objects.includes(delimiter) && !/[\r\n"]/.test(objects),'BORROW_UNAVAILABLE')
  const before=JSON.stringify(repo)
  const result=await preparePrivateBase(parent,head,files,owner,{objects,init:initDetached})
  requireThat(before===JSON.stringify(await repoInfo(root,files.map(f=>f.path))),'BASE_CHANGED')
  return result
}

export async function snapshot(
  input: Selection & { attemptDir: string; expectedHash: string; cacheRoot?: string; worktreeOwner?: CheckoutOwner },
  privateWorktree = isolation.privateWorktree,
): Promise<Snapshot> {
  const started = Date.now()
  const {
    preview: { root, baseHash, head, create, remove, moves },
    files,
  } = await collect(input)
  requireThat(baseHash === input.expectedHash, 'BASE_CHANGED')
  const profile=projectFor(root)
  const preference = profile?.enabled && profile.worktree !== 'default' ? profile.worktree : 'auto'
  const attributes = files.some(f => /(^|\/)\.gitattributes$/i.test(f.path))
  const canLink = !!privateWorktree && !!head && !attributes && preference !== 'independent'
  const strategy = m6
    ? await execution<'independent'|'private'|'borrow'>('workspace', {
      preference, private: !!privateWorktree, head: !!head, attributes, borrow: !!isolation.borrowObjects,
    })
    : !canLink ? 'independent' : isolation.borrowObjects ? 'borrow' : 'private'
  requireThat((strategy === 'independent' && preference !== 'private') ||
    (canLink && (strategy === 'private' || (strategy === 'borrow' && isolation.borrowObjects))),
    'UNSUPPORTED_WORKTREE')
  const parent = await directory(input.attemptDir)
  requireThat(!inside(root, parent) && !inside(parent, root), 'OVERLAPPING_WORKSPACE')
  // a/ and b/ give git diff --no-index --no-prefix standard patch paths.
  const baseDir = join(parent, 'a')
  const candidateDir = join(parent, 'b')
  const linked = strategy !== 'independent'
  if (!linked) await writeCopy(baseDir, files)
  const cacheRoot = input.cacheRoot
  const init = () => initDetached(candidateDir, files)
  const eligible =
    head &&
    cacheRoot &&
    isAbsolute(cacheRoot) &&
    resolve(cacheRoot) === cacheRoot &&
    [root, parent].every((path) => !inside(path, cacheRoot) && !inside(cacheRoot, path))
  const prepared = eligible && input.worktreeOwner
    ? await takeWarm(input.worktreeOwner.store,cacheRoot,baseHash,candidateDir,directory) : undefined
  if(!prepared)await writeCopy(candidateDir,files)
  const detached = prepared ?? (eligible
    ? await cachedDetached(cacheRoot, baseHash, candidateDir, init, directory)
    : { detachedHead: head ? await init() : undefined, cache: 'bypass' as const, cacheBytes: 0 })
  const { detachedHead } = detached
  const worktree = linked && detachedHead ? strategy === 'borrow' && head
    ? await borrowedBase(parent,root,files,head,input.worktreeOwner)
    : await preparePrivateBase(parent, detachedHead, files,input.worktreeOwner) : undefined
  await verifyCopy(candidateDir, files, !!detachedHead)
  requireThat((await preview(input)).baseHash === baseHash, 'BASE_CHANGED')
  pinAttempt(profile,basename(parent),baseHash)
  return {
    baseDir,
    candidateDir,
    files,
    baseHash,
    ...detached,
    ...(worktree ? { privateWorktree: worktree } : {}),
    preparationMs: Date.now() - started,
    create,
    remove,
    moves,
  }
}

export async function verifyCopy(dir: string, expected: TextFile[], git: boolean | 'linked' = false) {
  requireThat(relative(await directory(dir), dir) === '', 'UNSAFE_PATH')
  const names = new Set<string>()
  for (const { path, content } of expected) {
    let name = approvedPath(path)
    requireThat(name === path, 'UNSAFE_PATH')
    requireThat((await diskFile(dir, path)).file.content === content, 'COPY_CHANGED')
    while (name !== '.') {
      names.add(name)
      name = dirname(name).split(sep).join('/')
    }
  }
  // Do not recurse through unrecognized entries, including junctions.
  const pending = ['']
  while (pending.length) {
    const prefix = pending.pop()!
    for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name
      if (git && name === '.git' && (git === 'linked' ? entry.isFile() : entry.isDirectory())) continue
      requireThat(names.delete(name), 'COPY_CHANGED')
      if (entry.isDirectory()) pending.push(name + '/')
      else requireThat(entry.isFile(), 'COPY_CHANGED')
    }
  }
  requireThat(!names.size, 'COPY_CHANGED')
}

export function candidatePlan(source: Snapshot, edits: TextFile[]) {
  const { baseDir, candidateDir, files, detachedHead } = source
  const parent = dirname(baseDir)
  requireThat(baseDir === join(parent, 'a') && candidateDir === join(parent, 'b'), 'UNSAFE_PATH')
  const { create, remove, moves } = normalizeOperations(
    files.map((f) => f.path),
    source,
  )
  requireThat(Array.isArray(edits) && edits.length <= files.length + create.length, 'INVALID_EDITS')
  const before = new Map(files.map((file) => [file.path, file]))
  const next = new Map(before)
  for (const path of remove) next.delete(path)
  for (const { from, to } of moves) {
    next.set(to, { path: to, content: before.get(from)!.content })
    next.delete(from)
  }
  const seen = new Set<string>()
  for (const edit of edits) {
    requireThat(
      edit && typeof edit.content === 'string' && (next.has(edit.path) || create.includes(edit.path)),
      'OUT_OF_SCOPE',
    )
    requireThat(!seen.has(edit.path), 'DUPLICATE_PATH')
    seen.add(edit.path)
    next.set(edit.path, textFile(edit.path, edit.content))
  }
  requireThat(
    create.every((p) => next.has(p)),
    'MISSING_CREATION',
  )
  const candidate = Array.from(next.values()).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const manifest = candidate.map(metadata)
  requireThat(manifest.reduce((sum, f) => sum + f.bytes, 0) <= maxTotal, 'SELECTION_TOO_LARGE')
  const changed = changedPaths(files, candidate)
  requireThat(changed.length, 'NO_CHANGES')
  assertProjectEdits(baseDir,changed)
  return {before,next,candidate,changed,manifest}
}
export async function propose(source: Snapshot, edits: TextFile[]) {
  const {baseDir,candidateDir,files,detachedHead}=source
  const parent=dirname(baseDir)
  const {before,next,candidate,changed,manifest}=candidatePlan(source,edits)
  await verifyCopy(baseDir, files)
  await verifyCopy(candidateDir, files, !!detachedHead)
  const oldDirs = new Set<string>()
  for (const path of changed) {
    const location = join(candidateDir, path)
    const file = next.get(path)
    if (!file) {
      await unlink(location)
      for (let dir = dirname(location); dir !== candidateDir; dir = dirname(dir)) oldDirs.add(dir)
      continue
    }
    if (!before.has(path)) {
      await mkdir(dirname(location), { mode: 0o700, recursive: true })
      await writeFile(location, file.content, { flag: 'wx', mode: 0o600 })
      continue
    }
    // Replace the entry atomically, never truncate an existing file in place.
    const tmp = join(parent, randomUUID() + '.tmp')
    await writeFile(tmp, file.content, { flag: 'wx', mode: 0o600 })
    await rename(tmp, location)
  }
  for (const dir of [...oldDirs].sort((a, b) => b.length - a.length)) {
    if (!(await readdir(dir)).length) await rmdir(dir)
  }
  const patch = await collectPatch(source, candidate)
  return {
    patch,
    patchHash: sha(patch),
    changed,
    candidate,
    candidateHash: sha(JSON.stringify(manifest)),
  }
}

// Compare the actual file contents with the authorized host result. This
// also captures changes already committed or staged inside the work copy.
export async function collectPatch(source: Snapshot, candidate: TextFile[]) {
  const { baseDir, candidateDir, files, detachedHead } = source
  const parent = dirname(baseDir)
  await verifyCopy(baseDir, files)
  await verifyCopy(candidateDir, candidate, !!detachedHead)
  const patch = detachedHead
    ? await diffTrees(files, candidate, join(parent, 'patch-' + randomUUID()))
    : await diffCopies(parent, files, candidate)
  requireThat(patch.length > 0, 'DIFF_FAILED')
  await verifyCopy(baseDir, files)
  await verifyCopy(candidateDir, candidate, !!detachedHead)
  return patch
}

export function changedPaths(before: TextFile[], after: TextFile[]) {
  const old = new Map(before.map((f) => [f.path, f.content]))
  const next = new Map(after.map((f) => [f.path, f.content]))
  return [
    ...after.filter((f) => !old.has(f.path)).map((f) => f.path),
    ...after.filter((f) => old.has(f.path) && old.get(f.path) !== f.content).map((f) => f.path),
    ...before.filter((f) => !next.has(f.path)).map((f) => f.path),
  ]
}

// Compare raw bytes in fresh trees without including private Git metadata,
// user config, or checkout filters in the generated patch.
export async function diffTrees(before: TextFile[], after: TextFile[], parent: string) {
  await directory(dirname(parent))
  await mkdir(parent, { mode: 0o700 })
  for (const [name, files] of [
    ['a', before],
    ['b', after],
  ] as const) {
    await writeCopy(join(parent, name), files)
    await verifyCopy(join(parent, name), files)
  }
  return diffCopies(parent, before, after)
}

async function diffCopies(parent: string, before: TextFile[], after: TextFile[]) {
  requireThat(!(await stat(join(parent, '.git'))), 'UNSAFE_PATH')
  // Windows may reject long working directories before Git even starts.
  // Absolute forward-slash operands with core.longpaths avoid chdir there.
  const prefix = windows && parent.length > 200 ? parent.replaceAll('\\', '/') + '/' : ''
  const diff = await plumbing(
    prefix ? dirname(git) : parent,
    [
      'diff',
      '--no-index',
      '--no-prefix',
      '--text',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--no-renames',
      '--',
      prefix + 'a',
      prefix + 'b',
    ],
    [1],
    2 * 1024 * 1024,
  )
  const headers = new Set(
    changedPaths(before, after).map((path) => {
      const old = before.some((f) => f.path === path) ? 'a/' : 'b/'
      const next = after.some((f) => f.path === path) ? 'b/' : 'a/'
      return 'diff --git ' + old + path + ' ' + next + path
    }),
  )
  let hunk = false
  const patch = diff
    .toString()
    .split('\n')
    .map((line) => {
      if (line.startsWith('diff --git ')) {
        hunk = false
        const header = prefix ? line.replaceAll(prefix, '') : line
        requireThat(headers.delete(header), 'DIFF_FAILED')
        return header
      }
      if (line.startsWith('@@ ')) hunk = true
      if (prefix && !hunk && (line.startsWith('--- ') || line.startsWith('+++ ')))
        return line.replaceAll(prefix, '')
      return line
    })
    .join('\n')
  requireThat(!headers.size, 'DIFF_FAILED')
  return patch
}

export { plumbing as gitPlumbing, textFile, collect as collectSelection }

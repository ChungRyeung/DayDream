// Local project navigation never grants model or mobile access. An in-app
// edit is written only to a live, manual provider's private handoff copy.
// The regular checks, final approval, backup and Undo remain authoritative.
import { dirname, join, relative, sep } from 'node:path'
import { lstat } from 'node:fs/promises'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { Problem, looksSecret } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import type { Engine } from './engine.ts'
import { projectRoot } from './bot-state.ts'
import { projectFor, projectId } from './project-policy.ts'
import { indexProject } from './project-index.ts'
import { getFlow } from './flow-library.ts'
import {
  gitPlumbing,
  checkedDirectory,
  inspectProject,
  approvedPath,
  preview,
  readSelectedFile,
  textFile,
  writeCopy,
  inside,
} from './workspace.ts'
import { readDisk, replaceHandoff } from './effects.ts'
import { attemptRoot } from './attempt-space.ts'
import { requiresLocalInference } from './provider-policy.ts'
import { protectedWorkRoot } from './attempt-space.ts'
import { registryPath } from './ownership.ts'
import { scanResources } from './resources.ts'

const scope = z.strictObject({ dir: z.string().min(1).max(2048) })
const file = scope.extend({ path: z.string().min(1).max(512) })
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const selection = file.extend({ tests: z.array(z.string().min(1).max(512)).max(8).optional() })
const compare = selection.extend({
  source: digest,
  expected: digest,
  expectedHash: digest.optional(),
  revision: z.int().min(0),
  confirm: digest.optional(),
})
const submit = file.extend({
  runId: z.uuid(),
  version: z.int().min(1),
  expected: digest,
  content: z.string().max(131072),
})
const prefs = scope.extend({
  flow: z.uuid().nullable().optional(),
  run: z.uuid().optional(),
  role: z
    .string()
    .regex(/^[\w-]{0,64}$/)
    .optional(),
})
type Folder = {
  dir: string
  id: string
  at: string
  flow?: string
  version?: number
  run?: string
  role?: string
}
const table = 'pc-workspaces-v1'
const refs = scope.extend({
  target: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,45}$/),
  branch: z.string().min(1).max(240),
  paths: z.array(z.string().min(1).max(512)).min(1).max(32),
  confirm: digest.optional(),
})
function ensure(ok: unknown, code = 'WORKSPACE_CHANGED'): asserts ok {
  if (!ok) throw new Problem(409, code)
}
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const safe = (s: string) => !looksSecret(s) && !/\p{Cc}|\p{Cf}|\ufffd/u.test(s)
export function parseBranches(data: string) {
  return data.split(/\r?\n/).flatMap((line) => {
    const [head, commit, name] = line.split('\t')
    return oid.test(commit) && name && safe(name) ? [{ current: head === '*', commit, name }] : []
  })
}
export function parseWorktrees(data: string) {
  return data.split('\0\0').flatMap((block) => {
    const lines = block.split('\0')
    const value = (label: string) =>
      lines.find((l) => l.startsWith(label + ' '))?.slice(label.length + 1) ?? ''
    const dir = value('worktree'),
      commit = value('HEAD'),
      branch = value('branch').replace(/^refs\/heads\//, '')
    if (!dir || !safe(dir) || !safe(branch) || !oid.test(commit)) return []
    return [
      {
        dir,
        branch,
        commit,
        locked: lines.some((l) => l === 'locked' || l.startsWith('locked ')),
        prunable: lines.some((l) => l.startsWith('prunable')),
      },
    ]
  })
}
async function branches(cwd: string) {
  return parseBranches(
    (
      await gitPlumbing(cwd, [
        'for-each-ref',
        '--count=500',
        '--format=%(HEAD)%09%(objectname)%09%(refname:strip=2)',
        'refs/heads/',
      ])
    ).toString(),
  )
}
// Resolve selections from a fresh local listing. Neither an arbitrary revision
// nor a worktree path supplied by the browser can become a Git argument.
async function gitSources(cwd: string) {
  const [refs, trees] = await Promise.all([
    branches(cwd),
    gitPlumbing(cwd, ['worktree', 'list', '--porcelain', '-z']),
  ])
  return {
    branches: refs.map((b) => ({ ...b, source: hashBody(['branch', b.name, b.commit]) })),
    trees: parseWorktrees(trees.toString())
      .slice(0, 500)
      .map((t) => ({ ...t, source: hashBody(['tree', t.dir, t.branch, t.commit]) })),
  }
}
async function resolveSource(cwd: string, source: string) {
  const listing = await gitSources(cwd)
  const ref = [...listing.branches, ...listing.trees.filter((t) => !t.prunable)].find(
    (r) => r.source === source,
  )
  ensure(ref && !/^0+$/.test(ref.commit), 'GIT_SOURCE_CHANGED')
  return ref.commit
}
async function versionText(cwd: string, folder: string, path: string, commit: string) {
  const name = approvedPath(relative(cwd, join(folder, path)).split(sep).join('/'))
  const entry = await gitPlumbing(cwd, ['ls-tree', '--full-tree', '-l', '-z', commit, '--', name])
  ensure(entry.length, 'BRANCH_FILE_MISSING')
  const match = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t([^\0]+)\0$/.exec(entry.toString())
  ensure(match && oid.test(match[1]) && match[3] === name, 'OUT_OF_SCOPE')
  ensure(Number(match[2]) <= 131072, 'FILE_TOO_LARGE')
  const raw = await gitPlumbing(cwd, ['cat-file', 'blob', match[1]], [0], 131072)
  ensure(raw.length === Number(match[2]), 'GIT_SOURCE_CHANGED')
  const { content } = textFile(path, raw)
  ensure(!looksSecret(content), 'SECRET_DETECTED')
  return content
}
export function registerProjectWorkspace(app: FastifyInstance, engine: Engine) {
  const { home, store } = engine
  const recent = () => store.find<Folder[]>(table, 'folders') ?? []
  async function root(dir: string) {
    ensure(!requiresLocalInference() && !engine.stopped && !store.recoveryOnly, 'STUDIO_PC_ONLY')
    const folder = await projectRoot(home, dir)
    ensure(safe(folder) && !inside(folder, home), 'UNSAFE_PATH')
    return folder
  }
  function record(folder: string, fields: Partial<Folder>) {
    const id = projectId(folder)
    store.tx(() => {
      const list = recent()
      const row = {
        ...list.find((f) => f.id === id),
        ...fields,
        dir: folder,
        id,
        at: new Date().toISOString(),
      }
      store.save(table, 'folders', [row, ...list.filter((f) => f.id !== id)].slice(0, 24))
    })
  }
  app.get('/api/project-workspace/recent', async () => ({ folders: recent() }))
  app.post('/api/project-workspace/forget', async (req) => {
    const { id } = z.strictObject({ id: digest }).parse(req.body)
    store.tx(() =>
      store.save(
        table,
        'folders',
        recent().filter((f) => f.id !== id),
      ),
    )
    return { folders: recent() }
  })
  app.post('/api/project-workspace/remember', async (req) => {
    const b = prefs.parse(req.body),
      folder = await root(b.dir)
    await inspectProject(folder)
    const next: Partial<Folder> = {}
    if (b.run) {
      const run = store.get(b.run)
      ensure(projectId(run.input.dir) === projectId(folder) && !run.collected, 'OUT_OF_SCOPE')
      ensure(!b.role || (!!run.team?.roles && Object.hasOwn(run.team.roles, b.role)), 'OUT_OF_SCOPE')
      next.run = b.run
      next.role = b.role || undefined
    }
    if (b.flow !== undefined) {
      const flow = b.flow ? getFlow(store, b.flow) : undefined
      if (flow) {
        const base = flow.graph.nodes.find((n) => n.kind === 'Workspace')?.config
        ensure(base?.dir && projectId(base.dir) === projectId(folder), 'OUT_OF_SCOPE')
      }
      next.flow = flow?.id
      next.version = flow?.version
    }
    record(folder, next)
    return { folders: recent() }
  })
  app.post('/api/project-workspace/git', async (req) => {
    const folder = await root(scope.parse(req.body).dir)
    const { gitRoot, head, privateWorktree } = await inspectProject(folder)
    if (!gitRoot) return { git: false, branches: [], trees: [] }
    return {
      git: true,
      head,
      privateWorktree,
      ...(await gitSources(gitRoot)),
      canCopy: gitRoot === folder && !projectFor(folder, store)?.enabled,
    }
  })
  // A real linked checkout could execute hooks/filters and shares the source
  // administration directory. Copy only hand-picked blobs to an exclusive
  // sibling directory with a fresh, unborn branch and no remote or history.
  app.post('/api/project-workspace/copy', async (req) => {
    const b = refs.parse(req.body),
      folder = await root(b.dir)
    const { gitRoot } = await inspectProject(folder)
    ensure(gitRoot === folder && !projectFor(folder, store)?.enabled, 'PROJECT_POLICY_MISMATCH')
    const branch = (await branches(folder)).find((x) => x.name === b.branch)
    ensure(branch, 'BRANCH_NOT_FOUND')
    const { index } = await indexProject(home, { dir: folder })
    const paths = new Set(index.rows.map((r) => r.path))
    ensure(
      b.paths.every((p) => paths.has(approvedPath(p))) && new Set(b.paths).size === b.paths.length,
      'OUT_OF_SCOPE',
    )
    const target = join(await checkedDirectory(dirname(folder)), 'DayDream-' + b.target)
    ensure(
      !protectedWorkRoot(target) &&
        ![home, registryPath].some((p) => inside(p, target) || inside(target, p)) &&
        !projectFor(target, store)?.enabled,
      'OVERLAPPING_WORKSPACE',
    )
    const old = await lstat(target).catch((err) => {
      if (err.code !== 'ENOENT') throw err
      return null
    })
    ensure(!old, 'DESTINATION_EXISTS')
    const entries = (await gitPlumbing(folder, ['ls-tree', '-rz', branch.commit, '--', ...b.paths]))
      .toString()
      .split('\0')
      .filter(Boolean)
    ensure(entries.length === b.paths.length, 'BRANCH_FILE_MISSING')
    const files = []
    let bytes = 0
    for (const line of entries) {
      const [info, path] = line.split('\t')
      const [mode, type, blob] = info.split(' ')
      ensure(
        b.paths.includes(path) && type === 'blob' && /^100(644|755)$/.test(mode) && oid.test(blob),
        'OUT_OF_SCOPE',
      )
      const data = await gitPlumbing(folder, ['cat-file', 'blob', blob], [0], 131072)
      bytes += data.length
      ensure(bytes <= 1024 * 1024, 'FILE_TOO_LARGE')
      const item = textFile(path, data)
      ensure(!looksSecret(item.content), 'SECRET_DETECTED')
      files.push(item)
    }
    const fingerprint = hashBody({ folder, target, branch, files })
    const view = { target, branch, paths: b.paths, bytes, fingerprint }
    if (!b.confirm) return { ...view, created: false }
    ensure(b.confirm === fingerprint && !projectFor(folder, store)?.enabled, 'BASE_CHANGED')
    ensure((await checkedDirectory(dirname(folder))) === dirname(target), 'UNSAFE_PATH')
    await writeCopy(target, files)
    await checkedDirectory(target)
    await gitPlumbing(target, ['init', '--quiet', '--template=', '--initial-branch=' + b.target])
    record(target, {})
    return { ...view, created: true }
  })
  app.post('/api/project-workspace/resources', async (req) => {
    const data = await scanResources(await root(scope.parse(req.body).dir), undefined, store)
    return {
      skills: data.skills.map(({ id, name, source }) => ({ id, name, source })),
      hooks: data.hooks.map(({ id, name, source, event }) => ({ id, name, source, event })),
    }
  })
  async function read(dir: string, name: string, selectedTests: string[] = []) {
    const folder = await root(dir),
      path = approvedPath(name)
    const policy = projectFor(folder, store)
    const part = dirname(path).split(sep).join('/')
    const { index } = await indexProject(home, { dir: folder, scope: part === '.' ? '' : part })
    ensure(
      index.rows.some((r) => r.path === path),
      'OUT_OF_SCOPE',
    )
    if (policy?.enabled) ensure(policy.files.includes(path) || policy.tests.includes(path), 'OUT_OF_SCOPE')
    const { file } = await readSelectedFile(folder, path)
    ensure(!looksSecret(file.content), 'SECRET_DETECTED')
    const tests = policy?.enabled ? policy.tests : selectedTests
    const writable =
      !policy?.enabled ||
      !!(
        policy.writable &&
        !policy.localOnly &&
        policy.base === 'current' &&
        policy.files.includes(path) &&
        (!policy.writePaths || policy.writePaths.includes(path)) &&
        (policy.allowSubset || policy.files.length === 1)
      )
    const input = { dir: folder, files: [path], tests, base: 'current' as const }
    const expectedHash = writable
      ? (await preview({ dir: folder, files: [path, ...tests], base: 'current' })).baseHash
      : undefined
    ensure((await readSelectedFile(folder, path)).file.content === file.content, 'BASE_CHANGED')
    return {
      ...file,
      writable,
      input,
      expectedHash,
      hash: sha(file.content),
      revision: policy?.revision ?? 0,
    }
  }
  app.post('/api/project-workspace/read', async (req) => {
    const b = selection.parse(req.body)
    return read(b.dir, b.path, b.tests)
  })
  app.post('/api/project-workspace/compare', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const b = compare.parse(req.body),
      current = await read(b.dir, b.path, b.tests)
    ensure(
      current.hash === b.expected &&
        current.expectedHash === b.expectedHash &&
        current.revision === b.revision,
      'BASE_CHANGED',
    )
    if (b.confirm) ensure(current.writable, 'PROJECT_POLICY_MISMATCH')
    const { dir } = current.input
    const { gitRoot } = await inspectProject(dir)
    ensure(gitRoot && inside(gitRoot, dir), 'GIT_REQUIRED')
    const commit = await resolveSource(gitRoot, b.source)
    const content = await versionText(gitRoot, dir, current.path, commit)
    const fingerprint = hashBody({
      dir,
      path: current.path,
      source: b.source,
      commit,
      content,
      base: current.hash,
      hash: current.expectedHash,
      revision: current.revision,
    })
    if (b.confirm) ensure(fingerprint === b.confirm, 'GIT_SOURCE_CHANGED')
    ensure((await resolveSource(gitRoot, b.source)) === commit, 'GIT_SOURCE_CHANGED')
    ensure((await readSelectedFile(dir, current.path)).file.content === current.content, 'BASE_CHANGED')
    ensure((projectFor(dir, store)?.revision ?? 0) === current.revision, 'PROJECT_POLICY_MISMATCH')
    return { commit, content, fingerprint, writable: current.writable }
  })
  app.post('/api/project-workspace/edit', { bodyLimit: 1024 * 1024 }, async (req) => {
    const b = submit.parse(req.body)
    const selected = await read(b.dir, b.path, store.get(b.runId).input.tests)
    ensure(selected.writable && selected.hash === b.expected, 'BASE_CHANGED')
    const content = textFile(b.path, b.content).content
    ensure(!looksSecret(content) && content !== selected.content, 'UNSAFE_EDIT')
    const live = () => {
      const r = store.get(b.runId)
      ensure(
        !engine.stopped &&
          !store.recoveryOnly &&
          !r.collected &&
          r.state === 'waiting_handoff' &&
          r.stateVersion === b.version &&
          !r.team &&
          !r.input.automation &&
          !r.input.localInference &&
          r.input.provider === 'manual' &&
          r.route?.provider === 'manual' &&
          !r.input.checkpoint &&
          !r.input.session &&
          !r.input.moves?.length &&
          !r.input.create?.length &&
          !r.input.remove?.length &&
          r.input.files.length === 1 &&
          r.input.files[0] === selected.path &&
          projectId(r.input.dir) === projectId(selected.input.dir) &&
          r.input.expectedHash === selected.expectedHash,
        'STALE_HANDOFF',
      )
      engine.sessions.validateDispatch(r)
      return join(attemptRoot(store, r.attemptId), 'handoff')
    }
    const dir = live(),
      before = await readDisk(dir, selected.path)
    ensure(before.content === selected.content, 'BASE_CHANGED')
    await replaceHandoff(
      store,
      b.runId,
      before,
      content,
      async () => {
        ensure(live() === dir, 'STALE_HANDOFF')
      },
    )
    return { runId: b.runId, version: b.version, hash: sha(content) }
  })
}

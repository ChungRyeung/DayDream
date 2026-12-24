import { attemptRoot } from './attempt-space.ts'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { id, Problem, type ReceiptView, type Run } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import type { Ownership } from './ownership.ts'
import type { Store } from './store.ts'
import { inside, type TextFile } from './workspace.ts'
import type { Trees, Prepared } from './review.ts'
import { selectedInstall } from './dependencies.ts'
import { checkPolicy } from './checks.ts'

type Row = { runId: string; attemptId: string; bytes: number; protected: boolean; reason: string }
type Entry = { name: string; identity: string; bytes: number; directory: boolean }
type Job = { runId: string; status: 'pending' | 'deferred' | 'removed'; inventory: Entry[]; at: string }
const marker = '.ac-attempt'
const eligibleStates = ['proposal_ready', 'rejected', 'undone']
const knownEnd = ['failed_rolled_back', 'aborted_before_write', 'undone']
function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw new Problem(409, 'UNSAFE_ATTEMPT')
}

function rootFor(store: Store, run: Run) {
  requireSafe(id.safeParse(run.attemptId).success)
  const parent = dirname(attemptRoot(store,run.attemptId))
  const root = resolve(parent, run.attemptId)
  requireSafe(dirname(root) === parent && relative(parent, root) === run.attemptId)
  requireSafe(!inside(run.input.dir, root) && !inside(root, run.input.dir))
  return root
}

// Never recurse into reparse points or accept multiple names for the
// same file. Include ID and bytes so a same-content replacement invalidates
// the earlier preview too. Directory timestamps change during removal.
function entry(root: string, name: string): Entry {
  const target = join(root, name)
  const st = lstatSync(target, { bigint: true })
  requireSafe(!st.isSymbolicLink() && relative(realpathSync.native(target), target) === '')
  const id = st.dev + ':' + st.ino
  if (st.isDirectory()) return { name, identity: id, bytes: 0, directory: true }
  requireSafe(st.isFile() && st.nlink === 1n && st.size <= 524288n)
  const digest = sha(readFileSync(target))
  const after = lstatSync(target, { bigint: true })
  requireSafe(
    st.dev === after.dev && st.ino === after.ino && st.ctimeNs === after.ctimeNs && st.size === after.size,
  )
  return { name, identity: [id, st.ctimeNs, digest].join(':'), bytes: Number(st.size), directory: false }
}

function inventory(root: string): Entry[] {
  const result: Entry[] = []
  const pending = ['']
  let bytes = 0
  // User-created subdirectories can contain unbounded data. Do not attempt
  // collection if the layout exceeds this version's practical inventory.
  while (pending.length) {
    const name = pending.pop()!
    const current = entry(root, name)
    bytes += current.bytes
    requireSafe(bytes <= 32 * 1024 * 1024)
    result.push(current)
    if (!current.directory) continue
    const files = readdirSync(join(root, name))
    requireSafe(result.length + pending.length + files.length <= 4096)
    for (const child of files) pending.push(name ? name + '/' + child : child)
  }
  // Children before parents, marker last. Removal never uses recursive rm.
  const rank = (e: Entry) => (!e.name ? -2 : e.name === marker ? -1 : e.name.length)
  return result.sort((a, b) => rank(b) - rank(a) || a.name.localeCompare(b.name))
}

// Called immediately after the host initializes its detached Git repository.
// New commits, manually added objects and changes to Git metadata are not trash.
export function registerAttemptGit(store: Store, run: Run) {
  const root = join(rootFor(store, run), 'b', '.git')
  if (!existsSync(root)) return
  const entries = inventory(root)
  requireSafe(entries[entries.length - 1].directory)
  store.save('attempt-git', run.attemptId, entries)
}

function knownFiles(store: Store, run: Run, entries: Entry[], resuming: boolean) {
  const trees = store.read<Trees>('trees', run.id)
  if (!resuming) {
    const hashes = new Map(
      entries.filter((e) => !e.directory).map((e) => [e.name, e.identity.split(':').at(-1)]),
    )
    for (const file of trees.base) requireSafe(hashes.get('a/' + file.path) === sha(file.content))
    for (const file of trees.candidate) requireSafe(hashes.get('b/' + file.path) === sha(file.content))
  }
  const known = new Map<string, Set<string>>()
  const modules = new Map<string, Set<string>>()
  const moduleDirs = new Set<string>()
  const slots: TextFile[][] = [trees.base, trees.candidate]
  const normalized = new Set<string>()
  const dirs = new Set<string>()
  function allow(file: TextFile) {
    const hashes = known.get(file.path) ?? new Set<string>()
    hashes.add(sha(file.content))
    known.set(file.path, hashes)
    normalized.add(
      sha(
        file.content
          .replace(/^\uFEFF/, '')
          .replaceAll('\r\n', '\n')
          .replace(/\n$/, '') + '\n',
      ),
    )
    for (let p = dirname(file.path); p !== '.' && dirname(p) !== p; p = dirname(p))
      dirs.add(p.replaceAll('\\', '/'))
  }
  for (const file of [...trees.base, ...trees.candidate]) allow(file)
  if (run.review) {
    const data = store.read<Prepared>('final', run.review.reviewHash)
    for (const f of data.ours) if (f.content !== null) allow({ path: f.path, content: f.content })
    data.final.forEach(allow)
    slots.push(
      data.ours.flatMap((f) => (f.content === null ? [] : [{ path: f.path, content: f.content }])),
      data.final,
    )
  }
  // Never include a user's project node_modules. Only exact copies made by
  // the approved installer in a verification slot are disposable.
  if (entries.some((e) => e.name.includes('/node_modules/'))) {
    const policy = checkPolicy(run.input.tests.map((t) => t.replaceAll('\\', '/')))
    for (const files of slots) {
      const plan = selectedInstall(files)
      if (!plan) continue
      const digest = hashBody({ policy, ...plan.evidence })
      const proof = store.find('dependency-install', digest)
      if (!proof || hashBody(proof) !== digest) continue
      for (const f of plan.files) {
        const hashes = modules.get(f.path) ?? new Set<string>()
        hashes.add(sha(f.content))
        modules.set(f.path, hashes)
        for (let p = dirname(f.path); p !== '.' && dirname(p) !== p; p = dirname(p))
          moduleDirs.add(p.replaceAll('\\', '/'))
      }
    }
  }
  const git = entries.some((x) => x.name === 'b/.git')
    ? new Map(store.read<Entry[]>('attempt-git', run.attemptId).map((e) => [e.name, e.identity]))
    : undefined
  // Scratch copies for provisional checks may differ from both the original
  // and the submitted candidate. Only admit bytes bound to this exact slot.
  const drafts=new Map<string,string>()
  if(run.input.localSteps&&run.input.localCheck)for(const index of [1,2]){
    const name='local-draft-'+index
    type Manifest={path:string;hash:string}[]
    const proof=store.find<{base:Manifest;candidate:Manifest}>('local-draft',run.attemptId+'/'+name)
    if(!proof)continue
    drafts.set(name,'dir')
    for(const [side,files] of [['a',proof.base],['b',proof.candidate],['slot',proof.candidate]] as const){
      drafts.set(name+'/'+side,'dir')
      for(const file of files){
        const path=name+'/'+side+'/'+file.path
        drafts.set(path,file.hash)
        for(let p=dirname(path);p!=='.'&&dirname(p)!==p;p=dirname(p))drafts.set(p.replaceAll('\\','/'),'dir')
      }
    }
  }
  for (const item of entries) {
    const { name, directory, identity } = item
    const digest = identity.split(':').at(-1)!
    if (name === marker) {
      requireSafe(!directory && digest === sha(run.attemptId))
      continue
    }
    if (directory && (name === '' || name === 'provider')) continue
    if(drafts.has(name)){
      requireSafe(drafts.get(name)===(directory?'dir':digest))
      continue
    }
    if (name === 'b/.git' || name.startsWith('b/.git/')) {
      requireSafe(git?.get(name.slice('b/.git/'.length)) === identity)
      continue
    }
    // Only the host's exact scratch layouts and known text are disposable.
    requireSafe(!/^(?:review|patch|post)(?:\/|$)/.test(name))
    // Current workspaces shorten the review UUID on Windows. Match the
    // complete first path component, never an arbitrary "r-" directory.
    const path = name
      .replace(/^r-[0-9a-f]{8}-[0-9a-f](?=\/|$)/, 'review')
      .replace(/^(review|patch|post)-([0-9a-f-]{36})(?=\/|$)/, (_, prefix, uuid) => {
        requireSafe(id.safeParse(uuid).success)
        return prefix
      })
    if (directory && /^(?:review(?:\/merge(?:\/(?:\d+|diff))?)?|patch)$/.test(path)) continue
    if (/^review\/merge\/\d+\/(?:ours|base|candidate)$/.test(path)) {
      requireSafe(!directory && normalized.has(digest))
      continue
    }
    const match =
      /^(?:a|b|check-base|check-candidate|patch\/[ab]|review\/merge\/diff\/[ab]|review\/slot-(?:base|candidate|ours|final)|post)(?:\/(.+))?$/.exec(
        path,
      )
    if (
      match?.[1] &&
      /^(?:check-(?:base|candidate)|review\/slot-(?:base|candidate|ours|final)|post)\//.test(path) &&
      /^(?:node_modules)(?:\/|$)/.test(match[1])
    ) {
      requireSafe(directory ? moduleDirs.has(match[1]) : modules.get(match[1])?.has(digest))
    } else
      requireSafe(match && (directory ? !match[1] || dirs.has(match[1]) : known.get(match[1])?.has(digest)))
  }
}

function jobs(store: Store) {
  return new Map(store.keys('gc').map((key) => [key, store.read<Job>('gc', key)]))
}
function inspect(store: Store, days: number, registry?: Ownership) {
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Problem(400, 'INVALID_DAYS')
  const cutoff = Date.now() - days * 86400000
  const receipts = store.keys('receipt').map((key) => store.read<ReceiptView>('receipt', key))
  const previous = jobs(store)
  const items: Row[] = []
  const counts = new Map<string, number>()
  const candidates = new Map<string, Entry[]>()
  const versions: number[] = []
  for (const r of store.list()) {
    const project = resolve(r.input.dir).toLowerCase()
    const index = counts.get(project) ?? 0
    const prior = previous.get(r.attemptId)
    if (r.patchHash && prior?.status !== 'removed') counts.set(project, index + 1)
    const item = { runId: r.id, attemptId: r.attemptId, bytes: 0, protected: true, reason: 'NOT_ELIGIBLE' }
    items.push(item)
    versions.push(r.stateVersion)
    if (prior?.status === 'removed') {
      item.reason = 'REMOVED'
      continue
    }
    if(store.find('submitted-editor',r.id)){
      item.reason='USER_EDIT_COPY'
      continue
    }
    if (
      !eligibleStates.includes(r.state) ||
      (r.state === 'proposal_ready' && r.input.scope !== 'proposal_only')
    ) {
      item.reason = 'PROTECTED_STATE'
      continue
    }
    const related = receipts.filter((x) => x.runId === r.id)
    if (
      related.some((x) => !knownEnd.includes(x.state) || x.postTest === 'running') ||
      (r.receiptId && !related.some((x) => x.id === r.receiptId)) ||
      (r.state === 'undone' && !related.some((x) => x.id === r.receiptId && x.state === 'undone'))
    ) {
      item.reason = 'RECEIPT_PROTECTED'
      continue
    }
    if (!r.patchHash || r.collected === false) {
      item.reason = 'UNCOLLECTED'
      continue
    }
    try {
      registry?.check(r.input.dir)
      requireSafe(store.patch(r.id).length > 0)
      const entries = inventory(rootFor(store, r))
      item.bytes = entries.reduce((n, x) => n + x.bytes, 0)
      requireSafe(entries.some((e) => e.name === marker) || (prior && entries.length === 1))
      knownFiles(store, r, entries, !!prior)
      if (prior) {
        const previousFiles = new Map(prior.inventory.map((e) => [e.name, e.identity]))
        requireSafe(prior.runId === r.id && entries.every((e) => previousFiles.get(e.name) === e.identity))
      }
      if (!prior && index < 10 && !(Date.parse(r.createdAt) <= cutoff)) {
        item.reason = 'RETAINED'
        continue
      }
      item.reason = prior ? 'DEFERRED' : index >= 10 ? 'OLDER_THAN_RECENT_TEN' : 'AGE'
      item.protected = false
      candidates.set(r.attemptId, entries)
    } catch (e) {
      item.reason = e instanceof Problem ? e.message : 'INSPECTION_FAILED'
    }
  }
  const previewHash = hashBody([store.profileId, days, items, versions, [...candidates]])
  return { previewHash, items, candidates }
}
export async function previewCleanup(store: Store, days: number, registry?: Ownership) {
  const { previewHash, items } = inspect(store, days, registry)
  return { previewHash, items }
}

export async function cleanAttempts(store: Store, days: number, expectedHash: string, registry?: Ownership) {
  const { previewHash, items, candidates } = inspect(store, days, registry)
  if (previewHash !== expectedHash) throw new Problem(409, 'STALE_CLEANUP')
  const removed: string[] = [],
    deferred: string[] = []
  let bytes = 0
  for (const row of items) {
    if (row.protected) continue
    const r = store.get(row.runId)
    const root = rootFor(store, r)
    const planned = candidates.get(r.attemptId)!
    const job: Job = { runId: r.id, inventory: planned, status: 'pending', at: new Date().toISOString() }
    const lock = randomUUID()
    const epoch = registry?.reserve(r.input.dir, lock)
    try {
      requireSafe(hashBody(inventory(root)) === hashBody(planned))
      store.save('gc', r.attemptId, job)
      for (const file of planned) {
        const actual = entry(root, file.name)
        requireSafe(file.identity === actual.identity && actual.directory === file.directory)
        const target = join(root, file.name)
        if (file.directory) rmdirSync(target)
        else {
          // Git marks loose objects read-only on Windows. Use Node's
          // non-recursive removal only after verifying the registered file.
          if (process.platform === 'win32' && file.name.startsWith('b/.git/objects/')) rmSync(target)
          else unlinkSync(target)
          bytes += file.bytes
        }
      }
      store.save('gc', r.attemptId, { ...job, inventory: [], status: 'removed' })
      removed.push(r.attemptId)
    } catch {
      store.save('gc', r.attemptId, { ...job, status: 'deferred' })
      deferred.push(r.attemptId)
    } finally {
      if (registry && epoch) registry.release(lock, epoch)
    }
  }
  return { removed, deferred, bytes }
}

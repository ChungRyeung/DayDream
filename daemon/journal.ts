import {execution,isolateProject,m7,originalWrites} from './rust-host.ts'
import {rustBackup} from './rust-backup.ts'
import {approvalDecision,interrupted,resolveIntent,restoreDecision,restoreResult,writeFailure,writeOrder} from './rust-journal.ts'
import {guardOrigin} from './origin.ts'
import { attemptRoot, requireWriteSpace, type WriteCost } from './attempt-space.ts'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, open, writeFile, lstat, statfs } from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'
import {
  Problem,
  type Approval,
  type Run,
  type ReceiptView,
  type FileProgress,
  type ReceiptState,
  looksSecret,
  type RunState,
} from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import {
  readDisk,
  preflight,
  probeRestoration,
  sameAttributes,
  replaceDisk,
  type DiskFile,
  type FileAttributes,
} from './effects.ts'
import { readPrepared, policy, sameDisk, checkDisk, checkedMoves, type Prepared } from './review.ts'
import { assertProjectEnvironment } from './checks.ts'
import { repositoryIdentity } from './merge.ts'
import { Ownership,type GroupLease } from './ownership.ts'
import { checkCaller, checkSlot, compareChecks, requireCheckBoundary } from './checks.ts'
import { suiteHash } from './verify.ts'
import type { Store } from './store.ts'
import { checkedDirectory, checkMoveNames } from './workspace.ts'
import { beforeApply, afterEffect } from './lifecycle.ts'
import { monitor } from './monitor.ts'
import { WriteControl } from './write-control.ts'
import { backupEntry, matchesCodeBackup } from './code-backup.ts'

type Direction = ReceiptView['direction']
type Intent = {
  id: string
  direction: Direction
  round: number
  planned: DiskFile
  before: DiskFile
  at: string
}
type Op = {
  group: string
  before: DiskFile
  content: string | null
  attributes?: FileAttributes | null
  applied?: DiskFile
  restored?: DiskFile
  intent?: Intent
}
export type Journal = ReceiptView & {
  request?: string
  applyRequest?: string
  blocked?: string[]
  root: string
  epoch: string
  approval: Approval
  operations: Op[]
  repository: string
  paths: string[]
  decision: string
}
const iso = () => new Date().toISOString()
const incomplete = (s: ReceiptState) => ['preparing', 'pending', 'partial', 'undoing'].includes(s)
function reason(err: unknown) {
  const e = err as NodeJS.ErrnoException
  if (e.code === 'ENOSPC' || e.code === 'EDQUOT') return 'BACKUP_NO_SPACE'
  return [e.code, e.message].find((x) => x && /^[A-Z][A-Z0-9_]{1,64}$/.test(x)) ?? 'EFFECT_UNCONFIRMED'
}
function estimate(ops: Pick<Op, 'before' | 'content'>[], forward: boolean): WriteCost {
  let project = 0, profile = 0
  for (const { before, content } of ops) {
    // A forward write can still need the original for an immediate rollback.
    project += Buffer.byteLength(before.content ?? '') + (forward ? Buffer.byteLength(content ?? '') : 0)
    const source = Buffer.byteLength(JSON.stringify(before))
    const result = Buffer.byteLength(JSON.stringify(content))
    // Journal row, intent/confirmed effect and a separate backup on Apply.
    profile += 4096 + source * (forward ? 3 : 2) + result * 2
  }
  return { profile, project }
}
export function codeWriteCost(p: Prepared): WriteCost {
  return estimate(p.review.changed.map(path => {
    const before = p.ours.find(file => file.path === path)
    if (!before) fail('INVALID_WRITE_SET')
    return { before, content: p.final.find(file => file.path === path)?.content ?? null }
  }), true)
}
function fail(text: string): never {
  throw new Problem(409, text)
}
function publicReceipt(r: Journal): ReceiptView {
  const { root, epoch, operations, repository, paths, approval, decision, request, applyRequest, ...safe } = r
  if(safe.backupExpiredAt)delete safe.backupHash
  return {
    ...safe,
    changedPaths: operations.filter(op => op.applied && !op.restored && !op.intent).map(op => op.before.path),
    uncertainPaths: operations.filter(op => op.intent).map(op => op.before.path),
  }
}
function expected(op: Op) {
  return op.restored ?? op.applied ?? op.before
}
function sameRecord(a: DiskFile, b: DiskFile) {
  return sameDisk(a, b) && sameAttributes(a, b)
}
function pendingReverseGroups(r: Journal) {
  // If either end of a move still needs reversal, include BOTH ends in
  // each guard, even one just restored or not yet changed at interruption.
  return new Set(
    remaining(r)
      .filter((o) => (o.applied || o.intent) && !r.blocked?.includes(o.group))
      .map((o) => o.group),
  )
}
function remaining(r: Journal) {
  return r.operations.filter((o) => r.selected.includes(o.group) && !o.restored)
}
function updateProgress(r: Journal) {
  if (r.direction === 'rollback')
    r.total = r.operations.filter(o => r.selected.includes(o.group) && (o.applied || o.intent)).length
  r.pendingPaths = remaining(r)
    .filter((o) => (r.direction === 'apply' ? !o.applied : !!o.applied || !!o.intent))
    .map((o) => o.before.path)
  r.completed = r.total - r.pendingPaths.length
}
function viewState(state: ReceiptState): RunState {
  switch (state) {
    case 'preparing':
    case 'pending':
    case 'undoing':
      return 'applying'
    case 'partial':
      return 'recovery_required'
    case 'aborted_before_write':
    case 'failed_rolled_back':
      return 'review_blocked'
    default:
      return state
  }
}
function newReceipt(
  run: Run,
  p: Prepared,
  approval: Approval,
  decision: string,
  id: string,
  epoch: string,
): Journal {
  const groups: ReceiptView['groups'] = []
  const operations: Op[] = []
  const moves = checkedMoves(run.input, p.review.changed)
  for (const path of p.review.changed) {
    const move = moves.find((x) => x.from === path || x.to === path)
    const paths = move ? [move.from, move.to] : [path]
    let group = groups.find((x) => x.paths.includes(path))
    if (!group) {
      group = { id: randomUUID(), paths, restored: false }
      groups.push(group)
    }
    const before = p.ours.find((f) => f.path === path)
    if (!before) fail('INVALID_WRITE_SET')
    const content = p.final.find((f) => f.path === path)?.content ?? null
    const original = move ? p.ours.find((f) => f.path === move.from) : before
    if (
      !original ||
      (move &&
        (original.content === null ||
          (path === move.from ? content !== null : before.content !== null || content === null)))
    )
      fail('MOVE_CONFLICT')
    // A pure move retains its last-write time. A content edit receives a
    // fresh timestamp. Undo always restores the exact original timestamps.
    const attributes =
      content === null
        ? null
        : original.attributes
          ? {
              ...original.attributes,
              modified100ns: original.content === content ? original.attributes.modified100ns : '0',
            }
          : undefined
    operations.push({
      group: group.id,
      before,
      content,
      attributes,
    })
  }
  // A move first creates its destination. Reversal restores the old path first.
  operations.sort((a, b) => Number(a.content === null) - Number(b.content === null))
  return {
    id,
    runId: run.id,
    version: 1,
    state: 'preparing',
    createdAt: iso(),
    approvalGeneration: approval.generation,
    reviewHash: approval.reviewHash,
    groups,
    selected: groups.map((g) => g.id),
    round: 1,
    direction: 'apply',
    completed: 0,
    total: operations.length,
    attempts: 0,
    lastProgress: iso(),
    pendingPaths: operations.map((o) => o.before.path),
    root: p.root,
    epoch,
    approval,
    operations,
    repository: p.repository,
    paths: p.ours.map((f) => f.path),
    decision,
  }
}
export class Writer {
  store: Store
  registry: Ownership
  writes: WriteControl
  busy = new Set<string>()
  private appliedWatches = new Map<string, () => void>()
  stopMonitoring() {
    for (const close of [...this.appliedWatches.values()]) close()
  }
  // A short-lived notification, never authority to write, restore or
  // alter the successful receipt. Coalesce editor rename/save bursts and
  // require a differing physical ID or digest before publishing an event.
  private watchApplied(r: Journal) {
    const {id,runId,root} = r
    const files = r.operations.flatMap(op => op.applied ?
      [{path:op.applied.path,identity:op.applied.identity}] : [])
    if (!files.length || this.store.recoveryOnly) return
    const watches = this.appliedWatches
    if (watches.size >= 8) watches.values().next().value?.()
    let timer: NodeJS.Timeout | undefined, scanning = false, queued = false, closed = false
    const schedule = () => {
      if (closed || timer) return
      if (scanning) { queued = true; return }
      timer = setTimeout(() => { void scan() }, 500)
      timer.unref()
    }
    const scan = async () => {
      timer = undefined
      if (closed) return
      if (this.busy.has(id)) return schedule()
      scanning = true
      try {
        const paths: string[] = []
        for (const expected of files) {
          if (closed) return
          try {
            const current = await readDisk(root, expected.path)
            if (current.identity !== expected.identity) paths.push(expected.path)
          } catch {
            // An unavailable file alone cannot prove a later edit.
          }
        }
        if (closed || !paths.length || this.busy.has(id)) return
        const run = this.store.get(runId)
        if (run.receiptId !== id || run.state !== 'applied' || run.sessionState === 'deleted' ||
          run.collected || run.changedAfterApply) return close()
        this.store.tx(() => this.store.revise(runId, {
          phase: 'changed_after_apply', changedAfterApply: {at:iso(),paths},
        }))
        close()
      } catch {
        // Notification failures never change a write or its result.
      } finally {
        scanning = false
        if (queued) { queued = false; schedule() }
      }
    }
    const watched = monitor(root, files.map(file => file.path), schedule)
    const close = () => {
      closed = true
      clearTimeout(timer)
      clearTimeout(expiry)
      watched.stop()
      watches.delete(id)
    }
    const expiry = setTimeout(close, 5 * 60_000)
    expiry.unref()
    watches.set(id,close)
    schedule()
  }
  // Tests can stop at a durable boundary without exposing fault injection in the API.
  boundary?: (phase: string, id: string) => void
  constructor(store: Store, registry: Ownership) {
    this.store = store
    this.writes = new WriteControl(store)
    this.registry = registry
    if(!store.recoveryOnly) this.reconcile()
  }
  // An offline reader never creates a missing ownership marker, processes
  // unrelated receipts or upgrades locks when its authority is unclear.
  async recoverOffline(id:string, keep:boolean, confirm?:string) {
    originalWrites()
    if(!this.store.recoveryOnly)fail('DATABASE_RECOVERY_ONLY')
    const r=this.journal(id)
    originalWrites(r.root)
    if (!incomplete(r.state))fail('RECOVERY_NOT_REQUIRED')
    this.assertOwner(r)
    const before=await this.observe(id)
    const action=keep?'confirm-kept':'recover'
    const digest=hashBody([this.store.profileId,action,id,r.epoch,before.observation])
    if (!confirm) return {...before,action,confirm:digest}
    if(confirm!==digest)fail('STALE_CONFIRMATION')
    r.writeStop ??= this.writes.saved(id,r.request)
    if(m7?interrupted(r):r.state==='preparing'&&!r.operations.some(o=>o.intent||o.applied)) {
      r.state='aborted_before_write'
      r.problem='INTERRUPTED_BEFORE_WRITE'
      this.record(r,'aborted_before_write')
      this.registry.release(id,r.epoch)
      return publicReceipt(r)
    }
    if (r.state!=='partial') {
      r.state='partial'
      r.problem='RECOVERY_REQUIRED'
      this.record(r,'interrupted')
    }
    const after=await this.observe(id)
    if(hashBody(after.actual)!==hashBody(before.actual))fail('STALE_OBSERVATION')
    return this.restore(randomUUID(),id,action,{version:r.version,observation:after.observation})
  }
  journal(id: string) {
    return this.store.read<Journal>('receipt', id)
  }
  receipt(id: string) {
    const r = publicReceipt(this.journal(id))
    const stop = this.writes.stopped(id)
    if (stop) r.writeStop = stop
    return r
  }
  // A second key for the same approval follows its original Apply, even
  // after an independent Undo or recovery advances the current receipt.
  private originalApply(id: string) {
    const r = this.journal(id)
    const original = r.applyRequest ? this.store.receipt(r.applyRequest) : undefined
    if (original?.action === 'apply' && original.target === r.runId) {
      const snapshot = original.result as ReceiptView | undefined
      if (snapshot?.id === id && snapshot.reviewHash === r.reviewHash && snapshot.state) return snapshot
    }
    return publicReceipt(r)
  }
  restoreCost(id: string): WriteCost {
    return estimate(this.journal(id).operations.filter(op => !op.restored && (op.applied || op.intent)), false)
  }
  private space(r: Journal, forward: boolean) {
    const operations = remaining(r).filter(op => forward ? !op.applied :
      (op.applied || op.intent) && !r.blocked?.includes(op.group))
    if (!operations.length) return
    requireWriteSpace(this.store, this.registry.dir, r.root, [estimate(operations, forward)])
  }
  private persist(r: Journal, phase: string, update: Partial<Run> = {}) {
    this.store.save('receipt', r.id, r)
    afterEffect(this.store,r,phase)
    return this.store.revise(r.runId, {
      state: viewState(r.state),
      phase,
      receiptId: r.id,
      receiptState: r.state,
      postTest: r.postTest,
      reason: r.problem,
      ...update,
    })
  }
  private record(r: Journal, phase: string, step = false, effect?: Intent & { verifiedAt: string; receipt: string }) {
    const stop = this.writes.stopped(r.id)
    if (stop) r.writeStop = stop
    if (step) r.lastProgress = iso()
    const latest = r.fileProgress?.at(-1)
    if (latest && ['partial', 'aborted_before_write', 'failed_rolled_back'].includes(r.state) &&
      ['checking','waiting','committing'].includes(latest.status)) {
      latest.status = 'stopped'
      latest.reason = r.problem ?? 'EFFECT_UNCONFIRMED'
    }
    r.version++
    updateProgress(r)
    // A partial receipt ends the current request. The next recovery uses a
    // different key. Post-apply tests still in flight settle at completion
    // (or on startup with an explicit interrupted result).
    const key = !['preparing', 'pending', 'undoing'].includes(r.state) && r.postTest !== 'running'
      ? r.request : undefined
    this.store.tx(() => {
      if (effect) this.store.save('effect', effect.id, effect)
      this.persist(key ? { ...r, request: undefined } : r, phase)
      if (key) this.store.settleJournal(key, publicReceipt(r))
    })
    if (key) delete r.request
    this.registry.remember(r)
    if (step && incomplete(r.state)) this.writes.progress(r.id)
    this.boundary?.(phase, r.id)
  }
  private reconcile() {
    const ids = this.store.keys('receipt')
    const markers = this.registry.markers().filter((x) => x.owner === this.registry.owner)
    // Reserve is committed in the shared DB first. A reservation alone cannot
    // have produced any effects without a pending receipt in this locked DB.
    for (const m of markers) {
      if (m.receipt.startsWith('batch-')) {
        const g=this.store.find<{lease?:GroupLease}>('file-group',m.receipt.slice(6))
        if(g?.lease){
          if(g.lease.id!==m.receipt||g.lease.epoch!==m.epoch)throw new Problem(423,'LOCK_EPOCH_MISMATCH')
          continue
        }
        // A parent can be left between reservation and claim, or commit and release.
        this.registry.release(m.receipt,m.epoch)
        continue
      }
      if (m.receipt.startsWith('file-')) {
        const file = this.store.find<{id:string; version:number; state:string; epoch:string}>('file-receipt', m.receipt)
        if (file) {
          if (file.id !== m.receipt) throw new Problem(423, 'OWNERSHIP_UNCONFIRMED')
          const pending = ['pending','partial'].includes(file.state)
          if (pending && file.epoch !== m.epoch) throw new Problem(423,'LOCK_EPOCH_MISMATCH')
          this.registry.resumeCheckpoint(file)
          if (pending) continue
        }
      }
      const current = ids.includes(m.receipt) ? this.journal(m.receipt) : undefined
      if (current) {
        if (current.id !== m.receipt) throw new Problem(423, 'OWNERSHIP_UNCONFIRMED')
        if (incomplete(current.state) && current.epoch !== m.epoch) throw new Problem(423, 'LOCK_EPOCH_MISMATCH')
        this.registry.resumeCheckpoint(current)
      }
      if (!current || !incomplete(current.state))
        this.registry.release(m.receipt, m.epoch)
    }
    for (const id of this.store.keys('file-receipt')) {
      const file = this.store.read<{id:string; state:string; version:number; problem?:string;fileProgress?:FileProgress[];
        request?:string;writeStop?:ReceiptView['writeStop']}>('file-receipt', id)
      if (!['pending','partial'].includes(file.state)) continue
      if (!markers.some(m => m.receipt === id)) throw new Problem(423, 'OWNERSHIP_UNCONFIRMED')
      if (file.state === 'pending') {
        file.state = 'partial'
        file.writeStop = this.writes.saved(id,file.request)
        file.problem = file.writeStop?.reason ?? 'INTERRUPTED'
        const row=file.fileProgress?.at(-1)
        if(row&&['checking','waiting','committing'].includes(row.status)){
          row.status='stopped'
          row.reason=file.problem
        }
        file.version++
        this.store.tx(() => this.store.save('file-receipt', id, file))
        this.registry.remember(file)
      }
    }
    for (const id of ids) {
      const r = this.journal(id)
      if(m7&&incomplete(r.state))originalWrites(r.root)
      if (!incomplete(r.state)) {
        if (r.postTest === 'running') {
          r.postTest = 'interrupted'
          r.postEvidence = {
            location: 'isolated_copy',
            input: 'unconfirmed',
            at: iso(),
            reason: 'DAEMON_RESTARTED',
          }
          this.record(r, 'post_test_interrupted')
        }
        continue
      }
      const m = markers.find((x) => x.receipt === r.id)
      if (!m) r.epoch = this.registry.reserve(r.root, r.id)
      else if (m.epoch !== r.epoch) throw new Problem(423, 'LOCK_EPOCH_MISMATCH')
      // Restarting an already fenced recovery is a read. Keep the original
      // failure and observation version, including when space is still low.
      if (m && r.state === 'partial' && !r.request) continue
      r.writeStop ??= this.writes.saved(id,r.request)
      if (m7 ? interrupted(r) : r.state === 'preparing' && !r.operations.some((o) => o.intent || o.applied)) {
        r.state = 'aborted_before_write'
        r.problem = r.writeStop?.reason ?? 'INTERRUPTED_BEFORE_WRITE'
        this.record(r, 'aborted_before_write')
        this.registry.release(id, r.epoch)
      } else {
        r.state = 'partial'
        r.problem = r.writeStop?.reason ?? 'RECOVERY_REQUIRED'
        this.record(r, 'interrupted')
      }
    }
  }
  private assertOwner(r: Journal, reserving = false) {
    this.registry.assert(r.id, r.epoch, r.root)
    const saved = this.journal(r.id)
    if (saved.version !== r.version || (!reserving && saved.epoch !== r.epoch)) fail('STALE_RECEIPT')
  }
  private async repository(r: Journal, reserving = false) {
    originalWrites(r.root)
    this.assertOwner(r, reserving)
    await checkMoveNames(
      r.root,
      r.operations.filter((o) => o.before.content === null || o.content === null).map((o) => o.before.path),
    )
    const repository=await repositoryIdentity(r.root, r.paths)
    if (m7) await execution('journal.guard',{repository,expected:r.repository,last:Date.parse(r.lastProgress)||0},0)
    else if (repository !== r.repository) fail('REPOSITORY_CHANGED')
  }
  private async guard(r: Journal, p?: Prepared, reserving = false) {
    this.writes.guard(r.id)
    if (!m7 && Date.now() - Date.parse(r.lastProgress) > 60_000) fail('NO_PROGRESS')
    await this.repository(r, reserving)
    if (p) {
      if(m7)await execution('journal.guard',{last:Date.parse(r.lastProgress)||0,repository:p.repository,
        expected:r.repository,policy:policy(),approved:p.review.policyHash},0)
      else if (p.review.policyHash !== policy()) fail('POLICY_CHANGED')
      const expectedFiles = p.ours.map((f) => {
        const o = r.operations.find((x) => x.before.path === f.path)
        return o ? expected(o) : f
      })
      await checkDisk(r.root, expectedFiles, r.repository)
      const run = this.store.get(r.runId)
      await guardOrigin(this.store,run)
      // A registered shared reference or write permission can change while
      // waiting for another process to release a file. Recheck it at every
      // native commit barrier and before publishing the final result.
      await assertProjectEnvironment(this.store,run)
    } else {
      const groups = pendingReverseGroups(r)
      const files = r.operations.filter((op) => groups.has(op.group)).map(expected)
      for (const file of files) if (!sameDisk(await readDisk(r.root, file.path), file)) fail('UNDO_CONFLICT')
      await preflight(
        r.root,
        files.filter((f) => f.attributes !== undefined),
      )
    }
    this.assertOwner(r, reserving)
    this.writes.guard(r.id)
  }
  private file(r: Journal) {
    return join(this.store.dir, 'backups', r.id + '.json')
  }
  private async backup(r: Journal) {
    const folder = join(this.store.dir, 'backups')
    await mkdir(folder, { recursive: true })
    await checkedDirectory(folder)
    const data =
      JSON.stringify(
        {
          format: 2,
          receiptId: r.id,
          reviewHash: r.reviewHash,
          repository: r.repository,
          groups: r.groups.map(({ id, paths }) => ({ id, paths })),
          files: r.operations.map(backupEntry),
        },
        null,
        2,
      ) + '\n'
    const space = await statfs(folder, { bigint: true })
    if (space.bavail * space.bsize < BigInt(Buffer.byteLength(data) + 1024 * 1024)) fail('BACKUP_NO_SPACE')
    if(m7)await rustBackup(folder,r.id,sha(data),data)
    else await writeFile(this.file(r), data, { flag: 'wx', flush: true, mode: 0o600 })
    r.backupHash = sha(data)
    await this.backupData(r)
  }
  private async verifiedBackup(r: Journal) {
    if (r.backupExpiredAt) fail('BACKUP_EXPIRED')
    if (!r.backupHash) fail('NO_BACKUP')
    const path = this.file(r)
    try {
      await checkedDirectory(join(this.store.dir, 'backups'))
      if(m7)return await rustBackup(join(this.store.dir,'backups'),r.id,r.backupHash)
      const before = await lstat(path, { bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size > 8n * 1024n * 1024n) fail('BACKUP_CHANGED')
      const check = (stat: BigIntStats) => {
        if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== before.dev || stat.ino !== before.ino ||
          stat.size !== before.size || stat.ctimeNs !== before.ctimeNs || stat.mtimeNs !== before.mtimeNs)
          fail('BACKUP_CHANGED')
      }
      const handle = await open(path, 'r')
      try {
        check(await handle.stat({ bigint: true }))
        const bytes = Buffer.alloc(Number(before.size) + 1)
        const { bytesRead } = await handle.read(bytes)
        check(await handle.stat({ bigint: true }))
        check(await lstat(path, { bigint: true }))
        const data = bytes.subarray(0, bytesRead)
        if (bytesRead !== Number(before.size) || sha(data) !== r.backupHash) fail('BACKUP_CHANGED')
        return data
      } finally {
        await handle.close()
      }
    } catch {
      fail('BACKUP_CHANGED')
    }
  }
  async backupData(r: Journal) {
    const data = (await this.verifiedBackup(r)).toString('utf8')
    if (!matchesCodeBackup(r,data)) fail('BACKUP_CHANGED')
    return data
  }
  private async change(r: Journal, o: Op, p?: Prepared) {
    this.writes.guard(r.id)
    const before = expected(o)
    const started = performance.now()
    const progress: FileProgress = { path: before.path, round: r.round, direction: r.direction,
      startedAt: iso(), attempts: 0, status: 'checking' }
    this.writes.report(r.id,progress)
    const rows: FileProgress[] = r.fileProgress ??= []
    rows.push(progress)
    // Detailed effects remain durable separately. Bound the UI history if
    // the same file requires repeated recovery across many restarts.
    if (rows.length > 128) rows.shift()
    const guard = async () => {
      await this.guard(r, p)
      // The backup can disappear while preflighting the project or waiting
      // for a sharing violation. Revalidate right up to the native barrier.
      await this.verifiedBackup(r)
      this.space(r, !!p)
      this.writes.guard(r.id)
    }
    let changed: DiskFile
    try {
      changed = await replaceDisk(
      r.root,
      before,
      p ? o.content : o.before.content,
      guard,
      (planned) => {
        this.assertOwner(r)
        this.writes.guard(r.id)
        o.intent = { id: randomUUID(), direction: r.direction, round: r.round, planned, before, at: iso() }
        progress.status = 'committing'
        progress.effectId = o.intent.id
        this.record(r, 'write_intent')
        this.writes.guard(r.id)
      },
      () => {
        this.writes.guard(r.id)
        r.attempts++
        progress.attempts++
        progress.status = 'checking'
        delete progress.retryDelayMs
        this.record(r, 'file_checking')
      },
      p ? o.attributes : o.before.attributes,
      delay => {
        progress.status = 'waiting'
        progress.retryDelayMs = delay
        this.record(r, 'file_waiting')
      },
      )
    } catch (error) {
      progress.status = 'stopped'
      progress.reason = reason(error)
      throw error
    } finally {
      progress.durationMs = Math.round(performance.now() - started)
    }
    this.boundary?.('after_os_write', r.id)
    if (!o.intent || !sameRecord(changed, o.intent.planned)) fail('EFFECT_UNKNOWN')
    if (p) o.applied = changed
    else o.restored = changed
    this.confirm(r, o)
    // Even if a stop arrived during COMMIT, keep the verified effect
    // before preventing the next file from entering the native helper.
    this.writes.guard(r.id)
  }
  private confirm(r: Journal, op: Op) {
    const intent = op.intent!
    const effect = { ...intent, verifiedAt: iso(), receipt: r.id }
    const progress = r.fileProgress?.find(row => row.effectId === intent.id)
    if (progress) {
      progress.status = 'confirmed'
      delete progress.reason
    }
    r.lastEffect = { id: intent.id, path: op.before.path, at: effect.verifiedAt,
      direction: intent.direction, round: intent.round }
    op.intent = undefined
    // Keep the durable intent until the observed effect and the matching
    // receipt checkpoint have committed together.
    this.record(r, 'effect_confirmed', true, effect)
  }
  private async resolveIntents(r: Journal) {
    for (const op of r.operations)
      if (op.intent) {
        const intent = op.intent
        let f: DiskFile
        try {
          const raw = await readDisk(r.root, op.before.path)
          f = intent.before.attributes !== undefined ? (await preflight(r.root, [raw]))[0] : raw
        } catch {
          r.blocked!.push(op.group)
          continue
        }
        const decision=m7?await resolveIntent(f,intent):undefined
        if (m7 ? decision==='unchanged' : sameRecord(f, intent.before)) {
          const progress = r.fileProgress?.find(row => row.effectId === intent.id)
          if (progress) progress.status = 'unchanged'
          op.intent = undefined
          this.record(r, 'unchanged_effect')
        } else if (m7 ? decision==='confirm' : intent.planned.content !== null && sameRecord(f, intent.planned)) {
          if (intent.direction === 'apply') op.applied = f
          else op.restored = f
          this.confirm(r, op)
        } else r.blocked!.push(op.group)
      }
  }
  private finish(r: Journal, state: ReceiptState) {
    r.state = state
    this.record(r, state, true)
    this.registry.release(r.id, r.epoch)
    return publicReceipt(r)
  }
  private hold(r: Journal, err: unknown) {
    // A failed checkpoint might have removed an intent only in memory.
    // Resume from the last committed record, never a speculative version.
    const durable = this.journal(r.id)
    if (!incomplete(durable.state)) throw err
    if (durable.version !== r.version) r = durable
    r.state = 'partial'
    r.problem = reason(err)
    this.record(r, 'recovery_required')
    return publicReceipt(r)
  }
  private async reverse(r: Journal) {
    this.writes.guard(r.id)
    await this.repository(r)
    await this.backupData(r)
    r.blocked = []
    await this.resolveIntents(r)
    // A newly requested Undo preflights every group. During recovery only,
    // isolate subsequent editor saves, keeping both ends of a move together.
    if (r.direction === 'rollback' || r.problem === 'RESUMING') {
      const checkGroups = pendingReverseGroups(r)
      // A previous process may have written the last file of a group
      // without committing the final round. Its restored ID must still
      // match before declaring that group complete. Earlier rounds and
      // unselected groups are never made writable by this check.
      for (const op of r.operations)
        if (op.restored && r.selected.includes(op.group) && !r.blocked.includes(op.group))
          checkGroups.add(op.group)
      for (const group of checkGroups) {
        const files = r.operations.filter((o) => o.group === group).map(expected)
        try {
          await preflight(r.root, files)
        } catch {
          r.blocked.push(group)
        }
      }
      this.record(r, 'recovery_preflight')
    }
    await this.guard(r)
    this.space(r, false)
    await probeRestoration(
      r.root,
      remaining(r)
        .filter((o) => o.applied && !r.blocked!.includes(o.group) && o.before.content !== null)
        .map((o) => o.before),
    )
    for (const op of m7 ? await writeOrder(r,true) : [...remaining(r)].reverse()) {
      if (op.applied && !r.blocked.includes(op.group)) {
        await this.change(r, op)
      }
    }
    await this.repository(r)
    await preflight(r.root, r.operations.flatMap(op =>
      op.restored && r.selected.includes(op.group) && !r.blocked!.includes(op.group) ? [op.restored] : []))
    await this.verifiedBackup(r)
    this.writes.guard(r.id)
    if(m7){
      const result=await restoreResult(r)
      this.writes.guard(r.id)
      for(const group of r.groups)if(result.groups.includes(group.id))group.restored=true
      if(result.state==='partial')return this.hold(r,new Error('UNDO_CONFLICT'))
      if(r.problem==='RESUMING')r.problem=undefined
      return this.finish(r,result.state)
    }
    for (const g of r.groups)
      if (r.selected.includes(g.id) && !r.blocked.includes(g.id)) {
        for (const op of r.operations.filter((o) => o.group === g.id)) {
          if (op.applied && !op.restored) fail('RESTORE_INCOMPLETE')
        }
        g.restored = true
      }
    if (r.blocked.length) return this.hold(r, new Error('UNDO_CONFLICT'))
    if (r.problem === 'RESUMING') r.problem = undefined
    if (r.direction === 'undo')
      return this.finish(r, r.groups.every((g) => g.restored) ? 'undone' : 'partially_undone')
    return this.finish(r, 'failed_rolled_back')
  }
  private async perform(r: Journal, p: Prepared) {
    try {
      await this.guard(r, p)
      this.space(r, true)
      await preflight(
        r.root,
        r.operations.map((op) => op.before),
      )
      this.writes.guard(r.id)
      await this.backup(r)
      // Make verified backups visible to retention and export if the PC
      // stops during the following environment checks, before any write.
      this.record(r, 'backup_verified', true)
      await this.guard(r, p)
      r.state = 'pending'
      this.record(r, 'pending')
      // An aborted proof transaction exercises every destination and backup
      // shape, including ACL inheritance, before the first file is changed.
      await probeRestoration(
        r.root,
        r.operations.flatMap((o) => [
          ...(o.before.content !== null ? [o.before] : []),
          ...(o.content !== null ? [{ path: o.before.path, attributes: o.attributes }] : []),
        ]),
      )
      for (const op of m7 ? await writeOrder(r,false) : r.operations) await this.change(r, op, p)
      await this.guard(r, p)
      await this.verifiedBackup(r)
      this.writes.guard(r.id)
    } catch (e) {
      r.problem = reason(e)
      if(m7){
        const decision=await writeFailure(r,!!this.writes.stopped(r.id)).catch(()=>'hold')
        if(decision==='abort')return this.finish(r,'aborted_before_write')
        if(decision!=='rollback')return this.hold(r,e)
      }else{
        if (r.state === 'preparing') return this.finish(r, 'aborted_before_write')
        if (!r.operations.some((o) => o.applied || o.intent)) return this.finish(r, 'aborted_before_write')
        if (this.writes.stopped(r.id) || ['NO_PROGRESS', 'EFFECT_UNKNOWN', 'JOB_UNKNOWN', 'EFFECT_TIMEOUT', 'EFFECT_UNCONFIRMED',
             'PROFILE_NO_SPACE', 'OWNERSHIP_NO_SPACE', 'PROJECT_NO_SPACE', 'SPACE_UNAVAILABLE'].includes(r.problem))
          return this.hold(r, e)
      }
      try {
        r.direction = 'rollback'
        this.writes.rollback(r.id)
        this.record(r, 'rolling_back', true)
        return await this.reverse(r)
      } catch (err) {
        return this.hold(r, err)
      }
    }
    this.writes.end(r.id)
    r.state = 'applied'
    if (r.approval.postTest) {
      r.postTest = 'running'
      r.postEvidence = { location: 'isolated_copy', input: 'unconfirmed', at: iso() }
    }
    this.record(r, 'applied', true)
    this.watchApplied(r)
    if (r.approval.postTest) {
      let hash: string | undefined
      try {
        await this.guard(r, p)
        hash = suiteHash(p.final, p.tests)
        const run=this.store.get(r.runId)
        const mode = requireCheckBoundary(run.input)
        // Writes are complete. Do not keep the apply lease indefinitely if
        // a resource threshold prevents the optional post-check from starting.
        const cases = await checkSlot(
          join(attemptRoot(this.store,run.attemptId), 'post-' + r.id),
          p.final,
          p.tests,
          new AbortController().signal,
          undefined,
          mode,
          this.store,
          hash,
          {...checkCaller(run),admissionMs:30_000},
        )
        await this.guard(r, p)
        const report = compareChecks(p.review.check.candidate, cases)
        r.postTest = report.status
        const at = iso()
        this.store.save('post', r.id, { report, hash, at })
        r.postEvidence = { location: 'isolated_copy', input: 'unchanged', at, hash, reason: report.reason }
      } catch (error) {
        r.postTest = 'unverified'
        const code = reason(error)
        const changed = [
          'STALE_INPUT',
          'REPOSITORY_CHANGED',
          'DISK_CHANGED',
          'UNSAFE_FILE_ATTRIBUTES',
        ].includes(code)
        r.postEvidence = {
          location: 'isolated_copy',
          input: changed ? 'changed' : 'unconfirmed',
          at: iso(),
          hash,
          reason: code,
        }
      }
      this.record(r, 'post_test_' + r.postTest, true)
    }
    this.registry.release(r.id, r.epoch)
    return publicReceipt(r)
  }
  async apply(key: string, runId: string, body: Approval, parent?:GroupLease) {
    originalWrites()
    const { stateVersion, ...choice } = body
    const decision = hashBody([runId, 'apply', choice])
    if(!this.store.receipt(key)&&!this.store.get(runId).receiptId)
      await guardOrigin(this.store,this.store.get(runId))
    if (parent) this.writes.guard(parent.id)
    let fresh: Journal | undefined
    let existing: string | undefined
    let reserved: { id: string; epoch: string } | undefined
    try {
      const { receipt } = this.store.claim(key, 'apply', runId, body, () => {
        const run = this.store.get(runId)
        if (run.input.scope !== 'applicable') throw new Problem(403, 'PROPOSAL_ONLY')
        if(m7)isolateProject(run.input.dir)
        const queued=this.store.find<{ status: string }>('pending-turn', runId)?.status==='queued'
        const permission=m7?approvalDecision(run,body,decision,queued,policy()):undefined
        if (m7 ? permission==='link' : run.decisionHash === decision && run.receiptId) {
          existing = run.receiptId
          return run
        }
        const review = run.review
        if (!m7 && (
          !review ||
          run.state !== 'waiting_approval' ||
          queued ||
          run.stateVersion !== stateVersion ||
          run.decisionHash ||
          review.generation !== body.generation ||
          review.reviewHash !== body.reviewHash ||
          review.acceptExisting !== body.acceptExisting ||
          Date.now() >= Date.parse(review.expiresAt) ||
          review.policyHash !== policy()
        ))
          fail('STALE_APPROVAL')
        const p = readPrepared(this.store, run)
        beforeApply(this.store,run.id,p.review.reviewHash,p.review.changed)
        requireWriteSpace(this.store, this.registry.dir, p.root, [codeWriteCost(p)])
        const id = randomUUID()
        const epoch = this.registry.reserve(p.root, id,parent)
        reserved = { id, epoch }
        fresh = newReceipt(run, p, body, decision, id, epoch)
        fresh.request = key
        fresh.applyRequest = key
        return this.persist(fresh, 'backup_preparing', { decisionHash: decision })
      })
      if (!fresh) {
        if ((receipt.result as ReceiptView)?.state) return receipt.result as ReceiptView
        const id =
          existing ??
          (receipt.result as { id?: string })?.id ??
          this.store.keys('receipt').find((id) => this.journal(id).decision === decision)
        if (!id) fail('REQUEST_UNCONFIRMED')
        if (existing) this.store.finishExport(key, 'linked', { id })
        return this.originalApply(id)
      }
    } catch (err) {
      if (reserved && !this.store.keys('receipt').includes(reserved.id))
        this.registry.release(reserved.id, reserved.epoch)
      throw err
    }
    const r = fresh
    this.busy.add(r.id)
    this.writes.begin(r.id, key, 'apply', parent?.id)
    try {
      this.registry.remember(r)
      this.boundary?.('preparing', r.id)
      return await this.perform(r, readPrepared(this.store, this.store.get(runId)))
    } finally {
      this.writes.end(r.id)
      this.busy.delete(r.id)
    }
  }
  async observe(id: string, scope: 'all' | 'remaining' = 'all') {
    const r = this.journal(id)
    const operations = scope === 'all' ? r.operations :
      r.operations.filter(o => r.groups.some(g => g.id === o.group && !g.restored))
    const actual = []
    const files = await Promise.all(operations.map((o) => readDisk(r.root, o.before.path)))
    let captured = files
    if (operations.some((o) => o.before.attributes !== undefined)) {
      try {
        captured = await preflight(r.root, files)
      } catch {
        // Keep an externally changed attribute outside the automatic restore
        // set, without hiding the rest of the receipt from the owner.
        captured = []
        for (const file of files) {
          try {
            captured.push((await preflight(r.root, [file]))[0])
          } catch {
            captured.push(file)
          }
        }
      }
    }
    for (const [index, o] of operations.entries()) {
      const f = captured[index]
      const matches = sameRecord(f, expected(o))
      actual.push({
        path: f.path,
        identity: f.identity,
        expectedIdentity: expected(o).identity,
        expectedAttributes: expected(o).attributes,
        observedAttributes: f.attributes,
        matches,
        plannedEffect: !!o.intent && o.intent.planned.content !== null && sameRecord(f, o.intent.planned),
        group: o.group,
        content: !matches && f.content !== null && !looksSecret(f.content) ? f.content : undefined,
      })
    }
    return {
      receipt: publicReceipt(r),
      actual,
      observation: hashBody([id, r.version, actual, captured.map((f) => f.attributes)]),
    }
  }
  async restore(
    key: string,
    id: string,
    action: 'undo' | 'recover' | 'confirm-kept',
    body: { version: number; groups?: string[]; observation?: string },
    parent?:GroupLease,
  ) {
    originalWrites()
    const replay = () => {
      const old = this.store.receipt(key)
      if (!old) return
      if (old.action !== action || old.target !== id || old.bodyHash !== hashBody(body))
        fail('REQUEST_KEY_CONFLICT')
      return (old.result as ReceiptView | undefined) ?? this.receipt(id)
    }
    const prior = replay()
    if (prior) return prior
    const r = this.journal(id)
    originalWrites(r.root)
    if (r.version !== body.version) fail('STALE_RECEIPT')
    if (this.busy.has(id)) throw new Problem(423, 'WORKSPACE_LOCKED')
    if (parent) this.writes.guard(parent.id)
    this.busy.add(id)
    let reserved = false,
      committed = false
    try {
      if (action !== 'confirm-kept') this.writes.begin(id, key, action, parent?.id)
      if (action === 'undo') {
        const left = r.groups.filter((g) => !g.restored).map((g) => g.id)
        const selected = m7 ? await restoreDecision(r,action,body) : body.groups ?? left
        if(!m7&&r.backupExpiredAt) fail('BACKUP_EXPIRED')
        if (!m7&&!['applied', 'partially_undone'].includes(r.state)) fail('UNDO_NOT_AVAILABLE')
        if (!m7 && (
          !selected.length ||
          new Set(selected).size !== selected.length ||
          selected.some((g) => !left.includes(g))
        ))
          fail('INVALID_GROUP')
        r.epoch = this.registry.reserve(r.root, id,parent)
        reserved = true
        r.direction = 'undo'
        r.selected = selected
        r.round++
        r.lastProgress = iso()
        r.total = remaining(r).length
        r.completed = 0
        await this.backupData(r)
        await this.guard(r, undefined, true)
        await preflight(r.root, remaining(r).map(expected))
        this.space(r, false)
      } else {
        if (r.state !== 'partial') fail('RECOVERY_NOT_REQUIRED')
        this.assertOwner(r)
        const observed=(await this.observe(id)).observation
        if(m7)await restoreDecision(r,action,body,observed)
        else if (observed !== body.observation) fail('STALE_OBSERVATION')
        this.assertOwner(r)
        if (r.direction === 'apply') r.direction = 'rollback'
      }
      this.writes.guard(id)
      const { fresh } = this.store.claim(key, action, id, body, () => {
        if (this.journal(id).version !== body.version) fail('STALE_RECEIPT')
        r.state = action === 'confirm-kept' ? 'recovered_with_changes' : 'undoing'
        delete r.writeStop
        r.problem = action === 'recover' ? 'RESUMING' : undefined
        r.version++
        r.lastProgress = iso()
        updateProgress(r)
        this.store.save('round', id + ':' + r.round + ':' + r.version, {
          action,
          body,
          selected: r.selected,
          direction: r.direction,
        })
        if (action === 'confirm-kept') {
          const updated = this.persist(r, 'confirm-kept_accepted')
          return { id: updated.id, actionResult: publicReceipt(r), actionStatus: 'recovered_with_changes' as const }
        }
        r.request = key
        return this.persist(r, action + '_accepted')
      })
      if (!fresh) return replay()!
      committed = true
      this.appliedWatches.get(id)?.()
      this.registry.remember(r)
      this.boundary?.('restore_claimed', r.id)
      let result: ReceiptView
      if (action === 'confirm-kept') {
        this.registry.release(r.id, r.epoch)
        result = publicReceipt(r)
      } else {
        try {
          result = await this.reverse(r)
        } catch (e) {
          result = this.hold(r, e)
        }
      }
      return result
    } finally {
      this.writes.end(id)
      if (reserved && !committed) this.registry.release(r.id, r.epoch)
      this.busy.delete(id)
    }
  }
}

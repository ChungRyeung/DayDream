import {guardOrigin} from './origin.ts'
import { attemptRoot } from './attempt-space.ts'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, readFile, writeFile, lstat, statfs } from 'node:fs/promises'
import {
  Problem,
  type Approval,
  type Run,
  type ReceiptView,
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
import { checkSlot, compareChecks, requireCheckBoundary } from './checks.ts'
import { suiteHash } from './verify.ts'
import type { Store } from './store.ts'
import { checkedDirectory, checkMoveNames } from './workspace.ts'
import { beforeApply, afterEffect } from './lifecycle.ts'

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
type Journal = ReceiptView & {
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
  return [e.code, e.message].find((x) => x && /^[A-Z][A-Z0-9_]{1,64}$/.test(x)) ?? 'EFFECT_UNCONFIRMED'
}
function fail(text: string): never {
  throw new Problem(409, text)
}
function publicReceipt(r: Journal): ReceiptView {
  const { root, epoch, operations, repository, paths, approval, decision, ...safe } = r
  if(safe.backupExpiredAt)delete safe.backupHash
  return safe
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
function backupEntry(o: Op) {
  return {
    group: o.group,
    ...o.before,
    present: o.before.content !== null,
    hash: o.before.content === null ? null : sha(o.before.content),
    after: {
      present: o.content !== null,
      hash: o.content === null ? null : sha(o.content),
      attributes: o.attributes,
    },
  }
}
function remaining(r: Journal) {
  return r.operations.filter((o) => r.selected.includes(o.group) && !o.restored)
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
  busy = new Set<string>()
  // Tests can stop at a durable boundary without exposing fault injection in the API.
  boundary?: (phase: string, id: string) => void
  constructor(store: Store, registry: Ownership) {
    this.store = store
    this.registry = registry
    if(!store.recoveryOnly) this.reconcile()
  }
  // An offline reader never creates a missing ownership marker, processes
  // unrelated receipts or upgrades locks when its authority is unclear.
  async recoverOffline(id:string, keep:boolean, confirm?:string) {
    if(!this.store.recoveryOnly)fail('DATABASE_RECOVERY_ONLY')
    const r=this.journal(id)
    if (!incomplete(r.state))fail('RECOVERY_NOT_REQUIRED')
    this.assertOwner(r)
    const before=await this.observe(id)
    const action=keep?'confirm-kept':'recover'
    const digest=hashBody([this.store.profileId,action,id,r.epoch,before.observation])
    if (!confirm) return {...before,action,confirm:digest}
    if(confirm!==digest)fail('STALE_CONFIRMATION')
    if(r.state==='preparing'&&!r.operations.some(o=>o.intent||o.applied)) {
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
    return publicReceipt(this.journal(id))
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
  private record(r: Journal, phase: string, step = false) {
    if (step) r.lastProgress = iso()
    r.version++
    r.pendingPaths = remaining(r)
      .filter((o) => (r.direction === 'apply' ? !o.applied : !!o.applied || !!o.intent))
      .map((o) => o.before.path)
    r.completed = r.total - r.pendingPaths.length
    this.store.tx(() => this.persist(r, phase))
    this.registry.remember(r)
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
        const file = this.store.find<{state:string; epoch:string}>('file-receipt', m.receipt)
        if (file && ['pending','partial'].includes(file.state)) {
          if (file.epoch !== m.epoch) throw new Problem(423,'LOCK_EPOCH_MISMATCH')
          continue
        }
      }
      if (!ids.includes(m.receipt) || !incomplete(this.journal(m.receipt).state))
        this.registry.release(m.receipt, m.epoch)
    }
    for (const id of this.store.keys('file-receipt')) {
      const file = this.store.read<{id:string; state:string; version:number; problem?:string}>('file-receipt', id)
      if (!['pending','partial'].includes(file.state)) continue
      if (!markers.some(m => m.receipt === id)) throw new Problem(423, 'OWNERSHIP_UNCONFIRMED')
      if (file.state === 'pending') {
        file.state = 'partial'
        file.problem = 'INTERRUPTED'
        file.version++
        this.store.tx(() => this.store.save('file-receipt', id, file))
        this.registry.remember(file)
      }
    }
    for (const id of ids) {
      const r = this.journal(id)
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
      if (r.state === 'preparing' && !r.operations.some((o) => o.intent || o.applied)) {
        r.state = 'aborted_before_write'
        r.problem = 'INTERRUPTED_BEFORE_WRITE'
        this.record(r, 'aborted_before_write')
        this.registry.release(id, r.epoch)
      } else {
        r.state = 'partial'
        r.problem = 'RECOVERY_REQUIRED'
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
    this.assertOwner(r, reserving)
    await checkMoveNames(
      r.root,
      r.operations.filter((o) => o.before.content === null || o.content === null).map((o) => o.before.path),
    )
    if ((await repositoryIdentity(r.root, r.paths)) !== r.repository) fail('REPOSITORY_CHANGED')
  }
  private async guard(r: Journal, p?: Prepared, reserving = false) {
    if (Date.now() - Date.parse(r.lastProgress) > 60_000) fail('NO_PROGRESS')
    await this.repository(r, reserving)
    if (p) {
      if (p.review.policyHash !== policy()) fail('POLICY_CHANGED')
      const expectedFiles = p.ours.map((f) => {
        const o = r.operations.find((x) => x.before.path === f.path)
        return o ? expected(o) : f
      })
      await checkDisk(r.root, expectedFiles, r.repository)
      await guardOrigin(this.store,this.store.get(r.runId))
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
    await writeFile(this.file(r), data, { flag: 'wx', flush: true, mode: 0o600 })
    r.backupHash = sha(data)
    await this.backupData(r)
  }
  async backupData(r: Journal) {
    if (r.backupExpiredAt) fail('BACKUP_EXPIRED')
    if (!r.backupHash) fail('NO_BACKUP')
    await checkedDirectory(join(this.store.dir, 'backups'))
    const stat = await lstat(this.file(r))
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) fail('BACKUP_CHANGED')
    const data = await readFile(this.file(r), 'utf8')
    if (sha(data) !== r.backupHash) fail('BACKUP_CHANGED')
    const parsed = JSON.parse(data)
    if (
      parsed.receiptId !== r.id ||
      parsed.reviewHash !== r.reviewHash ||
      parsed.files.length !== r.operations.length ||
      (parsed.format !== 1 && parsed.format !== 2) ||
      (parsed.format === 2 &&
        (parsed.repository !== r.repository ||
          hashBody(parsed.groups) !== hashBody(r.groups.map(({ id, paths }) => ({ id, paths }))) ||
          hashBody(parsed.files) !== hashBody(r.operations.map(backupEntry)))) ||
      r.operations.some((op, i) => !sameDisk(op.before, parsed.files[i]))
    )
      fail('BACKUP_CHANGED')
    return data
  }
  private async change(r: Journal, o: Op, p?: Prepared) {
    const before = expected(o)
    const guard = async () => {
      await this.guard(r, p)
    }
    const changed = await replaceDisk(
      r.root,
      before,
      p ? o.content : o.before.content,
      guard,
      (planned) => {
        this.assertOwner(r)
        o.intent = { id: randomUUID(), direction: r.direction, round: r.round, planned, before, at: iso() }
        this.record(r, 'write_intent')
      },
      () => {
        r.attempts++
      },
      p ? o.attributes : o.before.attributes,
    )
    this.boundary?.('after_os_write', r.id)
    if (!o.intent || !sameRecord(changed, o.intent.planned)) fail('EFFECT_UNKNOWN')
    if (p) o.applied = changed
    else o.restored = changed
    this.confirm(r, o)
  }
  private confirm(r: Journal, op: Op) {
    const intent = op.intent!
    const effect = { ...intent, verifiedAt: iso(), receipt: r.id }
    this.store.save('effect', intent.id, effect)
    op.intent = undefined
    this.record(r, 'effect_confirmed', true)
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
        if (sameRecord(f, intent.before)) {
          op.intent = undefined
          this.record(r, 'unchanged_effect')
        } else if (intent.planned.content !== null && sameRecord(f, intent.planned)) {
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
    r.state = 'partial'
    r.problem = reason(err)
    this.record(r, 'recovery_required')
    return publicReceipt(r)
  }
  private async reverse(r: Journal) {
    await this.repository(r)
    await this.backupData(r)
    r.blocked = []
    await this.resolveIntents(r)
    // A newly requested Undo preflights every group. During recovery only,
    // isolate subsequent editor saves, keeping both ends of a move together.
    if (r.direction === 'rollback' || r.problem === 'RESUMING') {
      for (const group of pendingReverseGroups(r)) {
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
    await probeRestoration(
      r.root,
      remaining(r)
        .filter((o) => o.applied && !r.blocked!.includes(o.group) && o.before.content !== null)
        .map((o) => o.before),
    )
    const restoredNow: DiskFile[] = []
    for (const op of [...remaining(r)].reverse()) {
      if (op.applied && !r.blocked.includes(op.group)) {
        await this.change(r, op)
        restoredNow.push(op.restored!)
      }
    }
    await this.repository(r)
    await preflight(r.root, restoredNow)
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
      await assertProjectEnvironment(this.store,this.store.get(r.runId))
      await preflight(
        r.root,
        r.operations.map((op) => op.before),
      )
      await this.backup(r)
      this.boundary?.('backup_verified', r.id)
      await this.guard(r, p)
      await assertProjectEnvironment(this.store,this.store.get(r.runId))
      r.state = 'pending'
      this.record(r, 'pending', true)
      // An aborted proof transaction exercises every destination and backup
      // shape, including ACL inheritance, before the first file is changed.
      await probeRestoration(
        r.root,
        r.operations.flatMap((o) => [
          ...(o.before.content !== null ? [o.before] : []),
          ...(o.content !== null ? [{ path: o.before.path, attributes: o.attributes }] : []),
        ]),
      )
      for (const op of r.operations) await this.change(r, op, p)
      await this.guard(r, p)
    } catch (e) {
      r.problem = reason(e)
      if (r.state === 'preparing') return this.finish(r, 'aborted_before_write')
      if (!r.operations.some((o) => o.applied || o.intent)) return this.finish(r, 'aborted_before_write')
      if (['EFFECT_UNKNOWN', 'JOB_UNKNOWN', 'EFFECT_TIMEOUT', 'EFFECT_UNCONFIRMED'].includes(r.problem))
        return this.hold(r, e)
      try {
        r.direction = 'rollback'
        this.record(r, 'rolling_back', true)
        return await this.reverse(r)
      } catch (err) {
        return this.hold(r, err)
      }
    }
    r.state = 'applied'
    if (r.approval.postTest) {
      r.postTest = 'running'
      r.postEvidence = { location: 'isolated_copy', input: 'unconfirmed', at: iso() }
    }
    this.record(r, 'applied', true)
    if (r.approval.postTest) {
      let hash: string | undefined
      try {
        await this.guard(r, p)
        hash = suiteHash(p.final, p.tests)
        const mode = requireCheckBoundary(this.store.get(r.runId).input)
        const cases = await checkSlot(
          join(attemptRoot(this.store,this.store.get(r.runId).attemptId), 'post-' + r.id),
          p.final,
          p.tests,
          new AbortController().signal,
          undefined,
          mode,
          this.store,
          hash,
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
    const { stateVersion, ...choice } = body
    const decision = hashBody([runId, 'apply', choice])
    if(!this.store.receipt(key)&&!this.store.get(runId).receiptId)
      await guardOrigin(this.store,this.store.get(runId))
    let fresh: Journal | undefined
    let existing: string | undefined
    let reserved: { id: string; epoch: string } | undefined
    try {
      const { receipt } = this.store.claim(key, 'apply', runId, body, () => {
        const run = this.store.get(runId)
        if (run.input.scope !== 'applicable') throw new Problem(403, 'PROPOSAL_ONLY')
        if (run.decisionHash === decision && run.receiptId) {
          existing = run.receiptId
          return run
        }
        const review = run.review
        if (
          !review ||
          run.state !== 'waiting_approval' ||
          this.store.find<{ status: string }>('pending-turn', runId)?.status === 'queued' ||
          run.stateVersion !== stateVersion ||
          run.decisionHash ||
          review.generation !== body.generation ||
          review.reviewHash !== body.reviewHash ||
          review.acceptExisting !== body.acceptExisting ||
          Date.now() >= Date.parse(review.expiresAt) ||
          review.policyHash !== policy()
        )
          fail('STALE_APPROVAL')
        const p = readPrepared(this.store, run)
        beforeApply(this.store,run.id,p.review.reviewHash,p.review.changed)
        const id = randomUUID()
        const epoch = this.registry.reserve(p.root, id,parent)
        reserved = { id, epoch }
        fresh = newReceipt(run, p, body, decision, id, epoch)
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
        return this.receipt(id)
      }
    } catch (err) {
      if (reserved && !this.store.keys('receipt').includes(reserved.id))
        this.registry.release(reserved.id, reserved.epoch)
      throw err
    }
    const r = fresh
    this.busy.add(r.id)
    try {
      this.registry.remember(r)
      this.boundary?.('preparing', r.id)
      const result = await this.perform(r, readPrepared(this.store, this.store.get(runId)))
      this.store.finishExport(key, result.state, result)
      return result
    } finally {
      this.busy.delete(r.id)
    }
  }
  async observe(id: string) {
    const r = this.journal(id)
    const actual = []
    const files = await Promise.all(r.operations.map((o) => readDisk(r.root, o.before.path)))
    let captured = files
    if (r.operations.some((o) => o.before.attributes !== undefined)) {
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
    for (const [index, o] of r.operations.entries()) {
      const f = captured[index]
      const matches = sameRecord(f, expected(o))
      actual.push({
        path: f.path,
        identity: f.identity,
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
    if (r.version !== body.version) fail('STALE_RECEIPT')
    if (this.busy.has(id)) throw new Problem(423, 'WORKSPACE_LOCKED')
    this.busy.add(id)
    let reserved = false,
      committed = false
    try {
      if (action === 'undo') {
        if(r.backupExpiredAt) fail('BACKUP_EXPIRED')
        if (!['applied', 'partially_undone'].includes(r.state)) fail('UNDO_NOT_AVAILABLE')
        const left = r.groups.filter((g) => !g.restored).map((g) => g.id)
        const selected = body.groups ?? left
        if (
          !selected.length ||
          new Set(selected).size !== selected.length ||
          selected.some((g) => !left.includes(g))
        )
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
      } else {
        if (r.state !== 'partial') fail('RECOVERY_NOT_REQUIRED')
        this.assertOwner(r)
        if ((await this.observe(id)).observation !== body.observation) fail('STALE_OBSERVATION')
        if (r.direction === 'apply') r.direction = 'rollback'
      }
      const { fresh } = this.store.claim(key, action, id, body, () => {
        if (this.journal(id).version !== body.version) fail('STALE_RECEIPT')
        r.state = action === 'confirm-kept' ? 'recovered_with_changes' : 'undoing'
        r.problem = action === 'recover' ? 'RESUMING' : undefined
        r.version++
        r.lastProgress = iso()
        this.store.save('round', id + ':' + r.round + ':' + r.version, {
          action,
          body,
          selected: r.selected,
          direction: r.direction,
        })
        return this.persist(r, action + '_accepted')
      })
      if (!fresh) return replay()!
      committed = true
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
      this.store.finishExport(key, result.state, result)
      return result
    } finally {
      if (reserved && !committed) this.registry.release(r.id, r.epoch)
      this.busy.delete(id)
    }
  }
}

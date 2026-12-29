import { DatabaseSync } from 'node:sqlite'
import { existsSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  active,
  Problem,
  type Run,
  type RunInput,
  type ReceiptView,
  type Event,
  type messageInput,
} from '../shared/contracts.ts'
import { requiresLocalInference, requireLocalInput } from './provider-policy.ts'
import { hashBody, sha } from '../shared/local.ts'

import { schema, magic, checkVersion, additions, readerProtection } from './database.ts'
import { assertTransferredFiles,openTransfers } from './transition.ts'
import { m7, m9, requireM7Profile } from './rust-host.ts'
import {reconcileCutover,requireProfileEngine} from './native-cutover.ts'
import { inspectProfile, storageDb, type StorageInventory } from './rust-storage.ts'
const now = () => new Date().toISOString()
type Receipt = {
  key: string
  action: string
  target: string
  bodyHash: string
  runId: string
  status: string
  result?: unknown
}
export type NextTurn = {
  key: string
  body: ReturnType<typeof messageInput.parse>
  sequence: number
  submittedAt: string
  recipient: string
}
type Pending = { status: string; key: string; revision: number; items?: NextTurn[] }

export class Store {
  db!: DatabaseSync
  lock: DatabaseSync
  dir: string
  profileId: string
  private rollbackActions?: (() => void)[]
  private commitActions?: (() => void)[]
  readonly recoveryOnly:boolean
  readonly inventory?:StorageInventory
  constructor(dir: string, recoveryOnly = false) {
    requireProfileEngine(dir)
    const owner=m9?requireM7Profile(dir):undefined
    this.recoveryOnly=recoveryOnly
    this.dir = dir
    const file = join(dir, 'canvas.sqlite')
    const marker = join(dir, 'profile.v1')
    const instance=join(dir,'instance.sqlite')
    // Even the instance lock must not be created in an incompatible profile.
    if(m7){
      const names=readdirSync(dir)
      if(names.some(n=>/^profile\.v\d+/i.test(n)&&!['profile.v1','profile.v2'].includes(n)))
        throw new Problem(503,'M7_PROFILE_PRESERVE')
      if(!existsSync(file)&&names.some(n=>/^(profile\.v[12]|canvas\.sqlite-(?:wal|shm|journal)|attempts|outbox)$/i.test(n)))
        throw new Problem(503,'DATABASE_MISSING')
      if(existsSync(file)&&!existsSync(instance))inspectProfile(dir)
    }
    this.lock = m7 ? storageDb(instance,'instance') : new DatabaseSync(instance)
    try {
      this.lock.exec('BEGIN EXCLUSIVE')
      requireProfileEngine(dir)
      if(m9&&(requireM7Profile(dir)!==owner||!existsSync(file)||
        readFileSync(join(dir,'profile.v2'),'utf8')!==owner))throw new Problem(503,'M9_CUTOVER_REQUIRED')
      if(openTransfers(dir).length)throw new Problem(503,'DATABASE_RECOVERY_ONLY')
      if(recoveryOnly && (!existsSync(file)||!existsSync(join(dir,'profile.v2'))))
        throw new Problem(503,'RECOVERY_READER_REQUIRED')
      if (
        !existsSync(file) &&
        [
          marker,
          join(dir, 'profile.v2'),
          file + '-wal',
          file + '-shm',
          join(dir, 'attempts'),
          join(dir, 'outbox'),
        ].some((p) => existsSync(p))
      )
        throw new Problem(503, 'DATABASE_MISSING')
      const fresh = !existsSync(file)
      if (!fresh) {
        if(m7)this.inventory=inspectProfile(dir,recoveryOnly?undefined:db=>assertTransferredFiles(dir,db))
        else checkVersion(dir)
      }
      this.db = m7 ? storageDb(file,fresh?'create':'canvas') : new DatabaseSync(file)
      if(!fresh&&!recoveryOnly&&!m7)assertTransferredFiles(dir,this.db)
      if(!m7)this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;`)
      if (fresh) {
        if(!m7)this.db.exec(`BEGIN;
          CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS events(globalId INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT REFERENCES runs(id),
            seq INTEGER, data TEXT NOT NULL, UNIQUE(runId,seq));
          CREATE TABLE IF NOT EXISTS requests(owner TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(owner,key));
          CREATE TABLE IF NOT EXISTS patches(runId TEXT PRIMARY KEY REFERENCES runs(id), patch TEXT NOT NULL);
          ${additions}
          PRAGMA application_id=${magic}; PRAGMA user_version=${schema}; COMMIT;`)
        writeFileSync(marker, 'ac-v2\n', { flag: 'wx', flush:true })
      }
      this.profileId = String(this.db.prepare('SELECT id FROM profile').get()?.id ?? '')
      if (!this.profileId) throw new Problem(503, 'INVALID_PROFILE')
      if (m7&&!fresh&&!existsSync(join(dir,'profile.v2')))throw new Problem(503,'M7_PROFILE_PRESERVE')
      if (!existsSync(join(dir, 'profile.v2')))
        writeFileSync(join(dir, 'profile.v2'), this.profileId, { flag: 'wx', flush: true })
      if (readFileSync(join(dir, 'profile.v2'), 'utf8') !== this.profileId)
        throw new Problem(503, 'PROFILE_MISMATCH')
      const reader=this.find<{protection:number}>('profile-compatibility','reader')
      if (reader && (!Number.isSafeInteger(reader.protection) || reader.protection<1 ||
          reader.protection>readerProtection)) throw new Problem(503,'RECOVERY_READER_REQUIRED')
      if (recoveryOnly) return
      if(m9)reconcileCutover(this)
      // No model request or pending permission is replayed across restarts.
      this.tx(() => {
        if (!reader || reader.protection<readerProtection)
          this.save('profile-compatibility','reader',{protection:readerProtection})
        for (const key of this.keys('pending-turn')) this.stopQueue(key, 'blocked', 'DAEMON_RESTARTED')
        for (const r of this.list()) {
          // Older builds cleared input.goal but retained its duplicate in
          // hostPlans[].request. Keep the context/receipt fingerprints.
          if (r.sessionState==='deleted' && r.hostPlans && !active.includes(r.state)) {
            this.write({...r,hostPlans:undefined,stateVersion:r.stateVersion+1,latestCursor:r.latestCursor+1},true)
          }
          if (active.includes(r.state)) {
            this.step(r.id, {
              delivery:
                r.delivery === 'dispatching' || r.delivery === 'accepted'
                  ? 'unknown'
                  : r.delivery === 'queued'
                    ? 'blocked'
                    : r.delivery,
              state: 'unknown',
              phase: 'interrupted',
              reason: 'DAEMON_RESTARTED',
            })
          }
        }
      })
    } catch (err) {
      try{this.db?.close()}finally{this.lock.close()}
      throw err
    }
  }
  find<T>(kind: string, key: string): T | undefined {
    if (!this.db.prepare('SELECT 1 FROM objects WHERE kind=? AND key=?').get(kind, key)) return
    return this.read<T>(kind, key)
  }
  save(kind: string, key: string, data: unknown) {
    const raw = JSON.stringify(data)
    this.db
      .prepare(
        'INSERT INTO objects VALUES (?,?,?,?) ON CONFLICT(kind,key) DO UPDATE SET data=excluded.data,digest=excluded.digest',
      )
      .run(kind, key, raw, sha(raw))
  }
  read<T>(kind: string, key: string): T {
    const row = this.db.prepare('SELECT data,digest FROM objects WHERE kind=? AND key=?').get(kind, key)
    if (!row) throw new Problem(404, 'RECORD_NOT_FOUND')
    if (sha(String(row.data)) !== row.digest) throw new Problem(503, 'DAMAGED_RECORD')
    return JSON.parse(String(row.data))
  }
  keys(kind: string) {
    return this.db
      .prepare('SELECT key FROM objects WHERE kind=?')
      .all(kind)
      .map((row) => String(row.key))
  }
  updateTeam(
    id: string,
    update: Pick<Run, 'team' | 'state' | 'phase'> &
      Partial<Pick<Run, 'review' | 'decisionHash' | 'reason' | 'rejection' | 'manualSelection' | 'supersededBy'>>,
  ) {
    const r = this.get(id)
    if (!r.team) throw new Problem(409, 'TEAM_REQUIRED')
    return this.write({ ...r, ...update, stateVersion: r.stateVersion + 1, latestCursor: r.latestCursor + 1 },false,r)
  }
  // Session lifecycle never owns code, recovery backups, receipt authority
  // or usage evidence. Publish a normal state event for every affected turn.
  updateSessionTurn(id:string, sessionId:string, state:NonNullable<Run['sessionState']>) {
    const r=this.get(id)
    if(!this.db.isTransaction || r.hostSessionId!==sessionId || r.team || r.input.automation ||
       active.includes(r.state) || this.pending(id) || r.delivery==='unknown' ||
       ['waiting_approval','review_blocked','applying','recovery_required','reject_pending','unknown'].includes(r.state))
      throw new Problem(409,'TURN_BUSY')
    const deleting=state==='deleted'
    if(deleting){
      if(r.sessionState!=='archived') throw new Problem(409,'SESSION_ARCHIVE_REQUIRED')
      this.db.prepare("DELETE FROM objects WHERE key=? AND kind IN ('native-binding','session-checkpoints','pending-turn','local-turns','tool-reports')").run(id)
    }
    return this.write({
      ...r,
      ...(deleting?{
        input:{...r.input,goal:'[삭제한 대화]'},
        summary:undefined, question:undefined, questionExpiresAt:undefined, questionId:undefined,
          sessionId:undefined, plan:undefined, hostPlans:undefined, checkpointId:undefined,
      }:{}),
      sessionState:state,stateVersion:r.stateVersion+1,latestCursor:r.latestCursor+1,
    },true)
  }
  revise(id: string, update: Partial<Run>) {
    const r = this.get(id)
    if (r.input.scope !== 'applicable') throw new Problem(403, 'PROPOSAL_ONLY')
    return this.write({
      ...r,
      ...update,
      id,
      stateVersion: r.stateVersion + 1,
      latestCursor: r.latestCursor + 1,
    },false,r)
  }
  close() {
    try{this.db.close()}finally{this.lock.close()}
  }
  // Synchronous compensation for a filesystem publication inside a claim.
  onRollback(action: () => void) {
    if (!this.rollbackActions) throw new Error('TRANSACTION_REQUIRED')
    this.rollbackActions.push(action)
  }
  // Used only for cleanup that would destroy evidence needed on rollback.
  onCommit(action: () => void) {
    if (!this.commitActions) throw new Error('TRANSACTION_REQUIRED')
    this.commitActions.push(action)
  }
  tx<T>(fn: () => T): T {
    if(m7&&fn.constructor.name==='AsyncFunction')throw new Problem(409,'SYNC_TRANSACTION_REQUIRED')
    this.db.exec('BEGIN IMMEDIATE')
    const actions: (() => void)[] = []
    const cleanup: (() => void)[] = []
    this.rollbackActions = actions
    this.commitActions = cleanup
    try {
      const result = fn()
      if(m7 && result && typeof (result as {then?:unknown}).then==='function')
        throw new Problem(409,'SYNC_TRANSACTION_REQUIRED')
      this.db.exec('COMMIT')
      for (const action of cleanup) {
        try {
          action()
        } catch {
          // A retained temporary file does not invalidate a durable commit.
        }
      }
      return result
    } catch (err) {
      // An interrupted reply may have followed a durable COMMIT. Never undo a
      // filesystem publication on a guess, even when the connection was lost.
      if (m7 && err instanceof Problem && err.message==='M7_STORAGE_UNKNOWN')throw err
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      for (const action of actions.reverse()) {
        try {
          action()
        } catch {
          // Keep the original failure; never delete an unconfirmed path.
        }
      }
      // SQLITE_FULL can roll back a transaction itself. Preserve the reason
      // after compensations, without returning database paths to clients.
      const sqlite = err as { code?: string; errcode?: number }
      if (sqlite?.code === 'ERR_SQLITE_ERROR' && ((sqlite.errcode ?? 0) & 255) === 13)
        throw new Problem(507, 'PROFILE_NO_SPACE')
      throw err
    } finally {
      this.rollbackActions = undefined
      this.commitActions = undefined
    }
  }
  get(id: string): Run {
    const row = this.db.prepare('SELECT data FROM runs WHERE id=?').get(id)
    if (!row) throw new Problem(404, 'RUN_NOT_FOUND')
    return JSON.parse(String(row.data))
  }
  list(): Run[] {
    const rows=this.db.prepare('SELECT data FROM runs ORDER BY rowid DESC')
    return Array.from(m7?rows.iterate():rows.all(),r=>JSON.parse(String(r.data)))
  }
  // Checkpoints reference the protected source records and artifacts. They never
  // copy prompts, file bodies, tool logs or provider credentials into events.
  checkpoint(run: Run, cause: string, pointId?: string) {
    if (!run.hostSessionId) return
    const records = this.find<unknown[]>('session-checkpoints', run.id) ?? []
    const failure = run.check.candidate?.find((t) => t.status === 'failed')
    records.push({
      cause,
      ...(pointId ? {pointId} : {}),
      sessionId: run.hostSessionId,
      runId: run.id,
      lastSeq: run.latestCursor,
      workspaceId: run.attemptId,
      baseId: run.input.expectedHash,
      fileDigestsRef: run.contextHash,
      inputRef: { runId: run.id, goalHash: sha(run.input.goal) },
      summaryRef: run.summary ? sha(run.summary) : undefined,
      artifactRefs: [run.patchHash, run.candidateHash].filter(Boolean),
      unresolved: run.questionId,
      delivery: run.delivery,
      failure:
        run.failurePhase ||
        run.state === 'review_blocked' ||
        run.check.status === 'failed' ||
        run.state === 'unknown'
          ? {
              phase: run.failurePhase ?? run.phase,
              reason: run.reason ?? run.check.reason,
              firstCase: failure && sha(failure.id),
            }
          : undefined,
    })
    this.save('session-checkpoints', run.id, records)
  }
  private write(run: Run, lifecycle=false, previous?:Run) {
    const { id, attemptId, state, phase, stateVersion } = run
    const e:Omit<Event,'globalId'> = { runId: id, attemptId, seq: stateVersion, state, phase, stateVersion, at: now() }
    // A run-level attempt is shared by many concurrent agents. Record the
    // actual role transitions in this transaction instead of parsing phase
    // labels (node IDs are user-defined and may share prefixes).
    if (run.team && (previous || stateVersion === 1)) {
      const changes = Object.values(run.team.roles).flatMap(role => {
        const prior = previous?.team?.roles[role.id]
        if (prior && prior.attemptId === role.attemptId && prior.state === role.state &&
            prior.slotState === role.slotState && prior.patchHash === role.patchHash &&
            prior.targetHash === role.targetHash && prior.questionId === role.questionId &&
            prior.reason === role.reason && prior.verdict === role.verdict) return []
        return [{role:role.id, attemptId:role.attemptId, state:role.state}]
      })
      if (changes.length) e.roleUpdates = changes
    }
    run.lastActivityAt = e.at
    if (
      !lifecycle && run.hostSessionId && run.sessionState!=='deleted' &&
      (['response_received', 'patch_collected', 'handoff_collected'].includes(phase) ||
        state.startsWith('waiting_') ||
        ['paused', 'stopped', 'failed', 'unknown', 'proposal_ready', 'review_blocked', 'cancelled'].includes(
          state,
        ))
    ) {
      run.checkpointId = id
      this.checkpoint(run, phase)
    }
    if (run.input.graph) {
      const stage = ['waiting_approval', 'review_blocked', 'reject_pending', 'rejected'].includes(state)
        ? 'Approval'
        : run.receiptId
          ? 'Apply'
          : undefined
      const node = stage && run.input.graph.nodes.find((n) => n.kind === stage)
      if (node) {
        const last = run.trace?.at(-1)
        if (last?.id !== node.id || last.state !== state)
          run.trace = [
            ...(run.trace ?? []),
            { id: node.id, state, at: e.at, detail: phase, hash: run.review?.reviewHash },
          ]
      }
    }
    this.db
      .prepare('INSERT INTO runs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(id, JSON.stringify(run))
    this.db
      .prepare('INSERT INTO events(runId,seq,data) VALUES (?,?,?)')
      .run(id, stateVersion, JSON.stringify(e))
    return run
  }
  create(
    key: string,
    input: RunInput,
    meta: Pick<
      Run,
      | 'hostSessionId'
      | 'parentId'
      | 'turn'
      | 'instructionVersion'
      | 'submissionSequence'
      | 'replacesActive'
      | 'route'
      | 'contextHash'
      | 'delivery'
      | 'team'
      | 'graphHash'
      | 'snapshotHash'
      | 'trace'
    > = {},
  ): Run {
    if (requiresLocalInference(input)) {
      requireLocalInput(input)
      input = { ...input, localInference: true }
    }
    return this.write({
      id: randomUUID(),
      ...meta,
      requestKey: key,
      attemptId: randomUUID(),
      submissionId: randomUUID(),
      input,
      createdAt: now(),
      state: 'queued',
      stateVersion: 1,
      latestCursor: 1,
      phase: 'accepted',
      check: { status: 'unverified' },
    })
  }
  step(id: string, update: Partial<Run>, patch?: string) {
    const curr = this.get(id)
    if (!active.includes(curr.state)) throw new Problem(409, 'RUN_CLOSED')
    if (patch !== undefined) {
      if (sha(patch) !== update.patchHash) throw new Problem(409, 'PATCH_MISMATCH')
      this.db
        .prepare(
          curr.team ? 'INSERT OR REPLACE INTO patches VALUES (?,?)' : 'INSERT INTO patches VALUES (?,?)',
        )
        .run(id, patch)
    }
    return this.write({
      ...curr,
      ...update,
      id,
      stateVersion: curr.stateVersion + 1,
      latestCursor: curr.latestCursor + 1,
    }, false, curr)
  }
  advance(id: string, update: Partial<Run>, patch?: string) {
    return this.tx(() => this.step(id, update, patch))
  }
  // Origin verification finishes after a selection or review may already
  // be visible. A failed check can revoke that review, never a write receipt.
  holdOrigin(id: string, reason: 'REPO_TAMPERED' | 'ORIGIN_REVIEW_REQUIRED') {
    return this.tx(() => {
      const r = this.get(id)
      if (r.receiptId) return r
      return this.write({
        ...r, state: 'failed', phase: 'repo_tampered', reason, review: undefined,
        failurePhase: r.phase, original: 'changed', watchedChanges: true,
        stateVersion: r.stateVersion + 1, latestCursor: r.latestCursor + 1,
      })
    })
  }
  patch(id: string) {
    const row = this.db.prepare('SELECT patch FROM patches WHERE runId=?').get(id)
    if (!row) throw new Problem(404, 'NO_PATCH')
    const patch = String(row.patch)
    if (sha(patch) !== this.get(id).patchHash) throw new Problem(409, 'PATCH_MISMATCH')
    return patch
  }
  eventHighWater() {
    return Number(this.db.prepare('SELECT COALESCE(MAX(globalId),0) AS cursor FROM events').get()!.cursor)
  }
  events(id: string | undefined, after: number): Event[] {
    if (id) this.get(id)
    const rows = id
      ? this.db.prepare('SELECT * FROM events WHERE runId=? AND seq>? ORDER BY seq LIMIT 200').all(id, after)
      : this.db.prepare('SELECT * FROM events WHERE globalId>? ORDER BY globalId LIMIT 200').all(after)
    return rows.map((r) => ({ ...JSON.parse(String(r.data)), globalId: r.globalId }))
  }
  receipt(key: string): Receipt | undefined {
    const row = this.db.prepare("SELECT data FROM requests WHERE owner='pc' AND key=?").get(key)
    return row ? JSON.parse(String(row.data)) : undefined
  }
  private saveReceipt(value: Receipt) {
    this.db
      .prepare(
        "INSERT INTO requests VALUES ('pc',?,?) ON CONFLICT(owner,key) DO UPDATE SET data=excluded.data",
      )
      .run(value.key, JSON.stringify(value))
    return value
  }
  // Only in-process dispatchers can attach a guard to a server-generated key.
  // Recheck authority after all async planning, then commit provenance with the action.
  private claimGuards = new Map<string, { check: () => void; commit: (runId: string) => void }>()
  async withClaimGuard(
    key: string,
    check: () => void,
    commit: (runId: string) => void,
    dispatch: () => Promise<void>,
  ) {
    if (this.claimGuards.has(key)) throw new Problem(409, 'REQUEST_IN_PROGRESS')
    this.claimGuards.set(key, { check, commit })
    try {
      await dispatch()
    } finally {
      this.claimGuards.delete(key)
    }
  }
  // Claim and state transition are one transaction. Only a fresh claim can cause an external action.
  claim(
    key: string,
    action: string,
    target: string,
    body: unknown,
    start: () => Pick<Run, 'id'> & { actionResult?: unknown; actionStatus?: 'recovered_with_changes' },
  ) {
    if(this.recoveryOnly && !['recover','confirm-kept','offline-file-recovery'].includes(action))
      throw new Problem(503,'DATABASE_RECOVERY_ONLY')
    return this.tx(() => {
      const prev = this.receipt(key)
      const bodyHash = hashBody(body)
      if (prev) {
        if (prev.action !== action || prev.target !== target || prev.bodyHash !== bodyHash)
          throw new Problem(409, 'REQUEST_KEY_CONFLICT')
        return { fresh: false, receipt: prev }
      }
      const guard = this.claimGuards.get(key)
      guard?.check()
      const r = start()
      guard?.commit(r.id)
      return {
        fresh: true,
        receipt: this.saveReceipt({
          key,
          action,
          target,
          bodyHash,
          runId: r.id,
          status: action === 'next' ? 'queued' : (r.actionStatus ?? 'accepted'),
          ...(r.actionResult === undefined ? {} : { result: r.actionResult }),
        }),
      }
    })
  }
  pending(parentId: string) {
    const pending = this.find<Pending>('pending-turn', parentId)
    if (pending?.status === 'queued') return pending
  }
  saveQueue(parentId: string, revision: number, items: NextTurn[]) {
    if (!items.length) return
    this.save('pending-turn', parentId, { status: 'queued', key: items[0].key, revision, items })
    // Remaining items move atomically with their parent-to-child handoff.
    for (const { key } of items) {
      const receipt = this.receipt(key)
      if (receipt && receipt.runId !== parentId) this.saveReceipt({ ...receipt, runId: parentId })
    }
  }
  stopQueue(parentId: string, status: 'blocked' | 'cancelled', reason: string) {
    const pending = this.pending(parentId)
    // A queue written by a prior build has only a single key.
    if (pending)
      for (const { key } of pending.items ?? [pending])
        this.finishQueued(parentId, key, status, undefined, reason)
  }
  finishQueued(
    parentId: string,
    key: string,
    status: 'blocked' | 'accepted' | 'cancelled',
    child?: Run,
    reason?: string,
  ) {
    const receipt = this.receipt(key)!
    this.save('pending-turn', parentId, { key, status, runId: child?.id, reason })
    this.saveReceipt({
      ...receipt,
      status,
      runId: child?.id ?? parentId,
      result: { ...((receipt.result ?? {}) as object), parentId, reason },
    })
  }
  finishExport(key: string, status: string, result: unknown) {
    return this.tx(() => this.saveReceipt({ ...this.receipt(key)!, status, result }))
  }
  // An apply, Undo or recovery result must survive the same crash boundary
  // as the journal transition. Never replace a previous request's outcome.
  settleJournal(key: string, snapshot: ReceiptView) {
    if (!this.db.isTransaction) throw new Error('TRANSACTION_REQUIRED')
    const prior = this.receipt(key)
    if (
      !prior || prior.status !== 'accepted' || prior.runId !== snapshot.runId ||
      !['apply', 'undo', 'recover'].includes(prior.action) ||
      prior.target !== (prior.action === 'apply' ? snapshot.runId : snapshot.id)
    ) throw new Problem(409, 'REQUEST_KEY_CONFLICT')
    this.saveReceipt({ ...prior, status: snapshot.state, result: snapshot })
  }
  // Freeze the response in the same transaction as its terminal state.
  // Later recovery / Undo has its own key and cannot replace this snapshot.
  settleFiles(key:string,status:string,snapshot:unknown) {
    if(!this.db.isTransaction)throw new Error('TRANSACTION_REQUIRED')
    const prev=this.receipt(key)
    if(!prev||prev.status!=='accepted'||!['local-files','offline-file-recovery','pc-file-group','pc-group-undo','pc-group-resume','pc-group-stop'].includes(prev.action))
      throw new Problem(409,'REQUEST_KEY_CONFLICT')
    this.saveReceipt({...prev,status,result:{...(prev.result as object),snapshot}})
  }
}

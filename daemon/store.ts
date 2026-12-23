import { DatabaseSync } from 'node:sqlite'
import { existsSync, writeFileSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { active, Problem, type Run, type RunInput, type Event } from '../shared/contracts.ts'
import { requiresLocalInference, requireLocalInput } from './provider-policy.ts'
import { hashBody, sha } from '../shared/local.ts'

import { schema, magic, checkVersion, additions } from './database.ts'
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

export class Store {
  db!: DatabaseSync
  lock: DatabaseSync
  dir: string
  profileId: string
  private rollbackActions?: (() => void)[]
  private commitActions?: (() => void)[]
  constructor(dir: string) {
    this.dir = dir
    const file = join(dir, 'canvas.sqlite')
    const marker = join(dir, 'profile.v1')
    this.lock = new DatabaseSync(join(dir, 'instance.sqlite'))
    try {
      this.lock.exec('BEGIN EXCLUSIVE')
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
      if (!fresh) checkVersion(dir)
      this.db = new DatabaseSync(file)
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;`)
      if (fresh) {
        this.db.exec(`BEGIN;
          CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS events(globalId INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT REFERENCES runs(id),
            seq INTEGER, data TEXT NOT NULL, UNIQUE(runId,seq));
          CREATE TABLE IF NOT EXISTS requests(owner TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(owner,key));
          CREATE TABLE IF NOT EXISTS patches(runId TEXT PRIMARY KEY REFERENCES runs(id), patch TEXT NOT NULL);
          ${additions}
          PRAGMA application_id=${magic}; PRAGMA user_version=${schema}; COMMIT;`)
        writeFileSync(marker, 'ac-v2\n', { flag: 'wx' })
      }
      this.profileId = String(this.db.prepare('SELECT id FROM profile').get()?.id ?? '')
      if (!this.profileId) throw new Problem(503, 'INVALID_PROFILE')
      if (!existsSync(join(dir, 'profile.v2')))
        writeFileSync(join(dir, 'profile.v2'), this.profileId, { flag: 'wx', flush: true })
      if (readFileSync(join(dir, 'profile.v2'), 'utf8') !== this.profileId)
        throw new Problem(503, 'PROFILE_MISMATCH')
      // No model request or pending permission is replayed across restarts.
      this.tx(() => {
        for (const key of this.keys('pending-turn')) {
          const p = this.read<{ key: string; status: string }>('pending-turn', key)
          if (p.status === 'queued') this.finishQueued(key, p.key, 'blocked')
        }
        for (const r of this.list())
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
      })
    } catch (err) {
      this.db?.close()
      this.lock.close()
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
      Partial<Pick<Run, 'review' | 'decisionHash' | 'reason' | 'rejection'>>,
  ) {
    const r = this.get(id)
    if (!r.team) throw new Problem(409, 'TEAM_REQUIRED')
    return this.write({ ...r, ...update, stateVersion: r.stateVersion + 1, latestCursor: r.latestCursor + 1 })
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
    })
  }
  close() {
    this.db.close()
    this.lock.close()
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
    this.db.exec('BEGIN IMMEDIATE')
    const actions: (() => void)[] = []
    const cleanup: (() => void)[] = []
    this.rollbackActions = actions
    this.commitActions = cleanup
    try {
      const result = fn()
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
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      for (const action of actions.reverse()) {
        try {
          action()
        } catch {
          // Keep the original failure; never delete an unconfirmed path.
        }
      }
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
    return this.db
      .prepare('SELECT data FROM runs ORDER BY rowid DESC')
      .all()
      .map((r) => JSON.parse(String(r.data)))
  }
  private write(run: Run) {
    const { id, attemptId, state, phase, stateVersion } = run
    const e = { runId: id, attemptId, seq: stateVersion, state, phase, stateVersion, at: now() }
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
    })
  }
  advance(id: string, update: Partial<Run>, patch?: string) {
    return this.tx(() => this.step(id, update, patch))
  }
  patch(id: string) {
    const row = this.db.prepare('SELECT patch FROM patches WHERE runId=?').get(id)
    if (!row) throw new Problem(404, 'NO_PATCH')
    const patch = String(row.patch)
    if (sha(patch) !== this.get(id).patchHash) throw new Problem(409, 'PATCH_MISMATCH')
    return patch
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
    start: () => Pick<Run, 'id'> & { actionResult?: unknown },
  ) {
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
          status: 'accepted',
          ...(r.actionResult === undefined ? {} : { result: r.actionResult }),
        }),
      }
    })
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
    this.saveReceipt({ ...receipt, status, runId: child?.id ?? parentId, result: { parentId, reason } })
  }
  finishExport(key: string, status: string, result: unknown) {
    return this.tx(() => this.saveReceipt({ ...this.receipt(key)!, status, result }))
  }
}

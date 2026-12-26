import { randomUUID } from 'node:crypto'
import { Problem, type FileProgress, type WriteStop } from '../shared/contracts.ts'
import type { Store } from './store.ts'

const timeoutMs = 60_000
type Monitor = {
  id: string
  operation: string
  request: string
  action: string
  parent?: string
  lastProgress: string
  deadline: number
  timer?: NodeJS.Timeout
  stop?: WriteStop
  file?:FileProgress
}

// An operation, unlike its receipt, lasts only one Apply, rollback, Undo or
// recovery. A delayed stop must never interrupt a subsequent recovery.
export class WriteControl {
  private active = new Map<string, Monitor>()
  private store: Store
  constructor(store: Store) { this.store = store }
  private interrupt = () => {
    for (const row of this.active.values()) if (!row.stop) this.stall(row, 'WRITE_STOP_REQUESTED')
  }

  begin(id: string, request: string, action: string, parent?: string) {
    this.end(id)
    if (this.store.recoveryOnly && !this.active.size) process.on('SIGINT', this.interrupt)
    const current: Monitor = {
      id, request, action, parent, operation: randomUUID(), lastProgress: '', deadline: 0,
    }
    this.active.set(id, current)
    this.arm(current)
  }
  end(id: string) {
    clearTimeout(this.active.get(id)?.timer)
    this.active.delete(id)
    if (this.store.recoveryOnly && !this.active.size) process.off('SIGINT', this.interrupt)
  }
  rollback(id:string) {
    const row=this.active.get(id)
    if (!row) throw new Problem(409, 'WRITE_FINISHED')
    this.guard(id)
    this.begin(id,row.request,'rollback',row.parent)
  }
  private arm(row: Monitor) {
    clearTimeout(row.timer)
    row.lastProgress = new Date().toISOString()
    row.deadline = performance.now() + timeoutMs
    const tick = () => {
      if (this.active.get(row.id) !== row || row.stop) return
      const left = row.deadline - performance.now()
      if (left > 0) row.timer = setTimeout(tick, Math.ceil(left)).unref()
      else this.stall(row)
    }
    row.timer = setTimeout(tick, timeoutMs).unref()
  }
  // These records are separate from the current receipt. Never advance
  // its version, start a rollback, or drop a lock while an OS call is open.
  private affected(row: Monitor) {
    return [...this.active.values()].filter(x => !x.stop && (x === row || x.parent === row.id))
  }
  private stall(row: Monitor, reason:WriteStop['reason']='NO_PROGRESS') {
    const stop: WriteStop = { reason, at: new Date().toISOString() }
    const targets = this.affected(row)
    for (const item of targets) item.stop = stop
    try {
      this.store.tx(() => {
        for (const item of targets) this.store.save('write-stop', item.id + ':' + item.request, stop)
      })
    } catch {
      // Even if the profile cannot be updated, the in-process fence stays
      // closed. The last durable intent still requires recovery on restart.
    }
  }
  list() {
    return [...this.active.values()].map(({ timer, deadline, ...row }) => row)
  }
  // Report the active file even when only the batch's request ID is known.
  // Merely entering another attempt does not advance the watchdog.
  report(id:string,file:FileProgress){
    const row=this.active.get(id)
    if(!row)return
    row.file=file
    const parent=row.parent&&this.active.get(row.parent)
    if(parent)parent.file=file
  }
  cancel(key: string, operation: string) {
    const { receipt } = this.store.claim(key, 'write-stop', operation, { operation }, () => {
      const row = [...this.active.values()].find(x => x.operation === operation)
      if (!row) throw new Problem(409, 'WRITE_FINISHED')
      const stop: WriteStop = row.stop ?? { reason: 'WRITE_STOP_REQUESTED', at: new Date().toISOString() }
      for (const item of this.affected(row)) this.store.save('write-stop', item.id + ':' + item.request, stop)
      return { id: '', actionResult: { id: row.id, operation, stop } }
    })
    const result = receipt.result as { id: string; operation: string; stop: WriteStop }
    const row = this.active.get(result.id)
    if (row?.operation === operation) {
      for (const item of this.affected(row)) item.stop = result.stop
    }
    return result
  }
  saved(id: string, request?: string) {
    return request ? this.store.find<WriteStop>('write-stop', id + ':' + request) : undefined
  }
  stopped(id: string) {
    const row = this.active.get(id)
    if (!row) return
    if (!row.stop && performance.now() >= row.deadline) this.stall(row)
    return row.stop
  }
  guard(id: string) {
    const stop = this.stopped(id)
    if (stop) throw new Problem(409, stop.reason)
  }
  // Only durable progress resets the timer. Polls, failed attempts and
  // sharing-violation retries deliberately do not count.
  progress(id: string) {
    const row = this.active.get(id)
    if (!row || this.stopped(id)) return
    this.arm(row)
    if (row.parent) this.progress(row.parent)
  }
}

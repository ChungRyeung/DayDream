// Per-window access to the same Studio pool used by PC terminals. This module
// does not register HTTP handlers or persist credentials, input or PTY output.
import { randomUUID } from 'node:crypto'
import { Problem, type Run } from '../shared/contracts.ts'
import { binding, type Binding } from './workflow-tty.ts'
import { requiresLocalInference } from './provider-policy.ts'
import type { Engine } from './engine.ts'
import type { NativeSession } from './native-view.ts'
import type { NativePage } from './native-pipe.ts'
import type { StudioEntry as Entry } from './studio.ts'

type Port = {
  closing(): boolean
  entries(): Iterable<Entry>
  current(id:string): Entry | undefined
  independent?(request:object,lease?:string):Entry
  attach(owner:string, target:Binding, cols:number, rows:number, claudePermission?:true): Entry
  resume(owner:string, target:Binding, lease:string, cols:number, rows:number): Entry
  park(s:Entry, native:boolean, retiring?:boolean): {lease:string; expires:number}
  preview(s:Entry): string
  place(s:Entry): Promise<void>
  adopt(s:Entry, text:string): Promise<void>
  input(s:Entry, sequence:number, data:string): Promise<{sequence:number;placed?:boolean;submitted?:boolean}>
  page(s:Entry, after:number): NativePage
  release(s:Entry): Promise<void>
}

export type NativeHandle = {session:string;generation:number}
export type NativeConsole = NativeSession & NativeHandle & {
  runId:string;input:number;placed:boolean;submitted:boolean
}
type Ready = NativeHandle & {state:string; input:number; placed:boolean; submitted:boolean}
type Status = 'available' | 'owned' | 'parked' | 'busy'

const keys=new Set(['\r','\x7f','\x08','\x03','\x1b','\t',
  '\x1b[A','\x1b[B','\x1b[C','\x1b[D','\x1b[H','\x1b[F','\x1b[3~','\x1b[5~','\x1b[6~'])
function same(a:Binding | undefined,b:Binding) {
  return a?.runId===b.runId && a.role===b.role && a.attempt===b.attempt && a.call===b.call
}
function stale():never {throw new Problem(409,'TERMINAL_STALE')}
function denied():never {throw new Problem(403,'LIVE_CONTROL_DENIED')}
function ready(s:Entry): Ready {
  return {session:s.id,generation:(s.leaseRevision??0)+1,state:s.state,input:s.input,
    placed:!!s.placed,submitted:!!s.submitted}
}
function active(s:Entry) {return !s.stop.signal.aborted && (s.state==='starting'||s.state==='running')}
function validRole(run:Run,target:Binding) {
  const role=run.team?.roles[target.role]
  return role?.id===target.role && role.attemptId===target.attempt && !role.sourceAttempt
}

/** Constructed only by registerStudio after a trusted native workbench launch. */
export class NativeTerminal {
  readonly #owner=randomUUID()
  readonly #engine:Engine
  readonly #port:Port
  readonly #pending=new Set<string>()
  #disposed=false

  constructor(engine:Engine,port:Port) {
    this.#engine=engine
    this.#port=port
  }

  #run(runId:string):Run {
    const engine=this.#engine
    if(this.#disposed||this.#port.closing()||engine.stopped||engine.store.recoveryOnly||
      requiresLocalInference()) denied()
    const run=engine.store.get(runId),slot=engine.slots.get(runId)
    if(run.id!==runId||run.collected||run.supersededBy||!run.team||
      (run.sessionState&&run.sessionState!=='open')||
      (run.editLease&&run.editLease.status!=='collected')||
      requiresLocalInference(run.input)||slot?.controller.signal.aborted||
      !slot?.team?.live.controllable(run)) denied()
    return run
  }

  #locate(target:Binding):Entry | undefined {
    const run=this.#run(target.runId)
    if(!validRole(run,target))throw new Problem(409,'TTY_CALL_CHANGED')
    for(const entry of this.#port.entries()){
      if(active(entry)&&same(entry.target,target))return entry
    }
  }

  #owned(handle:NativeHandle) {
    if(requiresLocalInference()||this.#engine.store.recoveryOnly)denied()
    const s=this.#port.current(handle.session)
    if(!s||s.owner!==this.#owner||s.parked||this.#disposed||this.#engine.stopped||
      this.#port.closing()||
      !active(s)||s.state!=='running'||!s.pty||Date.now()-s.last>120000||
      (s.leaseRevision??0)+1!==handle.generation) stale()
    if(s.target){
      if(!s.connection||!validRole(this.#run(s.target.runId),s.target))stale()
      s.connection.preview()
    }
    s.last=Date.now()
    return s
  }

  /** A status check grants no lease and cannot renew a parked session. */
  status(target:Binding):Status {
    const s=this.#locate(binding.parse(target))
    if(!s)return 'available'
    if(s.parked?.native&&s.parked.expires>Date.now()&&s.state==='running')return 'parked'
    return s.owner===this.#owner&&s.state==='running'&&!s.parked?'owned':'busy'
  }

  /** Attach only to a pending interactive call. Never launch a parallel shell. */
  async attach(target:Binding,cols=100,rows=28,claudePermission?:true):Promise<Ready> {
    const t=binding.parse(target)
    const old=this.#locate(t)
    if(old&&(old.owner!==this.#owner||old.parked))throw new Problem(409,'TTY_IN_USE')
    for (const s of this.#port.entries()) {
      if(s.owner===this.#owner&&!active(s))void this.#port.release(s)
    }
    const s=this.#port.attach(this.#owner,t,cols,rows,claudePermission)
    const handle=ready(s)
    if(s.state==='starting')await new Promise<void>(resolve=>{
      const finish=()=>{
        if(s.state==='starting'&&s.owner===this.#owner&&!s.stop.signal.aborted)return
        s.notify.delete(finish)
        resolve()
      }
      s.notify.add(finish)
      finish()
    })
    if(s.owner!==this.#owner||this.#disposed)stale()
    if(s.state!=='running'){
      await this.#port.release(s)
      throw new Problem(409,s.reason??'TERMINAL_CLOSED')
    }
    return ready(this.#owned(handle))
  }

  /** Consume the current native-only lease, preserving the input high-water mark. */
  async resume(target:Binding,cols=100,rows=28):Promise<Ready> {
    const t=binding.parse(target)
    const saved=this.#locate(t)?.parked
    if(!saved?.native||saved.expires<=Date.now())throw new Problem(409,'TERMINAL_GONE')
    return ready(this.#port.resume(this.#owner,t,saved.lease,cols,rows))
  }

  /** Follow only owned sessions. Every read rechecks the captured generation. */
  sessions(runId:string):NativeConsole[] {
    if(this.#disposed)return []
    const owned=[...this.#port.entries()].filter(s=>s.owner===this.#owner&&s.target?.runId===runId)
    if(!owned.length)return []
    let run:Run
    try {run=this.#run(runId)} catch {return []}
    const result:NativeConsole[]=[]
    for(const s of owned){
      const t=s.target
      if(!active(s)){
        void this.#port.release(s)
        continue
      }
      if(!t||s.parked||s.state!=='running'||!s.connection||!s.pty||!validRole(run,t)||Date.now()-s.last>120000)continue
      try {s.connection.preview()} catch {continue}
      s.last=Date.now()
      const handle=ready(s)
      result.push({...handle,runId,role:t.role,attempt:t.attempt,call:t.call,
        cols:s.cols,rows:s.rows,through:s.seq,lease:s.leaseRevision??0,
        read:after=>{
          const current=this.#owned(handle)
          if(!Number.isSafeInteger(after)||after<0||after>current.seq)stale()
          return this.#port.page(current,after)
        }})
    }
    return result
  }

  preview(handle:NativeHandle) {return this.#port.preview(this.#owned(handle))}

  // Independent consoles never possess a workflow binding or an adoption path.
  independent() {
    if(this.#disposed||this.#port.closing()||this.#engine.stopped||this.#engine.store.recoveryOnly||
       requiresLocalInference())denied()
    return [...this.#port.entries()].filter(s=>!s.target&&(s.owner===this.#owner||
        s.parked?.native&&s.parked.expires>Date.now())).map(s=>{
      const token=ready(s),parked=!!s.parked
      if(!parked)s.last=Date.now()
      const link:NativeConsole={...token,role:s.role,call:s.id,attempt:s.id,runId:'standalone',lease:s.leaseRevision??0,
        cols:s.cols,rows:s.rows,through:s.seq,read:after=>{
          if(s.owner!==this.#owner||s.parked||this.#port.current(s.id)!==s||ready(s).generation!==token.generation)stale()
          return this.#port.page(s,after)
        }}
      return {link,parked,reason:s.reason,until:s.parked?.expires}
    })
  }
  openIndependent(role:string,cols:number,rows:number,conversation?:object,saved?:NativeHandle,claudePermission?:true){
    this.independent()
    if(!this.#port.independent)denied()
    const s=saved&&this.#port.current(saved.session)
    if(saved&&(!s||s.target||!s.parked?.native||s.role!==role||ready(s).generation!==saved.generation))stale()
    return ready(this.#port.independent({role,owner:this.#owner,cols,rows,conversation,claudePermission},s?.parked?.lease))
  }
  resize(h:NativeHandle,cols:number,rows:number){
    const s=this.#owned(h)
    if(!Number.isInteger(cols)||!Number.isInteger(rows)||cols<20||cols>420||rows<6||rows>190)stale()
    s.pty!.resize(cols,rows)
    s.cols=cols;s.rows=rows
  }
  async endIndependent(h:NativeHandle){
    const s=this.#port.current(h.session)
    if(!s||s.target||s.owner!==this.#owner||s.parked||ready(s).generation!==h.generation)stale()
    await this.#port.release(s)
  }

  async #write<T>(h:NativeHandle, op:(entry:Entry)=>Promise<T>) {
    const s=this.#owned(h)
    if(this.#pending.has(s.id))throw new Problem(409,'TERMINAL_BUSY')
    this.#pending.add(s.id)
    try {return await op(s)} finally {this.#pending.delete(s.id)}
  }

  /** Place the checked single-line prompt without submitting it. */
  place(handle:NativeHandle) {
    return this.#write(handle,s=>this.#port.place(s))
  }

  /** One explicit key or text operation. Enter must be a separate user action. */
  input(handle:NativeHandle,sequence:number,data:string) {
    return this.#write(handle,s=>{
      if(sequence!==s.input+1||!Number.isSafeInteger(sequence))stale()
      if(typeof data!=='string'||!data.length||data.length>8192||!data.isWellFormed()||
         (!keys.has(data)&&/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(data)))
        throw new Problem(400,'TTY_INPUT_INVALID')
      return this.#port.input(s,sequence,data)
    })
  }

  /** The role's proposal validator or independent review path remains authoritative. */
  adopt(handle:NativeHandle,text:string) {
    return this.#write(handle,s=>this.#port.adopt(s,text))
  }

  park(handle:NativeHandle,destination:'web'):{expires:number;code:string}
  park(handle:NativeHandle,destination?:'native'):{expires:number}
  park(handle:NativeHandle,destination:'native'|'web'='native') {
    const s=this.#owned(handle)
    const {lease,expires}=this.#port.park(s,destination==='native')
    return destination==='web'?{expires,code:lease}:{expires}
  }

  async close(handle:NativeHandle) {
    await this.#port.release(this.#owned(handle))
  }

  /** Dropping a viewer revokes its control immediately. No implicit Enter/exit. */
  dispose() {
    if(this.#disposed)return
    this.#disposed=true
    for(const s of this.#port.entries()){
      if(s.owner!==this.#owner)continue
      if(active(s))this.#port.park(s,true,true)
      else void this.#port.release(s)
    }
  }
}

// Per-PC admission. Only a lease can start work. The native helper cannot
// execute a model, advance an attempt, send input, or mutate the project.
import {Problem} from '../shared/contracts.ts'
import type {Store} from './store.ts'
import {rustRule,rulesPid} from './rust-rules.ts'
import {execution,m6,milestone,quarantined,hostPid,storagePids} from './rust-host.ts'

export type Kind='agent'|'check'|'session'
export type Task={kind:Kind;run:string;role:string;provider:string;local:boolean;model?:string}
export type Limits=typeof presets.balanced
export type Mode=keyof typeof presets|'custom'
export const presets={
  save:{runs:1,agents:2,provider:1,local:1,checks:1,sessions:3,cpu:80,memory:1024,gpu:90,vram:0,private:0},
  balanced:{runs:4,agents:8,provider:4,local:1,checks:2,sessions:8,cpu:0,memory:0,gpu:0,vram:0,private:0},
  fast:{runs:8,agents:16,provider:8,local:2,checks:4,sessions:8,cpu:0,memory:0,gpu:0,vram:0,private:0},
}
export const titles:Record<Mode,string>={save:'절전',balanced:'균형',fast:'성능',custom:'직접 지정'}
export const bounds:Record<keyof Limits,[string,number,number]>={
  runs:['동시 실행',1,128],agents:['전체 역할',1,128],provider:['제공자별 역할',1,128],local:['로컬 역할',1,32],
  checks:['동시 검사',1,32],sessions:['CLI 세션',1,8],cpu:['CPU %',0,100],memory:['가용 RAM MiB',0,1048576],
  gpu:['로컬 GPU %',0,100],vram:['여유 VRAM MiB',0,1048576],private:['앱 전용 MiB',0,1048576]
}
export const keys=Object.keys(bounds) as (keyof Limits)[]
export type Sample=Record<'cpu'|'appCpu'|'appMiB'|'cliMiB'|'availableMiB'|'gpu'|'vramMiB'|'vramFreeMiB',number|null>
type Reason=keyof Limits|'ready'
type Settings={revision:number;mode:Mode;limits:Limits}
type Request=Task&{id:number;since:number;why:Reason|'pending'|'lock'}
type Waiting={row:Request;signal:AbortSignal;grant:(done:()=>void)=>void;reject:(e:unknown)=>void;abort:()=>void}
type Rule=(op:string,value:unknown)=>Promise<unknown>
const empty=():Sample=>({cpu:null,appCpu:null,appMiB:null,cliMiB:null,availableMiB:null,gpu:null,vramMiB:null,vramFreeMiB:null})
const managers=new WeakMap<Store,ResourcePolicy>()
export function resources(store:Store){
  let manager=managers.get(store)
  if(!manager){manager=new ResourcePolicy(store);managers.set(store,manager)}
  return manager
}
function valid(p:Limits){
  return p&&keys.every(k=>Number.isSafeInteger(p[k])&&p[k]>=bounds[k][1]&&p[k]<=bounds[k][2])
}
export function releaseWhen(why:Request['why'],p:Limits){
  if(why==='ready')return '진행 중'
  if(why==='pending')return '슬롯 확인 중'
  if(why==='lock')return '같은 로컬 제공자의 현재 작업 종료'
  return bounds[why][0]+' '+(why==='vram'||why==='memory'?'≥ ':'< ')+p[why]
}
const project=({kind,run,provider,local}:Task)=>({kind,run,provider,local})
// Compatibility path when the M5 binary is absent. Existing team, project,
// approval and provider locks are also enforced outside this scheduler.
export function legacySchedule(p:Limits,m:Sample,active:Task[],waiting:Task[]):Reason[]{
  const slots=active.slice()
  return waiting.map(next=>{
    const agents=slots.filter(t=>t.kind==='agent')
    const runs=new Set(agents.map(t=>t.run))
    if(next.kind==='agent'){
      if(!runs.has(next.run)&&runs.size>=p.runs)return 'runs'
      if(agents.length>=p.agents)return 'agents'
      if(agents.filter(t=>t.provider===next.provider).length>=p.provider)return 'provider'
      if(next.local&&agents.filter(t=>t.local).length>=p.local)return 'local'
    }else if(next.kind==='session'){
      if(slots.filter(t=>t.kind==='session').length>=p.sessions)return 'sessions'
    }else if(slots.filter(t=>t.kind==='check').length>=p.checks)return 'checks'
    if(next.kind!=='session'){
      if(p.cpu&&m.cpu!=null&&m.cpu>=p.cpu)return 'cpu'
      if(p.memory&&m.availableMiB!=null&&m.availableMiB<p.memory)return 'memory'
      if(p.private&&m.appMiB!=null&&m.appMiB>=p.private)return 'private'
      if(next.local&&p.gpu&&m.gpu!=null&&m.gpu>=p.gpu)return 'gpu'
      if(next.local&&p.vram&&m.vramFreeMiB!=null&&m.vramFreeMiB<p.vram)return 'vram'
    }
    slots.push(next)
    return 'ready'
  })
}

export class ResourcePolicy{
  private store:Store
  private rule:Rule
  private seq=0
  private policy:Settings
  private epoch=0
  private queue=new Map<number,Waiting>()
  private locks=new Map<number,Request>()
  private running=new Map<number,Request>()
  private pids=new Map<string,number>()
  private window?:()=>number|undefined
  private draining=false
  private wake?:NodeJS.Timeout
  private last=empty()
  private measured=0
  private detailUntil=0
  private probing?:Promise<Sample>
  private nextDetail=false
  private native?:boolean
  constructor(store:Store,rule:Rule=rustRule){
    this.store=store;this.rule=rule
    const saved=store.find?.<Settings>('resource-policy-v1','desktop')
    this.policy=saved&&valid(saved.limits)&&Object.hasOwn(titles,saved.mode)&&Number.isSafeInteger(saved.revision)
      ?saved:{revision:0,mode:'balanced',limits:{...presets.balanced}}
  }
  settings(){return structuredClone(this.policy)}
  configure(revision:number,mode:Mode,limits:Limits){
    if(revision!==this.policy.revision)throw new Problem(409,'STALE_RESOURCE_POLICY')
    if(!Object.hasOwn(titles,mode)||!valid(limits))throw new Problem(400,'INVALID_INPUT')
    const next={revision:revision+1,mode,limits:{...(mode==='custom'?limits:presets[mode])}}
    this.store.save('resource-policy-v1','desktop',next)
    this.policy=next;this.epoch++;this.kick()
    return this.settings()
  }
  trackWindow(read:()=>number|undefined){this.window=read}
  trackCli(key:string,pid?:number){
    if(pid&&pid>0)this.pids.set(key,pid);else this.pids.delete(key)
  }
  async measure(detail:boolean,refresh=false):Promise<Sample>{
    const now=Date.now()
    if(detail)this.detailUntil=now+3500
    if(this.probing){
      await this.probing
      // A device view or a local job may have joined a CPU-only probe.
      if(detail&&!this.nextDetail)return this.measure(true)
      return this.last
    }
    const full=detail||now<this.detailUntil
    if(!refresh&&now-this.measured<700&&(!full||this.nextDetail))return this.last
    const app=[process.pid,this.window?.(),rulesPid(),hostPid(),...storagePids()].filter((p):p is number=>!!p)
    const request=async()=>{
      const m=empty()
      try{
        const value=await this.rule('resource.sample',{app:[...new Set(app)],cli:[...new Set(this.pids.values())],detail:full}) as Sample
        for(const key of Object.keys(m) as (keyof Sample)[]){
          const n=value[key]
          if(n!==null&&(!Number.isSafeInteger(n)||n<0||(['cpu','appCpu','gpu'].includes(key)&&n>100)))throw Error()
          m[key]=n
        }
      }catch{return empty()}
      return m
    }
    this.probing=request()
    try{
      this.last=await this.probing;this.measured=Date.now();this.nextDetail=full
      return this.last
    }finally{this.probing=undefined}
  }
  snapshot(){
    const row=(t:Request)=>({...t,condition:releaseWhen(t.why,this.policy.limits)})
    const waiting=[...this.queue.values()].map(t=>row(t.row)).concat([...this.locks.values()].map(row))
    return {settings:this.settings(),active:[...this.running.values()].map(row),waiting,
      native:this.native,engine:milestone,quarantined:quarantined(),metrics:{...this.last},since:this.measured}
  }
  reasons(run:string){
    const out=new Map<string,string>()
    for(const r of this.locks.values())if(r.run===run)out.set(r.role,releaseWhen(r.why,this.policy.limits))
    for(const {row:r} of this.queue.values())if(r.run===run)out.set(r.role,releaseWhen(r.why,this.policy.limits))
    return out
  }
  // Existing exclusive local-provider locks remain authoritative. Publish
  // contention without taking an agent slot while waiting for the lock.
  async observeLock(task:Task,wait:()=>Promise<void>){
    const id=++this.seq
    this.locks.set(id,{...task,id,since:Date.now(),why:'lock'})
    try{await wait()}finally{this.locks.delete(id)}
  }
  acquire(t:Task,signal:AbortSignal){
    if(quarantined())throw new Problem(409,'JOB_UNKNOWN')
    signal.throwIfAborted()
    if(this.queue.size>=1024)throw new Problem(429,'RESOURCE_QUEUE_FULL')
    const id=++this.seq
    return new Promise<()=>void>((grant,reject)=>{
      const abort=()=>{
        if(!this.queue.delete(id))return
        this.epoch++;reject(signal.reason);this.kick()
      }
      this.queue.set(id,{row:{...t,id,since:Date.now(),why:'pending'},signal,grant,reject,abort})
      signal.addEventListener('abort',abort,{once:true})
      this.kick()
    })
  }
  private kick(){
    if(this.wake){clearTimeout(this.wake);this.wake=undefined}
    if(this.draining||!this.queue.size)return
    this.draining=true
    queueMicrotask(()=>void this.drain())
  }
  private async drain(){
    try{
      while(this.queue.size){
        const epoch=this.epoch,p=this.policy.limits
        const entries=[...this.queue.values()],waiting=entries.map(e=>e.row),active=[...this.running.values()]
        const jobs=waiting.filter(t=>t.kind!=='session')
        const gpu=!!(p.gpu||p.vram)&&jobs.some(t=>t.local)
        let m=jobs.length&&(gpu||p.cpu||p.memory||p.private)?await this.measure(gpu):empty()
        // Windows rate counters need two points at least 250ms apart. One
        // bounded retry also covers the first request after an idle restart.
        if(jobs.length&&epoch===this.epoch&&((p.cpu&&m.cpu===null)||(gpu&&p.gpu&&m.gpu===null))){
          await new Promise(resolve=>setTimeout(resolve,300))
          if(epoch!==this.epoch)continue
          m=await this.measure(gpu,true)
        }
        if(epoch!==this.epoch)continue
        const fallback=legacySchedule(p,m,active,waiting)
        let decisions=fallback
        try{
          const request={limits:p,metrics:m,active:active.map(project),waiting:waiting.map(project)}
          const result=m6?await execution('admit',request,0):await this.rule('resource.schedule',request)
          this.native=Array.isArray(result)&&result.length===fallback.length&&result.every((v,i)=>v===fallback[i])
          if(this.native)decisions=result as Reason[]
        }catch{this.native=false}
        if(m6&&(!this.native||quarantined())){
          for(const {signal,abort,reject} of this.queue.values()){
            signal.removeEventListener('abort',abort)
            reject(new Problem(409,quarantined()?'JOB_UNKNOWN':'M6_ADMISSION_FAILED'))
          }
          this.queue.clear()
          break
        }
        if(epoch!==this.epoch)continue
        for(const [i,job] of entries.entries()){
          const {id}=job.row
          job.row.why=decisions[i]
          if(job.row.why!=='ready'&&job.row.kind!=='session')continue
          this.queue.delete(id)
          job.signal.removeEventListener('abort',job.abort)
          // A synchronous attach is needed for a CLI. Do not hold the window
          // open waiting for the operator to close a different active session.
          if(job.row.why!=='ready'){job.reject(new Problem(409,'RESOURCE_SESSION_LIMIT'));continue}
          this.running.set(id,job.row)
          job.grant(()=>{if(!quarantined()&&this.running.delete(id)){this.epoch++;this.kick()}})
        }
        if(this.queue.size&&[...this.queue.values()].some(j=>j.row.why==='pending'))continue
        if([...this.queue.values()].some(j=>['cpu','memory','private','gpu','vram'].includes(j.row.why)))
          this.wake=setTimeout(()=>this.kick(),1200)
        break
      }
    }finally{this.draining=false}
  }
}

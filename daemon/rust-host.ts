// One private execution host for all windows of this daemon. It never receives
// prompts, command lines, terminal bytes, environment values or account keys.
// The copy command receives only selected files and a private staging parent.
import {AsyncLocalStorage} from 'node:async_hooks'
import {spawn,spawnSync,type ChildProcessWithoutNullStreams} from 'node:child_process'
import {join,resolve,relative,isAbsolute,sep} from 'node:path'
import {lstatSync,readFileSync,realpathSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {Problem} from '../shared/contracts.ts'
import {localBinary} from './native-pipe.ts'
import {decodeRule,encodeRule} from './rust-wire.ts'
import {activeProfile,m9,projectDirectory} from './native-cutover.ts'

export {m9}
export const m8=m9||process.env.DAYDREAM_M8==='1'
export const m7=m8||process.env.DAYDREAM_M7==='1'
export const m6=m7||process.env.DAYDREAM_M6==='1'
export const milestone=m9?'M9':m8?'M8':m7?'M7':m6?'M6':'M5'
// Both the online daemon and the offline recovery CLI must agree on all
// three locations before opening any user database or creating a lock.
export function requireM7Profile(home:string){
  if(!m7)return
  if(m9)return activeProfile(home,executionBinary('Storage')!)
  const local=process.env.LOCALAPPDATA,root=process.env.DAYDREAM_M6_ROOT
  const failed=()=>new Problem(403,m8?'M8_PROFILE_REQUIRED':'M7_PROFILE_REQUIRED')
  if(!local||!isAbsolute(local)||!root||!isAbsolute(root)||!process.env.AC_HOME||
     process.env.AC_STUDIO_PREVIEW!=='1'||(!m8&&(process.env.AC_REMOTE_ORIGIN||process.env.AC_BOT_WEBHOOK==='1')))
    throw failed()
  const parent=join(local,'DayDream-'+milestone)
  try{
    if(relative(home,join(parent,'profile'))||relative(root,join(parent,'projects'))||
       !lstatSync(root).isDirectory()||relative(realpathSync.native(root),root))throw failed()
  }catch{throw failed()}
}
type Binary='Engine'|'Job'|'Pty'|'Owner'|'Effects'|'Storage'|'Backup'
const fault=(code:string)=>new Problem(409,code)
const context=new AsyncLocalStorage<number>()
const active=new Map<number,AbortController>()
const labels=new Map<string,number>()
const children=new Set<number>()
// Persistent database workers are part of the desktop footprint. Keep their
// PIDs out of provider slots, CLI budgets and public resource snapshots.
const stores=new Map<number,number>()
export function storageProcess(connection:number,pid?:number){
  if(pid)stores.set(connection,pid)
  else stores.delete(connection)
}
export function storagePids(){return quarantine?[]:[...stores.values()]}
const bindings=new Map<Binary,string>()
let quarantine=false,seq=0,serial=0,processHost:Host|undefined
const events=new Map<number,(why:string)=>void>()
const nodeFile=process.execPath
function identity(path:string){
  const s=lstatSync(path,{bigint:true})
  if(!s.isFile()||relative(realpathSync.native(path),path))throw fault('RUNTIME_CHANGED')
  return [path,s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs].join('/')
}
const nodePin=m6?identity(nodeFile):''
export function nodeRuntime(){
  if(m6&&identity(nodeFile)!==nodePin)throw fault('RUNTIME_CHANGED')
  return nodeFile
}
export function executionBinary(kind:Binary){
  if(!m6)return undefined
  if(quarantine)throw fault('JOB_UNKNOWN')
  const file=localBinary(kind)
  const pin=identity(file)+'/'+readFileSync(file+'.sha256','ascii').trim()
  if(bindings.has(kind)&&pin!==bindings.get(kind))throw fault('RUNTIME_CHANGED')
  bindings.set(kind,pin)
  return file
}
export function executionPin(){
  if(!m6)return undefined
  for(const k of ['Engine','Job','Pty','Owner'] as const)executionBinary(k)
  if(m7)for(const k of ['Effects','Storage','Backup'] as const)executionBinary(k)
  return createHash('sha256').update(JSON.stringify([nodePin,process.version,[...bindings].sort()])).digest('hex')
}
export function isolateProject(path:string){
  if(!m6)return
  if(m9){projectDirectory(path);return}
  const root=process.env.DAYDREAM_M6_ROOT
  if(!root||!isAbsolute(root)||!isAbsolute(path))throw fault('M6_PROJECT_REQUIRED')
  try{
    const base=realpathSync.native(root),dir=realpathSync.native(path)
    const rel=relative(base,dir)
    if(!rel||relative(base,resolve(root))||relative(dir,resolve(path))||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep))
      throw Error()
  }catch{throw fault('M6_PROJECT_REQUIRED')}
}
export function originalWrites(path?:string){
  if(m6&&!m7)throw new Problem(403,'M6_ORIGINAL_DISABLED')
  if(m7){
    if(quarantine)throw fault('JOB_UNKNOWN')
    if(path!==undefined)isolateProject(path)
  }
}
// Atomic SQLite sections cannot yield. Reuse the active profile's pipe only
// for pure decisions. Offline CLI tools have no session to borrow.
const decisionChannels=new Map<number,(packet:Buffer)=>Buffer>()
export function storageDecisions(id:number,send?:(packet:Buffer)=>Buffer){
  if(send)decisionChannels.set(id,send)
  else decisionChannels.delete(id)
}
function decideOnce(input:Buffer){
  const root=process.env.SystemRoot??'C:\\Windows',cwd=join(root,'System32')
  const result=spawnSync(executionBinary('Engine')!,[],{cwd,windowsHide:true,shell:false,
    input,timeout:6000,maxBuffer:4*1024*1024+4,env:{SystemRoot:root,WINDIR:root,PATH:cwd}})
  const b=result.stdout
  if(result.error||result.status!==0||!b||b.length<5||b.readUInt32LE()!==b.length-4)throw fault('JOB_UNKNOWN')
  return b.subarray(4)
}
export function executionSync<T>(op:string,body:object):T{
  if(!m7||quarantine||op==='remote.retry'||!(/^(groups|journal)\./.test(op)||
    (m8&&/^(automation|remote|commands|access)\./.test(op))))throw fault('JOB_UNKNOWN')
  const input=encodeRule(op,{...body,run:0,seq:1})
  const send=m8&&decisionChannels.size===1?decisionChannels.values().next().value:undefined
  const data=decodeRule(send?send(input):decideOnce(input))
  if(!Array.isArray(data)||data.length!==3||data[0]!==1||typeof data[1]!=='boolean')throw fault('JOB_UNKNOWN')
  if(!data[1])throw fault(data[2])
  return data[2] as T
}
export function quarantined(){return quarantine}
export function checkExecution(){
  if(!m6)return
  if(quarantine)throw fault('JOB_UNKNOWN')
  const run=context.getStore()
  if(run){
    const ctrl=active.get(run)
    if(!ctrl)throw fault('STALE_ATTEMPT')
    ctrl.signal.throwIfAborted()
  }
}
export function toolIdentity(file:string){
  return createHash('sha256').update(identity(file)).digest('hex')
}
export function hostPid(){return processHost?.child.pid}
export function hostStats(){return {running:active.size,attached:children.size,stopped:quarantine}}
export function runIndex(label:string){
  const index=labels.get(label)
  if(!index||active.get(index)?.signal.aborted)throw fault('STALE_ATTEMPT')
  return index
}
export function executionSignal(){return active.get(context.getStore()??0)?.signal}
export function quarantineExecution(){
  if(!m6||quarantine)return
  quarantine=true
  for(const ctrl of active.values())ctrl.abort(fault('JOB_UNKNOWN'))
  for(const fn of events.values())fn('unknown')
  events.clear()
  processHost?.close()
}
type Pending={resolve:(value:unknown)=>void;reject:(err:unknown)=>void;timer:NodeJS.Timeout}
class Host{
  child:ChildProcessWithoutNullStreams
  pending=new Map<number,Pending>()
  buf:Buffer=Buffer.alloc(0)
  constructor(){
    const root=process.env.SystemRoot??'C:\\Windows',cwd=join(root,'System32')
    const child=this.child=spawn(executionBinary('Engine')!,[],{
      cwd,windowsHide:true,shell:false,stdio:'pipe',env:{SystemRoot:root,WINDIR:root,PATH:cwd}
    })
    child.stderr.resume()
    for(const stream of [child,child.stdin,child.stdout,child.stderr])stream.on('error',quarantineExecution)
    child.once('exit',quarantineExecution)
    child.stdout.on('data',(chunk:Buffer)=>{
      try{this.consume(chunk)}catch{quarantineExecution()}
    })
    child.unref()
    for(const s of [child.stdin,child.stdout,child.stderr])if('unref' in s&&typeof s.unref==='function')s.unref()
  }
  consume(chunk:Buffer){
    this.buf=this.buf.length?Buffer.concat([this.buf,chunk]):chunk
    while(this.buf.length>=4){
      const n=this.buf.readUInt32LE()
      if(!n||n>4194304)throw Error()
      if(this.buf.length<n+4)return
      const data=decodeRule(this.buf.subarray(4,n+4))
      this.buf=this.buf.subarray(n+4)
      if(!Array.isArray(data)||data.length!==3)throw Error()
      const [key,ok,value]=data
      if(key===0){
        const fn=events.get(ok)
        events.delete(ok)
        fn?.(value)
        continue
      }
      const pending=this.pending.get(key)
      if(!pending||typeof ok!=='boolean')throw Error()
      clearTimeout(pending.timer)
      this.pending.delete(key)
      if(ok)pending.resolve(value)
      else pending.reject(fault(value))
    }
  }
  close(){
    for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(fault('JOB_UNKNOWN'))}
    this.pending.clear()
    this.child.stdin.destroy()
    this.child.kill()
  }
  request(op:string,body:object,run:number){
    if(this.pending.size>=2048)throw fault('RESOURCE_QUEUE_FULL')
    const id=++seq
    const frame=encodeRule(op,{...body,seq:id,run})
    return new Promise<unknown>((resolve,reject)=>{
      this.pending.set(id,{resolve,reject,timer:setTimeout(quarantineExecution,6000)})
      try{this.child.stdin.write(frame)}catch{quarantineExecution()}
    })
  }
}
export async function execution<T>(op:string,body:object={},run=context.getStore()??0):Promise<T>{
  if(!m6||quarantine)throw fault('JOB_UNKNOWN')
  processHost??=new Host()
  return await processHost.request(op,body,run) as T
}
export async function registerProcess(pid:number){
  if(!m6)return ()=>{}
  const run=context.getStore()??0
  await execution('register',{pid},run)
  children.add(pid)
  let released=false
  return ()=>{
    if(released)return
    released=true
    // The next operation may be a synchronous database switch. Consume the
    // acknowledgement first so a blocked event loop cannot leave a stale PID
    // or make an already finished worker look like a lost job.
    return execution('reap',{pid},run).then(()=>{children.delete(pid)},quarantineExecution)
  }
}
export async function inEngine<T>(label:string,controller:AbortController,fn:()=>Promise<T>):Promise<T>{
  if(!m6)return fn()
  const run=++serial
  const stop=()=>{void execution('cancel',{},run).catch(quarantineExecution)}
  controller.signal.throwIfAborted()
  if(labels.has(label))throw fault('STALE_ATTEMPT')
  labels.set(label,run)
  try{await execution('begin',{},run)}catch(e){labels.delete(label);throw e}
  active.set(run,controller)
  controller.signal.addEventListener('abort',stop,{once:true})
  try{
    controller.signal.throwIfAborted()
    return await context.run(run,fn)
  }catch(e){
    if(quarantine)throw fault('JOB_UNKNOWN')
    throw e
  }finally{
    controller.signal.removeEventListener('abort',stop)
    active.delete(run)
    labels.delete(label)
    if(!quarantine)await execution('finish',{},run)
  }
}
export async function deadline(ms:number){
  const token=++serial,ctrl=new AbortController(),run=context.getStore()??0
  events.set(token,why=>ctrl.abort(fault(why==='timeout'?'TIMEOUT':'JOB_UNKNOWN')))
  try{await execution('arm',{ticket:token,ms:Math.max(1,Math.ceil(ms))},run)}
  catch(e){events.delete(token);throw e}
  return {signal:ctrl.signal,release(){
    if(events.delete(token))void execution('disarm',{ticket:token},run).catch(quarantineExecution)
  }}
}
export async function takeSlot(role:string,limit:number,signal:AbortSignal){
  signal.throwIfAborted()
  const ticket=++serial,run=context.getStore()!
  let released=false
  const release=()=>{
    if(released)return
    released=true
    events.delete(ticket)
    void execution('release',{ticket},run).catch(()=>{if(!signal.aborted&&active.has(run))quarantineExecution()})
  }
  const wait=Promise.withResolvers<string>()
  const cancel=()=>wait.resolve('cancel')
  events.set(ticket,wait.resolve)
  signal.addEventListener('abort',cancel,{once:true})
  try{
    if(!await execution<boolean>('slot',{ticket,role,limit})&&await wait.promise!=='ready')
      throw signal.reason??fault('JOB_UNKNOWN')
    signal.throwIfAborted()
    return release
  }catch(e){release();throw e}
  finally{events.delete(ticket);signal.removeEventListener('abort',cancel)}
}
export type Step={id:string;after:string[]}
type Wave={ready:string[];done:boolean}
export async function driveGraph(tasks:Step[],visit:(id:string)=>Promise<void>,fragments:unknown[]=[]){
  const queue=[...((await execution<Wave>('dag',{tasks,fragments})).ready)]
  const running=new Map<string,Promise<{id:string;error?:unknown}>>()
  try{
    while(queue.length||running.size){
      for(const id of queue.splice(0))
        running.set(id,Promise.resolve().then(()=>visit(id)).then(()=>({id}),error=>({id,error})))
      const result=await Promise.race(running.values())
      running.delete(result.id)
      if('error' in result)throw result.error
      const wave=await execution<Wave>('done',{task:result.id})
      queue.push(...wave.ready)
      if(!wave.done&&!queue.length&&!running.size)throw fault('INVALID_GRAPH')
    }
  }finally{await Promise.allSettled(running.values())}
}

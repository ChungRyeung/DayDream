// Per-daemon admission controller. Provider locks are retained for server
// compatibility. Never unload, relocate or alter a user's loaded models.
import {freemem,totalmem} from 'node:os'
import {join} from 'node:path'
import {lstat,realpath} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {Problem} from '../shared/contracts.ts'
import {runManaged} from './runner.ts'

const mib=1024*1024
const mb=(bytes:number)=>Math.floor(bytes/mib)
const setting=(key:string,fallback:number)=>{
  const value=process.env[key]?.trim()
  if(!value)return fallback
  if(!/^\d{1,8}$/.test(value))return -1
  return Number(value)
}
const ramLimit=setting('DAYDREAM_LOCAL_RAM_MIB',Math.floor(mb(totalmem())*.9))
const ramFloor=setting('DAYDREAM_LOCAL_FREE_MIB',Math.min(1024,Math.ceil(mb(totalmem())*.08)))
const configuredGpu=setting('DAYDREAM_LOCAL_VRAM_MIB',0)
const cpuOnly=process.env.DAYDREAM_LOCAL_CPU_ONLY==='1'
const monitor=process.env.DAYDREAM_LOCAL_GPU_MONITOR==='1'&&!cpuOnly
const gpuIndex=setting('DAYDREAM_LOCAL_GPU_INDEX',0)
type Reading={total:number;free:number}
let latest:{time:number;value?:Reading}|undefined
let querying:Promise<Reading|undefined>|undefined
async function measure(){
  if(process.platform!=='win32'||!monitor)return
  const root=process.env.SystemRoot
  if(!root||!/^[a-z]:\\Windows$/i.test(root))return
  const dir=join(root,'System32'),file=join(dir,'nvidia-smi.exe')
  if((await realpath(file)).toLowerCase()!==file.toLowerCase()||!(await lstat(file)).isFile())return
  const result=await runManaged(file,['--id='+gpuIndex,'--query-gpu=memory.total,memory.free','--format=csv,noheader,nounits'],{
    cwd:dir,env:{SystemRoot:root,WINDIR:root,PATH:dir},timeoutMs:2400,maxBytes:4096,
    signal:AbortSignal.timeout(2700)
  })
  const m=result.code===0?/^(\d{1,8}),\s*(\d{1,8})$/.exec(result.stdout.trim()):null
  if(!m||!Number(m[1])||Number(m[2])>Number(m[1]))return
  return {total:Number(m[1]),free:Number(m[2])}
}
async function reading(){
  if(!monitor)return
  if(latest&&Date.now()-latest.time<1000)return latest.value
  if(!querying)querying=measure().catch(()=>undefined).then(value=>{
    latest={time:Date.now(),value}
    querying=undefined
    return value
  })
  return querying
}
type Estimate={ram:number;vram:number;scratch:number;resident:boolean}
export function localEstimate(provider:'ollama'|'lmstudio',model:{size:number;context:number}):Estimate{
  const weights=Math.ceil(model.size/mib)
  const scratch=256+Math.ceil(Math.min(16384,model.context)*.0625)
  const ram=weights+scratch
  return {ram,vram:cpuOnly?0:ram,scratch,resident:provider==='lmstudio'}
}
const active=new Set<Estimate>()
const queue=new Set<Estimate>()
const total=(key:'ram'|'vram')=>Array.from(active).reduce((n,d)=>n+d[key],0)
export function memoryStatus(){
  return {ramLimit,ramFree:mb(freemem()),ramFloor,ramReserved:total('ram'),
    vramLimit:configuredGpu,vramReserved:total('vram'),cpuOnly,monitor,
    observed:monitor&&latest&&Date.now()-latest.time<6000?latest.value:undefined,
    pending:queue.size,active:active.size}
}
type Reason='waiting_local_ram'|'waiting_local_vram'|'waiting_local_memory_turn'|'waiting_local_shared_gpu'
export async function reserveLocalMemory(estimate:Estimate,signal:AbortSignal,
  notify?:(phase:Reason|'local_memory_ready')=>void,alreadyLoaded?:()=>Promise<boolean>){
  if([ramLimit,ramFloor,configuredGpu,gpuIndex].some(v=>v<0)||!ramLimit||
    !Number.isSafeInteger(estimate.ram)||estimate.ram<=0)throw new Problem(409,'LOCAL_MEMORY_CONFIG')
  if(estimate.ram>ramLimit||estimate.ram>mb(totalmem())||
    (!cpuOnly&&configuredGpu&&estimate.vram>configuredGpu))throw new Problem(409,'LOCAL_MEMORY_CAPACITY')
  const started=Date.now()
  let previous:Reason|undefined
  let nextLookup=0
  queue.add(estimate)
  try{
    while(true){
      signal.throwIfAborted()
      const gpu=await reading()
      signal.throwIfAborted()
      const budget=cpuOnly?0:gpu?Math.min(configuredGpu||gpu.total,gpu.total):configuredGpu
      // Concurrent reservations are counted even if a server hasn't allocated
      // its buffers yet. A resident LM Studio instance already owns its weights.
      if(alreadyLoaded && !estimate.resident && queue.values().next().value===estimate &&
        (mb(freemem())<ramFloor+estimate.ram || (gpu&&gpu.free<estimate.vram))&&Date.now()>=nextLookup){
        nextLookup=Date.now()+5000
        estimate.resident=await alreadyLoaded().catch(()=>false)
        signal.throwIfAborted()
      }
      const freeNeed=estimate.resident?estimate.scratch:estimate.ram
      const reason:Reason|undefined=queue.values().next().value!==estimate?'waiting_local_memory_turn':
        total('ram')+estimate.ram>ramLimit||mb(freemem())<ramFloor+freeNeed?'waiting_local_ram':
        monitor&&!gpu?'waiting_local_vram':
        !cpuOnly&&!budget&&active.size>0?'waiting_local_shared_gpu':
        (budget&&total('vram')+estimate.vram>budget)||(gpu&&gpu.free<freeNeed)?'waiting_local_vram':undefined
      if(!reason){
        if(previous)notify?.('local_memory_ready')
        active.add(estimate)
        return ()=>{active.delete(estimate)}
      }
      if(previous!==reason)notify?.(reason)
      previous=reason
      if(Date.now()-started>=90000)throw new Problem(409,'LOCAL_MEMORY_TIMEOUT')
      await delay(350,undefined,{signal})
    }
  }finally{queue.delete(estimate)}
}

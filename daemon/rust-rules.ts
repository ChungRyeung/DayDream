import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process'
import {isDeepStrictEqual} from 'node:util'
import {join} from 'node:path'
import {localBinary} from './native-pipe.ts'
import {encodeRule,decodeRule} from './rust-wire.ts'

type Request={resolve:(x:unknown)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}
const statistics=new Map<string,{matched:number;different:number;fallback:number}>()
let worker:Worker|undefined,unavailableUntil=0
const offline=()=>Error('RULES_UNAVAILABLE')

class Worker{
  process:ChildProcessWithoutNullStreams
  pending:Request[]=[]
  private header=Buffer.alloc(4)
  private part:Buffer=this.header
  private filled=0
  idle?:NodeJS.Timeout
  constructor(){
    const root=process.env.SystemRoot??'C:\\Windows'
    const child=this.process=spawn(localBinary('Rules'),[],{
      stdio:'pipe',windowsHide:true,shell:false,cwd:join(root,'System32'),
      env:{SystemRoot:root,WINDIR:root,PATH:join(root,'System32')}
    })
    child.stderr.resume()
    for(const s of [child,child.stdin,child.stdout,child.stderr])s.once('error',()=>this.stop(true))
    child.once('exit',()=>this.stop(true))
    child.stdout.on('data',(chunk:Buffer)=>{
      let offset=0
      while(offset<chunk.length){
        if(!this.pending.length)return this.stop(true)
        const copied=chunk.copy(this.part,this.filled,offset)
        this.filled+=copied
        offset+=copied
        if(this.filled<this.part.length)return
        this.filled=0
        if(this.part===this.header){
          const n=this.header.readUInt32LE(0)
          if(n>4194304)return this.stop(true)
          if(n===0){
            // An unsupported operation has an empty response, not a lost pipe.
            const r=this.pending.shift()!
            clearTimeout(r.timer)
            r.reject(Error('RULE_CONTRACT'))
            continue
          }
          this.part=Buffer.allocUnsafe(n)
          continue
        }
        const frame=this.part
        this.part=this.header
        const r=this.pending.shift()!
        clearTimeout(r.timer)
        try{r.resolve(decodeRule(frame))}catch{r.reject(Error('RULE_CONTRACT'))}
      }
      if(!this.pending.length){
        this.idle=setTimeout(()=>this.stop(false),process.env.NODE_TEST_CONTEXT?350:30000)
        this.idle.unref()
        // A short-lived CLI must not keep Node alive for the daemon idle timeout.
        child.unref()
        for(const s of [child.stdin,child.stdout,child.stderr])if('unref' in s&&typeof s.unref==='function')s.unref()
      }
    })
  }
  request(frame:Buffer):Promise<unknown>{
    if(this.pending.length>=128||this.process.stdin.writableLength>8388608)return Promise.reject(offline())
    clearTimeout(this.idle)
    return new Promise((resolve,reject)=>{
      this.pending.push({resolve,reject,timer:setTimeout(()=>this.stop(true),4500)})
      try{this.process.stdin.write(frame)}catch{this.stop(true)}
    })
  }
  stop(failed:boolean){
    if(worker!==this)return
    worker=undefined
    if(failed)unavailableUntil=Date.now()+2000
    clearTimeout(this.idle)
    for(const p of this.pending.splice(0)){clearTimeout(p.timer);p.reject(offline())}
    this.process.stdin.destroy()
    this.process.kill()
  }
}
export function closeRules(){worker?.stop(false)}
export function rulesPid(){return worker?.process.pid}
export function ruleStats(){return [...statistics].map(([name,s])=>({name,...s}))}
export async function rustRule(operation:string,input:unknown):Promise<unknown>{
  if(process.env.DAYDREAM_RUST_RULES==='off'||Date.now()<unavailableUntil)throw offline()
  const frame=encodeRule(operation,input)
  if(!worker){
    try{worker=new Worker()}catch{unavailableUntil=Date.now()+5000;throw offline()}
  }
  return worker.request(frame)
}
// The pure result may be replaced, the operation that produced it is never retried.
export async function compareRule<T>(operation:string,input:unknown,legacy:T):Promise<T>{
  const counts=statistics.get(operation)??{matched:0,different:0,fallback:0}
  statistics.set(operation,counts)
  try{
    const value=await rustRule(operation,input)
    if(isDeepStrictEqual(value,legacy)){counts.matched++;return value as T}
    counts.different++
  }catch{counts.fallback++}
  return legacy
}

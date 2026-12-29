// Private job transport for a persistent, read-only stdio server. The provider
// adapter still owns authorization, the JSON protocol and all output limits.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { checkExecution, executionBinary, executionSignal, quarantineExecution, registerProcess, toolIdentity } from './rust-host.ts'
import { encodeManaged } from './runner.ts'

type Options = {cwd:string;env:NodeJS.ProcessEnv;signal:AbortSignal;timeoutMs:number;fingerprint?:string}
export type DuplexServer = Pick<ChildProcessWithoutNullStreams,'stdin'|'stdout'|'stderr'|'exitCode'> & {
  kill():boolean
  on(event:'error'|'close',listener:()=>void):unknown
  once(event:'close',listener:()=>void):unknown
}
const fault=(code:string)=>Object.assign(new Error(code),{code})

export async function managedDuplex(exe:string,args:string[],opts:Options) {
  const helper=executionBinary('Job')
  if(!helper||!Number.isSafeInteger(opts.timeoutMs)||opts.timeoutMs<1||opts.timeoutMs>0x7fffffff)
    throw fault('JOB_FAILED')
  const parent=executionSignal()
  const signal=parent?AbortSignal.any([parent,opts.signal]):opts.signal
  const fingerprint=opts.fingerprint??toolIdentity(exe)
  function check(){
    checkExecution()
    if(signal.aborted)throw fault('CANCELLED')
    if(toolIdentity(exe)!==fingerprint)throw fault('PROFILE_CHANGED')
  }
  check()
  const request=encodeManaged(exe,args,opts)
  const header=Buffer.alloc(8)
  header.write('DDX6')
  header.writeUInt32LE(opts.timeoutMs,4)
  const root=process.env.SystemRoot??'C:\\Windows', cwd=join(root,'System32')
  const worker=spawn(helper,[],{cwd,env:{SystemRoot:root,WINDIR:root,PATH:cwd},windowsHide:true,shell:false,stdio:'pipe'})
  const ready=Promise.withResolvers<void>()
  const ended=Promise.withResolvers<void>()
  const registration=Buffer.alloc(8)
  const stdout=new PassThrough()
  let release:Promise<()=>void>|undefined
  let bytes=0,remaining=16*1024*1024,approved=false,closed=false,stopped=false,loss=false
  let error:unknown
  let forced:NodeJS.Timeout|undefined
  let grace:NodeJS.Timeout|undefined
  const stdin=new Writable({
    write(chunk:Buffer,_encoding,done){
      if(closed||stopped||!approved||!chunk.length||chunk.length>Math.min(remaining,4194304))
        return done(fault('JOB_FAILED'))
      remaining-=chunk.length
      const size=Buffer.alloc(4)
      size.writeUInt32LE(chunk.length)
      worker.stdin.write(size)
      worker.stdin.write(chunk,done)
    },
    final(done){
      if(closed||stopped)return done()
      // A zero frame closes only the server's stdin. Control EOF remains
      // available for cancellation if it ignores the graceful close.
      worker.stdin.write(Buffer.alloc(4),done)
      grace=setTimeout(stop,1500)
    },
  })
  const proc=Object.assign(new EventEmitter(),{
    stdin,stdout,stderr:worker.stderr,exitCode:null as number|null,
    kill:()=>{stop();return true},
    async shutdown(){
      if(!stdin.writableEnded&&!stdin.destroyed)stdin.end()
      await ended.promise
      if(loss)throw fault('JOB_UNKNOWN')
    },
  })
  function stop(){
    if(closed||stopped)return
    stopped=true
    worker.stdin.end()
    forced=setTimeout(()=>{
      loss=true
      quarantineExecution()
      worker.kill()
      finish(null)
    },8000)
  }
  function lost(){
    loss=true
    stop()
  }
  const abort=()=>{error??=fault('CANCELLED');stop()}
  const deadline=setTimeout(()=>{error??=fault('TIMEOUT');stop()},opts.timeoutMs)
  signal.addEventListener('abort',abort,{once:true})
  async function finish(status:number|null){
    if(closed)return
    closed=true
    signal.removeEventListener('abort',abort)
    clearTimeout(deadline)
    clearTimeout(grace)
    clearTimeout(forced)
    if(worker.pid&&(status===null||![0,41,43,45,46].includes(status)||(status===41&&bytes!==0)))loss=true
    if(!loss){
      const reap=await release?.catch(()=>undefined)
      try{reap?.()}catch{loss=true}
    }
    if(loss)quarantineExecution()
    proc.exitCode=status??-1
    if(!approved)ready.reject(loss?fault('JOB_UNKNOWN'):error??fault(status===45?'TIMEOUT':'JOB_FAILED'))
    stdin.destroy()
    stdout.end()
    ended.resolve()
    proc.emit('close',proc.exitCode)
  }
  async function authorize(pid:number){
    try{
      release=registerProcess(pid)
      await release
      if(closed||stopped)return
      check()
      approved=true
      worker.stdin.write(Buffer.of(1))
      ready.resolve()
    }catch(e){error=e;stop()}
  }
  stdin.on('error',stop)
  stdout.on('error',stop)
  worker.stdin.on('error',stop)
  worker.stdout.on('error',lost)
  worker.stderr.on('error',lost)
  worker.once('error',()=>worker.pid?lost():void finish(41))
  worker.once('close',status=>void finish(status))
  worker.stdout.on('data',(chunk:Buffer)=>{
    if(stopped)return
    if(approved){
      if(!stdout.write(chunk)){
        worker.stdout.pause()
        stdout.once('drain',()=>worker.stdout.resume())
      }
      return
    }
    if(chunk.length>8-bytes)return lost()
    bytes+=chunk.copy(registration,bytes)
    if(bytes<8)return
    const pid=registration.readUInt32LE(4)
    if(!pid||registration.toString('latin1',0,4)!=='DDRG')return lost()
    void authorize(pid)
  })
  worker.stdin.write(header)
  worker.stdin.write(request)
  await ready.promise
  return proc
}

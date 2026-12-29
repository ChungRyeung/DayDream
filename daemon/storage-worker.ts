// The main thread waits only for its own SQLite reply. Other daemon callbacks
// cannot interleave while a claim is open. This worker never runs project code.
import {spawn} from 'node:child_process'
import {join} from 'node:path'
import {type MessagePort, parentPort, workerData} from 'node:worker_threads'

const {port,latch}=workerData as {port:MessagePort;latch:Int32Array}
const root=process.env.SystemRoot??'C:\\Windows',cwd=join(root,'System32')
const max=128*1024*1024
const hosts=new Map<number,ReturnType<typeof connect>>()
type Request={id:number;exe?:string;frame:Uint8Array;closing:boolean}
function reply(frame?:Buffer){
  if(frame)port.postMessage(frame,[frame.buffer as ArrayBuffer])
  else port.postMessage(null)
  Atomics.store(latch,0,1)
  Atomics.notify(latch,0)
}
function connect(id:number,exe:string){
  const child=spawn(exe,[],{stdio:'pipe',windowsHide:true,shell:false,cwd,
    env:{SystemRoot:root,WINDIR:root,PATH:cwd}})
  child.stderr.resume()
  let pending=false,closing=false,dead=false,opening=true
  let frame:Buffer=Buffer.alloc(4),filled=0,header=true
  const lost=()=>{
    if(dead)return
    dead=true
    hosts.delete(id)
    // Losing an idle instance-lock holder is just as serious as losing the
    // writer. Stop all further work, including a different pending connection.
    if(!closing){
      Atomics.store(latch,1,1)
      parentPort?.postMessage('lost')
    }
    child.stdin.destroy()
    if(child.exitCode===null)child.kill()
    if(pending){pending=false;reply()}
  }
  for(const stream of [child,child.stdin,child.stdout,child.stderr])stream.on('error',lost)
  child.once('close',lost)
  child.stdout.on('data',(chunk:Buffer)=>{
    let at=0
    while(at<chunk.length){
      if(!pending)return lost()
      const n=chunk.copy(frame,filled,at)
      filled+=n;at+=n
      if(filled!==frame.length)return
      filled=0
      if(header){
        const len=frame.readUInt32LE()
        if(len<5||len>max)return lost()
        frame=Buffer.allocUnsafeSlow(len)
        header=false
        continue
      }
      if(at!==chunk.length)return lost()
      const result=frame
      if(opening){
        if(result.readInt32LE()!==0)closing=true
        Atomics.store(latch,2,child.pid??0)
      }
      opening=false
      pending=false
      frame=Buffer.alloc(4)
      header=true
      if(closing){
        hosts.delete(id)
        child.stdin.end()
      }
      reply(result)
    }
  })
  return (request:Request)=>{
    if(dead||pending||closing)return reply()
    pending=true
    closing=request.closing
    try{child.stdin.write(request.frame)}catch{lost()}
  }
}
port.on('message',(request:Request)=>{
  const {id,exe}=request
  if(Atomics.load(latch,1))return reply()
  try{
    if(exe){
      if(hosts.has(id))return reply()
      hosts.set(id,connect(id,exe))
    }
    const target=hosts.get(id)
    if(!target)return reply()
    target(request)
  }catch{reply()}
})
port.on('close',()=>process.exit(0))

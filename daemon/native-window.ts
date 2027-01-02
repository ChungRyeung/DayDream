// Fixed, hash-pinned child and inherited pipes only. This module is used
// by both the connected workbench and the daemon-free recovery command.
import {spawn} from 'node:child_process'
import {join} from 'node:path'
import {Problem} from '../shared/contracts.ts'
import {localBinary} from './native-pipe.ts'
import type {Output} from './native-stream.ts'

export type BenchProcess={processId:number;closed:boolean;close():void}
type Surface={
  start():void
  receive(line:string):Promise<void>
  dispose():void
  readonly stopped?:boolean
  tick?():void
  unavailable?():void
}
export async function launchWindow(factory:(output:Output)=>Surface):Promise<BenchProcess>{
  const root=process.env.SystemRoot||'C:\\Windows'
  const child=spawn(localBinary(),['--workbench'],{
    stdio:['pipe','pipe','ignore'],shell:false,cwd:join(root,'System32'),windowsHide:false,
    env:{SystemRoot:root,WINDIR:root,PATH:join(root,'System32')},
  })
  return new Promise((resolve,reject)=>{
    let ready=false,closed=false,pending='',queued=0,work=Promise.resolve()
    let timer:NodeJS.Timeout|undefined
    const deadline=setTimeout(stop,5500)
    const output={
      busy:()=>closed||child.stdin.writableNeedDrain||child.stdin.writableLength>262144,
      send:(line:string)=>{
        if(closed)return
        if(line.length>2097152||child.stdin.writableLength+line.length>4194304){stop();return}
        child.stdin.write(line)
      },
    }
    let window:Surface
    function stop(){
      if(closed)return
      closed=true
      clearInterval(timer)
      clearTimeout(deadline)
      child.stdout.destroy()
      child.stdin.destroy()
      if(child.exitCode===null&&!child.killed)child.kill()
      if(!ready)reject(new Problem(503,'NATIVE_VIEW_UNAVAILABLE'))
      window?.dispose()
    }
    child.once('error',stop)
    child.once('exit',stop)
    child.stdin.on('error',stop)
    child.stdout.on('error',stop)
    child.stdout.on('data',(chunk:Buffer)=>{
      if(closed)return
      pending+=chunk.toString('ascii')
      const lines=pending.split('\n')
      pending=lines.pop()!
      if(pending.length>2097152)return stop()
      for(const line of lines){
        if(!ready){
          if(line!=='READY\t3'||!child.pid)return stop()
          clearTimeout(deadline)
          try{window.start()}catch{return stop()}
          if(closed)return
          ready=true
          if(window.tick)timer=setInterval(()=>{
            if(window.stopped)return stop()
            try{window.tick?.()}catch{window.unavailable?.()}
          },120)
          resolve({processId:child.pid,get closed(){return closed},close:stop})
          continue
        }
        if(line.length>2097152||++queued>192)return stop()
        work=work.then(async()=>{
          try{if(!closed)await window.receive(line)}finally{queued--}
        }).catch(stop)
      }
    })
    try{window=factory(output)}catch{stop();return}
    output.send('H\t3\n')
  })
}

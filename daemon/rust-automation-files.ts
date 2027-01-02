// Notifications shorten the delay before a full authority + digest check.
// They never supply paths, data or a grant to the workflow itself.
import {watch,realpathSync,type FSWatcher} from 'node:fs'
import {basename,dirname,join,relative,isAbsolute,sep} from 'node:path'
import {isolateProject} from './rust-host.ts'

type Source={dir:string;files:string[]}
type Wires={watchers:FSWatcher[];timer?:NodeJS.Timeout;retryAfter?:number}
export class FileWake{
  private active=new Map<string,Wires>()
  private dirty=new Set<string>()
  private wake:()=>void
  constructor(wake:()=>void){this.wake=wake}
  take(key:string){return this.dirty.delete(key)}
  private drop(key:string){
    const wire=this.active.get(key)
    if(!wire)return
    this.active.delete(key)
    for(const watcher of wire.watchers)watcher.close()
    clearTimeout(wire.timer)
    this.dirty.delete(key)
  }
  reset(keys:string[]){
    const keep=new Set(keys)
    for(const id of this.active.keys())if(!keep.has(id))this.drop(id)
  }
  subscribe(key:string,source:()=>Source){
    const prev=this.active.get(key)
    if(prev){
      if(prev.retryAfter===undefined||Date.now()<prev.retryAfter)return
      this.drop(key)
      // The watcher lost events while detached. Require a digest recheck.
      this.dirty.add(key)
    }
    const wire:Wires={watchers:[]}
    this.active.set(key,wire)
    const changed=()=>{
      if(this.active.get(key)!==wire||wire.timer)return
      wire.timer=setTimeout(()=>{
        wire.timer=undefined
        this.dirty.add(key)
        this.wake()
      },350)
      wire.timer.unref()
    }
    const lost=()=>{
      if(this.active.get(key)!==wire||wire.retryAfter!==undefined)return
      // Missing/renamed folders and overflow require a complete rescan.
      wire.retryAfter=Date.now()+10000
      for(const watcher of wire.watchers.splice(0))watcher.close()
      changed()
    }
    try{
      const {dir,files}=source()
      isolateProject(dir)
      const dirs=new Map<string,Set<string>>()
      for(const path of files){
        const full=join(dir,path),folder=dirname(full),rel=relative(dir,folder)
        if(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||relative(folder,realpathSync.native(folder)))throw Error()
        const names=dirs.get(folder)??new Set()
        names.add(basename(full).toLowerCase())
        dirs.set(folder,names)
      }
      for(const [folder,names] of dirs){
        const watcher=watch(folder,{persistent:false},(kind,name)=>{
          if(!name||kind==='rename'||names.has(name.toLowerCase()))changed()
        })
        watcher.on('error',lost)
        wire.watchers.push(watcher)
      }
    }catch{lost()}
  }
  close(){this.reset([])}
}

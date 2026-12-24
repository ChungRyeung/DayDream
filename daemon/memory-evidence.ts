import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,realpathSync,existsSync} from 'node:fs'
import {join,relative} from 'node:path'
import {looksSecret,Problem} from '../shared/contracts.ts'
import {hashBody,sha} from '../shared/local.ts'
import {approvedPath, textFile,inside} from './workspace.ts'
import type {Store} from './store.ts'
import {protectedWorkRoot} from './attempt-space.ts'

export type Locator={path:string;from:number;to:number;session?:string}
function invalid():never{throw new Problem(409,'MEMORY_SOURCE_CHANGED')}
// Resolve the session head once, when the owner pins the evidence. Future
// turns must never replace its origin, even when they use the same file.
export function memoryOrigin(store:Store,root:string,loc:Locator,sourceRun?:string){
  if(!loc.session)return {}
  const s=store.read<{head:string;epoch:number;excluded:string[];status?:string}>('session',loc.session)
  const r=store.get(sourceRun??s.head)
  if(r.hostSessionId!==loc.session||r.collected||relative(root,r.input.dir)||s.status==='deleted'||
     s.excluded.includes('history')||s.excluded.includes(loc.path)||
     ![...r.input.files,...r.input.tests].map(approvedPath).includes(loc.path))invalid()
  return {sourceRun:r.id,epoch:s.epoch}
}
export function evidence(store:Store,root:string,loc:Locator,sourceRun?:string){
  if(protectedWorkRoot(root)||inside(root,store.dir)||inside(store.dir,root))invalid()
  const path=approvedPath(loc.path)
  if(path!==loc.path||loc.to<loc.from||loc.to-loc.from>=512)invalid()
  const origin=memoryOrigin(store,root,loc,sourceRun)
  let dir=root
  if(relative(realpathSync.native(root),root))invalid()
  for(const part of path.split('/').slice(0,-1)){
    dir=join(dir,part)
    if(!lstatSync(dir).isDirectory()||existsSync(join(dir,'.git')))invalid()
  }
  const full=join(root,path),st=lstatSync(full,{bigint:true})
  if(!st.isFile()||st.nlink!==1n||st.size>131072n||relative(realpathSync.native(full),full))invalid()
  const fd=openSync(full,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  const identity=(x:typeof st)=>[x.dev,x.ino,x.nlink,x.size,x.mtimeNs,x.ctimeNs].join('/')
  try{
    const stamp=identity(st)
    if(identity(fstatSync(fd,{bigint:true}))!==stamp)invalid()
    const data=Buffer.alloc(Number(st.size)+1)
    const len=readSync(fd,data,0,data.length,0)
    if(len!==Number(st.size)||identity(lstatSync(full,{bigint:true}))!==stamp)invalid()
    const content=textFile(path,data.subarray(0,len)).content
    const lines=content.split(/\r?\n/)
    if(looksSecret(content)||loc.to>lines.length)invalid()
    return {...loc,...origin,fileHash:sha(content),excerptHash:hashBody(lines.slice(loc.from-1,loc.to))}
  }finally{closeSync(fd)}
}

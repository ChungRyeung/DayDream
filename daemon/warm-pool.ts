// Single-consumer detached checkouts. Only entries built by this process
// can be claimed. Old records may authorize cleanup of matching bytes only.
import {randomUUID} from 'node:crypto'
import {join,relative,dirname} from 'node:path'
import {lstat,mkdir,rename,readdir,rmdir,unlink,statfs} from 'node:fs/promises'
import {z} from 'zod'
import type {FastifyInstance,FastifyRequest} from 'fastify'
import type {Store} from './store.ts'
import {Problem} from '../shared/contracts.ts'
import {mirrorStamp} from './snapshot-cache.ts'
import {requiresLocalInference} from './provider-policy.ts'
import {assertProjectAttempt} from './project-policy.ts'
import {protectedWorkRoot} from './attempt-space.ts'

type Slot={id:string;key:string;hash:string;head:string;expires:number;bytes:number}
type Check=(path:string)=>Promise<string>
const active=new Map<string,Slot>()
const claimed=new Set<string>()
const ledger='warm-checkouts'
const pathFor=(root:string,id:string)=>{
  if(!/^[0-9a-f-]{36}$/.test(id))throw new Error('INVALID_POOL_ID')
  return join(root,'ready-'+id)
}
async function exact(path:string,check:Check){
  if(relative(await check(path),path))throw new Error('POOL_PATH_CHANGED')
}
async function matches(path:string,slot:Slot,check:Check){
  await exact(path,check)
  if((await mirrorStamp(path)).hash!==slot.hash)throw new Error('POOL_CONTENT_CHANGED')
}
async function clearOwned(path:string,check:Check){
  await exact(path,check)
  for(const item of await readdir(path,{withFileTypes:true})){
    const p=join(path,item.name)
    if(item.isDirectory())await clearOwned(p,check)
    else if(item.isFile()&&(await lstat(p)).nlink===1)await unlink(p)
    else throw new Error('POOL_CONTENT_CHANGED')
  }
  await rmdir(path)
}
const record=(store:Store)=>store.find<Slot[]>(ledger,'owned')??[]
const forget=(store:Store,id:string)=>store.save(ledger,'owned',record(store).filter(x=>x.id!==id))
export async function takeWarm(store:Store,root:string,key:string,target:string,check:Check){
  if(root!==join(store.dir,'cache'))return
  for(const [path,slot] of active){
    if(slot.key!==key||slot.expires<=Date.now()||pathFor(root,slot.id)!==path)continue
    active.delete(path)
    claimed.add(path)
    try{
      await matches(path,slot,check)
      await exact(dirname(target),check)
      try{await lstat(target);throw new Error('POOL_TARGET_EXISTS')}
      catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
      if(slot.expires<=Date.now())return
      await rename(path,target)
    }catch{return}finally{claimed.delete(path)}
    // Once moved, any unexpected mutation aborts this attempt.
    forget(store,slot.id)
    await matches(target,slot,check)
    return {detachedHead:slot.head,cache:'prepared' as const,cacheBytes:slot.bytes}
  }
}
export function registerWarmPool(app:FastifyInstance,store:Store,key:(r:FastifyRequest)=>string,param:(r:FastifyRequest)=>string){
  const root=join(store.dir,'cache')
  let busy=false,closing=false
  const sweep=async(check:Check,all=false,only?:string)=>{
    for(const slot of record(store)){
      const path=pathFor(root,slot.id)
      if(only&&only!==slot.key)continue
      if(!all&&active.has(path)&&slot.expires>Date.now())continue
      if(claimed.has(path))continue
      active.delete(path)
      try{
        await matches(path,slot,check)
        await clearOwned(path,check)
        forget(store,slot.id)
      }catch(e){
        if((e as NodeJS.ErrnoException).code==='ENOENT')forget(store,slot.id)
        // Changed folders are quarantined. Do not remove unrecognized files.
      }
    }
  }
  const periodic=async()=>{
    if(busy||closing||store.recoveryOnly)return
    busy=true
    try{await sweep((await import('./workspace.ts')).checkedDirectory)}
    finally{busy=false}
  }
  const timer=setInterval(()=>void periodic().catch(()=>{}),60000)
  timer.unref()
  app.addHook('onClose',async()=>{
    closing=true
    clearInterval(timer)
    if(!busy&&!store.recoveryOnly)await sweep((await import('./workspace.ts')).checkedDirectory,true)
  })
  const status=(hash:string)=>({
    ready:record(store).filter(x=>x.key===hash&&active.has(pathFor(root,x.id))&&x.expires>Date.now())
      .map(({expires,bytes})=>({expires,bytes})),
    held:record(store).filter(x=>x.key===hash&&!active.has(pathFor(root,x.id))).length
  })
  const path='/api/runs/:id/prepared-copies'
  const read=(req:FastifyRequest)=>{
    const r=store.get(param(req))
    if(requiresLocalInference()||r.input.automation||r.input.localInference||protectedWorkRoot(r.input.dir))
      throw new Problem(403,'PC_ONLY')
    return r
  }
  app.get(path,async req=>status(read(req).input.expectedHash))
  app.post(path,async req=>{
    const r=read(req),hash=r.input.expectedHash
    const body=z.strictObject({count:z.number().int().min(0).max(3),stateVersion:z.number().int()}).parse(req.body)
    if(busy||closing)throw new Problem(409,'POOL_BUSY')
    if(body.stateVersion!==r.stateVersion)throw new Problem(409,'STALE_STATE')
    const request=key(req)
    if(!store.claim(request,'prepare-copies',r.id,body,()=>({id:r.id})).fresh)return status(hash)
    busy=true
    try{
      const {checkedDirectory:check,writeCopy,collectSelection,inside,initDetached,verifyCopy}=await import('./workspace.ts')
      await sweep(check,!body.count,body.count?undefined:hash)
      if(!body.count)return status(hash)
      if(!r.workspace||r.collected)throw new Problem(409,'POOL_UNAVAILABLE')
      assertProjectAttempt(store,r)
      const selection={...r.input,files:[...r.input.files,...r.input.tests]}
      const {preview,files}=await collectSelection(selection)
      if(!preview.head||preview.baseHash!==hash||inside(preview.root,store.dir)||inside(store.dir,preview.root))
        throw new Problem(409,'BASE_CHANGED')
      await exact(store.dir,check)
      await mkdir(root,{recursive:true,mode:0o700})
      await exact(root,check)
      const fs=await statfs(root)
      if(fs.bsize*fs.bavail<32*1024*1024)throw new Problem(409,'INSUFFICIENT_SPACE')
      for(let i=status(hash).ready.length;i<body.count;i++){
        if(closing||record(store).length>=8)throw new Problem(409,'POOL_FULL')
        const id=randomUUID(),folder=pathFor(root,id)
        await exact(root,check)
        await writeCopy(folder,files)
        try{
          await exact(folder,check)
          const head=await initDetached(folder,files)
          await verifyCopy(folder,files,true)
          const stamp=await mirrorStamp(folder)
          if((await collectSelection(selection)).preview.baseHash!==hash)throw new Problem(409,'BASE_CHANGED')
          const slot={id,key:hash,head,...stamp,expires:Date.now()+15*60000}
          store.save(ledger,'owned',[...record(store),slot])
          active.set(folder,slot)
        }catch(e){await clearOwned(folder,check).catch(()=>{});throw e}
      }
      return status(hash)
    }finally{busy=false}
  })
}

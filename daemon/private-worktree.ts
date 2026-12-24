import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, readdirSync, rmdirSync, rmSync, unlinkSync } from 'node:fs'
import { lstat, mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { hashBody, sha } from '../shared/local.ts'
import { active, Problem } from '../shared/contracts.ts'
import { attemptRoot } from './attempt-space.ts'
import { mirrorStamp } from './snapshot-cache.ts'
import { checkedDirectory, gitPlumbing, readSelectedFile, verifyCopy, writeCopy, type TextFile } from './workspace.ts'
import type { Store } from './store.ts'

export type CheckoutOwner={store:Store;runId:string}
type Borrow={objects:string;init:(mirror:string,files:TextFile[],objects:string)=>Promise<string>}
type Item={path:string;identity:string;directory:boolean}
type Stage='allocating'|'attaching'|'locked'|'unlocking'|'removing'|'cleanup'|'released'
type Lease={
  runId:string; attemptId:string; owner:string; epoch:string; stage:Stage; at:string
  attemptIdentity:string; head:string; mirrorHash?:string; ticketIdentity?:string
  registration?:{tree:string;admin:string;checkout:string;adminHash:string}
  files:{path:string;hash:string}[]
  borrow?:{sourceHead:string;objects:string;identity:string;inventory?:Item[]}
  changes:{stage:Stage;at:string}[]
}
const table='worktree-lease'
function safe(value:unknown):asserts value {
  if(!value)throw new Problem(409,'PRIVATE_WORKTREE_HELD')
}
function exists(path:string) {
  try {lstatSync(path);return true}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e}
}
async function stamp(path:string) {
  safe(!relative(await checkedDirectory(path),path))
  const s=await lstat(path,{bigint:true})
  safe(s.isDirectory())
  return [s.dev,s.ino,s.birthtimeNs].join(':')
}
function entry(root:string,path:string):Item {
  const name=join(root,path)
  const s=lstatSync(name,{bigint:true})
  safe(!s.isSymbolicLink()&&!relative(name,realpathSync.native(name)))
  const id=[s.dev,s.ino,s.birthtimeNs].join(':')
  if(s.isDirectory())return {path,identity:id,directory:true}
  safe(s.isFile()&&s.nlink===1n&&s.size<=1048576n)
  const hash=sha(readFileSync(name))
  const after=lstatSync(name,{bigint:true})
  safe(s.ino===after.ino&&s.dev===after.dev&&s.ctimeNs===after.ctimeNs&&s.size===after.size)
  return {path,identity:[id,s.ctimeNs,hash].join(':'),directory:false}
}
function inventory(root:string) {
  const items:Item[]=[], pending=['']
  while(pending.length) {
    const item=entry(root,pending.pop()!)
    items.push(item)
    if(item.directory) {
      const names=readdirSync(join(root,item.path))
      safe(items.length+pending.length+names.length<=2048)
      for(const n of names) pending.push(item.path?item.path+'/'+n:n)
    }
  }
  return items.sort((a,b)=>b.path.length-a.path.length||(a.path<b.path?-1:a.path>b.path?1:0))
}
const text=async(root:string,path:string)=>(await readSelectedFile(root,path)).file.content.trim()
function paths(root:string,l:Lease) {
  safe(/^[a-f0-9-]{36}$/.test(l.epoch))
  const parent=l.borrow?join(root,'prepare-'+l.epoch):root
  const mirror=join(parent,'b'), common=join(mirror,'.git'), own=join(parent,'wt')
  const admin=join(common,'worktrees','wt'), ticket=join(root,'.ac-private-worktree')
  const lock='DayDream '+l.epoch
  const marker=JSON.stringify({owner:l.owner,attempt:l.attemptId,epoch:l.epoch,borrow:!!l.borrow})
  return {parent,mirror,common,own,admin,ticket,lock,marker}
}
function save(l:Lease,stage:Stage,store?:Store) {
  l.at=new Date().toISOString()
  l.stage=stage
  l.changes.push({stage,at:l.at})
  store?.save(table,l.runId,l)
}
async function assertOwner(root:string,l:Lease,store?:Store) {
  safe(l.attemptIdentity===await stamp(root))
  if(store) {
    const run=store.get(l.runId)
    safe(l.owner===store.profileId&&l.attemptId===run.attemptId&&!relative(root,attemptRoot(store,l.attemptId)))
    safe(await text(root,'.ac-attempt')===l.attemptId)
    safe(hashBody(store.read(table,l.runId))===hashBody(l))
  }
  const {marker,ticket}=paths(root,l)
  if(l.stage==='cleanup' && !exists(ticket))return
  safe(!!l.ticketIdentity&&entry(root,basename(ticket)).identity===l.ticketIdentity)
  safe(await text(root,basename(ticket))===marker)
}
async function assertObjects(l:Lease) {
  if(!l.borrow)return
  const {objects,identity}=l.borrow
  safe(await stamp(objects)===identity)
  safe(!exists(join(objects,'info','alternates'))&&!exists(join(objects,'info','http-alternates')))
}
function registration(own:string,admin:string) {
  const entries=inventory(admin).filter(e=>e.path!=='locked')
  // Git may create an empty per-worktree refs directory. Inventory includes
  // descendants too, so a ref (or a file named refs) still blocks removal.
  safe(entries.every(e=>e.directory
    ? ['','logs','refs'].includes(e.path)
    : ['HEAD','index','gitdir','commondir','ORIG_HEAD','logs/HEAD'].includes(e.path)))
  return {tree:entry(dirname(admin),'').identity,admin:entry(admin,'').identity,
    checkout:hashBody(inventory(own)),adminHash:hashBody(entries)}
}
async function inspect(root:string,l:Lease,store?:Store) {
  safe(l.stage!=='released'&&l.stage!=='allocating'&&l.mirrorHash)
  await assertOwner(root,l,store)
  const {parent,mirror,common,admin,own,lock}=paths(root,l)
  if(l.stage==='cleanup') {
    if(l.borrow) {
      const known=new Map(l.borrow.inventory?.map(i=>[i.path,i]))
      safe(known.size>0)
      const remaining=exists(parent)?inventory(parent):[]
      safe(remaining.every(i=>known.has(i.path)&&hashBody(known.get(i.path))===hashBody(i)))
      return {attached:false,locked:false,remaining}
    }
    safe(!exists(own)&&!exists(admin)&&(await mirrorStamp(common)).hash===l.mirrorHash)
    return {attached:false,locked:false,remaining:[]}
  }
  safe(await stamp(common))
  const attached=exists(own)||exists(admin)
  safe((await mirrorStamp(common,attached)).hash===l.mirrorHash)
  if(!attached) {
    safe(l.stage==='attaching'||l.stage==='removing')
    return {attached:false,locked:false,remaining:[]}
  }
  await assertObjects(l)
  safe(l.registration && (await readdir(dirname(admin))).join()==='wt')
  safe(hashBody(registration(own,admin))===hashBody(l.registration))
  const pointer=await text(own,'.git')
  safe(pointer.startsWith('gitdir: ')&&resolve(pointer.slice(8))===admin)
  safe(resolve(admin,await text(admin,'commondir'))===common)
  safe(resolve(await text(admin,'gitdir'))===join(own,'.git'))
  safe(await text(admin,'HEAD')===l.head)
  const locked=exists(join(admin,'locked'))
  if(locked)safe((l.stage==='locked'||l.stage==='unlocking')&&await text(admin,'locked')===lock)
  else safe(l.stage==='unlocking'||l.stage==='removing')
  const files=await Promise.all(l.files.map(async f=>{
    const {file}=await readSelectedFile(mirror,f.path)
    safe(sha(file.content)===f.hash)
    return file
  }))
  await verifyCopy(own,files,'linked')
  await verifyCopy(mirror,files,true)
  return {attached:true,locked,remaining:[]}
}
async function release(root:string,l:Lease,store?:Store) {
  const {parent,mirror,common,own,ticket,admin}=paths(root,l)
  const run=(args:string[])=>gitPlumbing(mirror,args,[0],1024*1024,l.borrow?.objects)
  const state=await inspect(root,l,store)
  if(state.locked) {
    save(l,'unlocking',store)
    await run(['worktree','unlock',own])
  }
  if(state.attached) {
    const unlocked=await inspect(root,l,store)
    safe(unlocked.attached&&!unlocked.locked)
    save(l,'removing',store)
    await run(['worktree','remove',own])
  }
  if(l.stage!=='cleanup') {
    safe(!exists(own)&&!exists(admin)&&(await mirrorStamp(common)).hash===l.mirrorHash)
    save(l,'cleanup',store)
  }
  const {remaining}=await inspect(root,l,store)
  // A borrowed preparer can contain only our exact original mirror. Each
  // surviving item needs a recorded identity, including on a cleanup retry.
  for(const item of remaining) {
    safe(hashBody(item)===hashBody(entry(parent,item.path)))
    const name=join(parent,item.path)
    if(item.directory)rmdirSync(name)
    else if(process.platform==='win32'&&item.path.startsWith('b/.git/objects/'))rmSync(name)
    else unlinkSync(name)
  }
  await assertOwner(root,l,store)
  if(exists(ticket))await unlink(ticket)
  save(l,'released',store)
}

export async function preparePrivateBase(
  root:string,head:string,files:TextFile[],owner?:CheckoutOwner,borrow?:Borrow,
) {
  const started=Date.now(), store=owner?.store
  const l:Lease={
    runId:owner?.runId??randomUUID(),attemptId:basename(root),owner:store?.profileId??'ephemeral',
    epoch:randomUUID(),stage:'allocating',at:'',attemptIdentity:await stamp(root),head,
    files:files.map(f=>({path:f.path,hash:sha(f.content)})),changes:[],
    borrow:borrow?{sourceHead:head,objects:borrow.objects,identity:await stamp(borrow.objects)}:undefined,
  }
  const {parent,mirror,common,own,admin,ticket,marker,lock}=paths(root,l)
  if(store) {
    safe(!store.find(table,l.runId)&&store.get(l.runId).attemptId===l.attemptId)
    safe(!relative(attemptRoot(store,l.attemptId),root)&&await text(root,'.ac-attempt')===l.attemptId)
  }
  safe(!exists(own)&&!exists(ticket)&&(!borrow||!exists(parent)))
  save(l,'allocating',store)
  try {
    await writeFile(ticket,marker,{flag:'wx',mode:0o600,flush:true})
    l.ticketIdentity=entry(root,basename(ticket)).identity
    if(borrow&&l.borrow) {
      await assertObjects(l)
      await mkdir(parent,{mode:0o700})
      await writeCopy(mirror,files)
      l.head=await borrow.init(mirror,files,borrow.objects)
      l.borrow.inventory=inventory(parent)
    }
    safe(/^[0-9a-f]{40,64}$/.test(l.head))
    const before=await mirrorStamp(common)
    l.mirrorHash=before.hash
    save(l,'attaching',store)
    await assertOwner(root,l,store)
    const run=(args:string[])=>gitPlumbing(mirror,args,[0],1024*1024,borrow?.objects)
    safe((await run(['rev-parse','HEAD'])).toString().trim()===l.head)
    await run(['-c','core.attributesFile='+(process.platform==='win32'?'NUL':'/dev/null'),
      'worktree','add','--lock','--reason',lock,'--detach','--quiet',own,l.head])
    l.registration=registration(own,admin)
    save(l,'locked',store)
    safe((await inspect(root,l,store)).locked)
    const checkout=await Promise.all(files.map(async f=>(await readSelectedFile(own,f.path)).file))
    await writeCopy(join(root,'a'),checkout)
    await verifyCopy(join(root,'a'),files)
    let borrowedBytes=0
    if(borrow)for(const f of files) {
      const oid=createHash('sha1').update('blob '+Buffer.byteLength(f.content)+'\0').update(f.content).digest('hex')
      if(!exists(join(common,'objects',oid.slice(0,2),oid.slice(2)))) borrowedBytes+=Buffer.byteLength(f.content)
    }
    await release(root,l,store)
    return {preparationMs:Date.now()-started,mirrorBytes:before.bytes,
      checkoutBytes:checkout.reduce((n,f)=>n+Buffer.byteLength(f.content),0),
      ...(borrow?{borrowedBytes}:{})}
  } catch { throw new Problem(409,'PRIVATE_WORKTREE_HELD') }
}

function summary(l:Lease) {
  return {runId:l.runId,attemptId:l.attemptId,stage:l.stage,updated:l.at,borrowed:!!l.borrow,changes:l.changes}
}
export function heldWorktrees(store:Store) {
  return store.keys(table).map(k=>store.read<Lease>(table,k)).map(summary).sort((a,b)=>b.updated.localeCompare(a.updated))
}
const releasing=new Set<string>()
export async function releaseWorktree(store:Store,runId:string,confirm?:string,key?:string) {
  safe(!releasing.has(runId))
  releasing.add(runId)
  try {
    const run=store.get(runId), l=store.read<Lease>(table,runId)
    safe(!active.includes(run.state)&&run.state!=='applying'&&runId===l.runId&&l.attemptId===run.attemptId)
    const root=attemptRoot(store,run.attemptId)
    const state=await inspect(root,l,store)
    const fingerprint=hashBody([l,state,run.stateVersion])
    if(!confirm)return {...summary(l),attached:state.attached,locked:state.locked,
      scratchEntries:state.remaining.length,fingerprint}
    safe(key&&confirm===fingerprint&&store.get(runId).stateVersion===run.stateVersion)
    const claim=store.claim(key,'worktree-release',runId,{confirm},()=>({id:runId}))
    safe(claim.fresh)
    await release(root,l,store)
    return summary(l)
  } finally {releasing.delete(runId)}
}

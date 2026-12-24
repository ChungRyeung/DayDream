import type { FastifyInstance, FastifyRequest } from 'fastify'
import { lstatSync, realpathSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { id, Problem, type ReceiptView, type Run } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import { z } from '../shared/flow.ts'
import type { Engine } from './engine.ts'
import type { Store } from './store.ts'
import { inside } from './workspace.ts'
import type { Receipt as FileReceipt } from './file-operations.ts'

// This is separate from automatic workspace cleanup. An expired retention
// date is advisory. Retirement always requires an explicit, fresh PC claim.
const day=86400000
const policyKey='backup-retention'
const noteKey='backup-notice'
const digest=z.string().regex(/^[0-9a-f]{64}$/)
const rule=z.strictObject({
  revision:z.number().int().nonnegative(),
  days:z.number().int().min(0).max(3650),
  warning:z.number().int().min(1).max(90),
  capacityMiB:z.number().int().min(0).max(1048576),
})
type Policy=z.infer<typeof rule>
type Notice={revision:number;scheduled:number;due:number;version:number;hash:string}
const change=z.strictObject({
  receipt:z.union([id,z.string().regex(/^file-[a-f0-9-]{36}$/)]),
  stamp:digest,
  action:z.enum(['schedule','cancel','retire','cleanup']),
  confirmation:z.string().max(64).optional(),
})
const policy=(s:Store)=>s.find<Policy>(policyKey,'default')??{revision:0,days:0,warning:7,capacityMiB:0}
const stale=():never=>{throw new Problem(409,'BACKUP_PREVIEW_STALE')}

// The client never supplies a path. Bind approval to both the receipt and
// the actual single-link file, including its identity, timestamps and size.
function fileInfo(s:Store,r:ReceiptView,root:string) {
  if(!id.safeParse(r.id).success||!r.backupHash)throw Error('BACKUP_UNSAFE')
  const dir=resolve(s.dir,'backups')
  const path=join(dir,r.id+'.json')
  if(dirname(path)!==dir || inside(root,path) || inside(dir,root))throw Error('BACKUP_UNSAFE')
  const parent=lstatSync(dir,{bigint:true})
  if(!parent.isDirectory()||parent.isSymbolicLink()||relative(realpathSync.native(dir),dir))throw Error('BACKUP_UNSAFE')
  let stat
  try {stat=lstatSync(path,{bigint:true})}
  catch(error) {
    if((error as NodeJS.ErrnoException).code==='ENOENT'&&r.backupExpiredAt)return
    throw error
  }
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1n||stat.size>8388608n||stat.size<=0n||
    relative(realpathSync.native(path),path))throw Error('BACKUP_UNSAFE')
  return {path, bytes:Number(stat.size), identity:[parent.dev,parent.ino,stat.dev,stat.ino,stat.size,stat.ctimeNs].join(':')}
}
const terminal=['applied','undone','failed_rolled_back','aborted_before_write']
function eligibility(engine:Engine,run:Run,r:ReceiptView) {
  if(engine.stopped||engine.writer.busy.has(r.id)||engine.slots.has(run.id))return '실행 중'
  if(run.receiptId!==r.id||run.receiptState!==r.state||r.postTest==='running'||
    !terminal.includes(r.state)||run.state==='recovery_required'||run.state==='applying'||
    run.editLease||run.paused||engine.store.pending(run.id))return '복구 또는 미완료 작업 보호'
  try {engine.writer.registry.check(run.input.dir)}
  catch {return '프로젝트 잠금 보호'}
  return ''
}
function describe(engine:Engine,r:ReceiptView,p:Policy,now:number){
  const {store}=engine
  const run=store.get(r.runId)
  let blocked=eligibility(engine,run,r), file
  try{file=fileInfo(store,r,run.input.dir)}
  catch{blocked='소유 파일 확인 불가'}
  const created=Date.parse(r.createdAt)
  if(!Number.isFinite(created))blocked='생성 시각 미확인'
  const proposed=created+p.days*day
  const n=store.find<Notice|null>(noteKey,r.id)
  const notice=n&&n.revision===p.revision&&n.version===r.version&&n.hash===r.backupHash?n:undefined
  const expired=r.backupExpiredAt
  const due=p.days && !expired && Number.isFinite(proposed)?(notice?.due??proposed):undefined
  const status=blocked?'protected':expired?(file?'deferred':'retired'):
    !p.days?'retained':notice?(notice.due<=now?'ready':'scheduled'):
    proposed<=now?'overdue':proposed-p.warning*day<=now?'soon':'retained'
  const actions:string[]=[]
  if(notice&&!expired)actions.push('cancel')
  if(!blocked&&file) {
    if(expired)actions.push('cleanup')
    else if(status==='ready')actions.push('retire')
    else if(p.days&&!notice)actions.push('schedule')
  }
  const stamp=hashBody([store.profileId,r.id,r.version,r.backupHash,run.id,run.stateVersion,p,notice,file?.identity,expired,actions])
  return {
    receipt:r.id,run:run.id,createdAt:r.createdAt,state:r.state,bytes:file?.bytes??0,
    undo:!expired&&r.state==='applied',status,blocked,due,expired,actions,stamp,
  }
}
function fileRow(engine:Engine,r:FileReceipt,p:Policy,now:number){
  const store=engine.store,expired=r.backupExpiredAt
  const createdAt=r.history[0]?.at??r.at,created=Date.parse(createdAt)
  let blocked=engine.stopped||engine.writer.busy.has(r.id)||!Number.isFinite(created)||
    !['applied','undone','kept','aborted'].includes(r.state)?'복구 또는 미완료 작업 보호':''
  try{engine.writer.registry.check(r.plan.root)}catch{blocked='프로젝트 잠금 보호'}
  const data=store.find<unknown>('file-backup',r.id)
  if(!expired&&(!data||hashBody(data)!==r.backupHash))blocked='백업 원본 확인 불가'
  const expiredBytes=expired?0:Buffer.byteLength(JSON.stringify(data??''))
  const n=store.find<Notice|null>(noteKey,r.id)
  const notice=n&&n.revision===p.revision&&n.version===r.version&&n.hash===r.backupHash?n:undefined
  const due=p.days&&!expired&&Number.isFinite(created)?(notice?.due??created+p.days*day):undefined
  const status=expired?'retired':blocked?'protected':!due?'retained':notice?(due<=now?'ready':'scheduled'):
    due<=now?'overdue':due-p.warning*day<=now?'soon':'retained'
  const actions=expired?[]:notice?['cancel',...(!blocked&&status==='ready'?['retire']:[])]:!blocked&&p.days?['schedule']:[]
  const stamp=hashBody([store.profileId,r.id,r.version,r.backupHash,r.plan.rootId,p,notice,expired,actions])
  return {receipt:r.id,run:r.plan.root,kind:r.plan.kind,createdAt,state:r.state,bytes:expiredBytes,
    undo:!expired&&!blocked&&r.state==='applied',status,blocked,due,expired,actions,stamp}
}
function summary(engine:Engine){
  const {store}=engine,p=policy(store),now=Date.now()
  const rows=[...store.keys('receipt').flatMap(key=>{
    const r=store.read<ReceiptView>('receipt',key)
    if(!r.backupHash||r.id!==key)return []
    return [describe(engine,r,p,now)]
  }),...store.keys('file-receipt').map(k=>fileRow(engine,store.read<FileReceipt>('file-receipt',k),p,now))]
    .sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt))
  const bytes=rows.reduce((sum,x)=>sum+x.bytes,0)
  return {policy:p,bytes,rows,
    protectedBytes:rows.filter(r=>r.blocked).reduce((sum,x)=>sum+x.bytes,0),
    readyBytes:rows.filter(r=>['ready','deferred'].includes(r.status)).reduce((sum,x)=>sum+x.bytes,0),
    near:rows.filter(r=>['scheduled','soon','overdue','ready','deferred'].includes(r.status)).length,
    over:p.capacityMiB>0&&bytes>=p.capacityMiB*1048576,
  }
}
function ownedCopy(store:Store,r:ReceiptView,root:string){
  const f=fileInfo(store,r,root)
  if(!f || sha(readFileSync(f.path))!==r.backupHash || fileInfo(store,r,root)?.identity!==f.identity)
    throw new Problem(409,'BACKUP_CHANGED')
  return f
}

export function registerBackups(app:FastifyInstance,engine:Engine,key:(req:FastifyRequest)=>string){
  const {store}=engine
  app.get('/api/backups',async(_req,reply)=>{
    reply.header('cache-control','no-store')
    return summary(engine)
  })
  app.get('/api/backups/notice',async(_req,reply)=>{
    reply.header('cache-control','no-store')
    const p=policy(store)
    if(!p.days&&!p.capacityMiB)return {near:0,over:false}
    const {near,over}=summary(engine)
    return {near,over}
  })
  app.post('/api/backups/rule',async(req)=>{
    const b=rule.parse(req.body),k=key(req)
    const {fresh,receipt}=store.claim(k,'backup-rule','profile',b,()=>{
      if(engine.stopped||policy(store).revision!==b.revision)stale()
      const next={...b,revision:b.revision+1}
      store.save(policyKey,'default',next)
      return {id:'',actionResult:next}
    })
    return fresh?store.finishExport(k,'completed',receipt.result):receipt
  })
  app.post('/api/backups/change',async(req)=>{
    const b=change.parse(req.body),k=key(req)
    if(!store.receipt(k)&&engine.stopped)throw new Problem(409,'STOPPING')
    if(b.receipt.startsWith('file-')){
      const {fresh,receipt}=store.claim(k,'backup-'+b.action,b.receipt,b,()=>{
        const r=store.read<FileReceipt>('file-receipt',b.receipt)
        const p=policy(store),now=Date.now(),row=fileRow(engine,r,p,now)
        if(r.id!==b.receipt||row.stamp!==b.stamp||!row.actions.includes(b.action))stale()
        if(b.action==='schedule'){
          const due=Math.max(Date.parse(row.createdAt)+p.days*day,now+p.warning*day)
          store.save(noteKey,r.id,{revision:p.revision,scheduled:now,due,version:r.version,hash:r.backupHash} satisfies Notice)
        }else if(b.action==='cancel')store.save(noteKey,r.id,null)
        else if(b.action==='retire'){
          if(b.confirmation!==r.id)throw new Problem(400,'BACKUP_CONFIRMATION_REQUIRED')
          r.backupExpiredAt=new Date(now).toISOString()
          r.version++
          store.save('file-receipt',r.id,r)
          store.save('file-backup',r.id,null)
          store.save(noteKey,r.id,null)
        }else stale()
        return {id:'',actionResult:{receipt:r.id,action:b.action}}
      })
      if(fresh&&b.action==='retire')engine.writer.registry.remember(store.read<FileReceipt>('file-receipt',b.receipt))
      return fresh?store.finishExport(k,'completed',{receipt:b.receipt,action:b.action}):receipt
    }
    let removal:{path:string;identity:string;root:string}|undefined
    const {fresh,receipt}=store.claim(k,'backup-'+b.action,b.receipt,b,()=>{
      const r=engine.writer.journal(b.receipt)
      if(r.id!==b.receipt||!r.backupHash)throw new Problem(409,'BACKUP_NOT_AVAILABLE')
      const p=policy(store),now=Date.now()
      const row=describe(engine,r,p,now)
      if(row.stamp!==b.stamp||!row.actions.includes(b.action))stale()
      if(b.action==='schedule'){
        const due=Math.max(Date.parse(r.createdAt)+p.days*day,now+p.warning*day)
        store.save(noteKey,r.id,{revision:p.revision,scheduled:now,due,version:r.version,hash:r.backupHash} satisfies Notice)
      }else if(b.action==='cancel')store.save(noteKey,r.id,null)
      else {
        if(b.confirmation!==r.id)throw new Problem(400,'BACKUP_CONFIRMATION_REQUIRED')
        const run=store.get(r.runId)
        if(r.root!==run.input.dir && relative(resolve(r.root),resolve(run.input.dir)))stale()
        const f=ownedCopy(store,r,r.root)
        if(describe(engine,r,p,now).stamp!==row.stamp)stale()
        removal={path:f.path,identity:f.identity,root:r.root}
        if(b.action==='retire'){
          r.backupExpiredAt=new Date(now).toISOString()
          r.version++
          store.save('receipt',r.id,r)
          store.save(noteKey,r.id,null)
          store.revise(r.runId,{backupExpiredAt:r.backupExpiredAt})
        }
      }
      return {id:r.runId}
    })
    if(!fresh)return receipt
    // Commit the irreversible loss of Undo first. A crash or a locked file
    // leaves a visible pending copy for explicit re-selection by the owner.
    let status='completed'
    if(removal){
      try{
        const current=engine.writer.journal(b.receipt)
        if(!current.backupExpiredAt||eligibility(engine,store.get(current.runId),current))stale()
        engine.writer.registry.remember(current)
        const f=ownedCopy(store,current,removal.root)
        if(f.identity!==removal.identity||f.path!==removal.path)stale()
        unlinkSync(f.path)
      }catch{status='deferred'}
    }
    return store.finishExport(k,status,{receipt:b.receipt,action:b.action,status})
  })
}

import {execution,executionSync,isolateProject,m7,originalWrites} from './rust-host.ts'
import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Problem, approveInput, type FileProgress, type WriteStop } from '../shared/contracts.ts'
import { checkDisk,readPrepared,policy,sensitivePath } from './review.ts'
import { testRunner } from '../web/graph.js'
import { assertCanvas } from './flow-guard.ts'
import { verifyResources } from './flow-plan.ts'
import { hashBody } from '../shared/local.ts'
import { checkedDirectory } from './workspace.ts'
import { fileBudget, probeRestoration, relocate, replaceAsset, type DiskFile } from './effects.ts'
import {
  asset, guardScope, positions, prepare, requireFile, rootId, signature, tree,
  type Backup, type FileStamp, type Plan,
} from './file-manifest.ts'
import type { Engine } from './engine.ts'
import type { GroupLease } from './ownership.ts'
import { requireWriteSpace, type WriteCost } from './attempt-space.ts'
import { codeWriteCost, type Writer } from './journal.ts'

const keySchema=z.string().regex(/^file-[a-f0-9-]{36}$/)
const path=z.string().min(1).max(512)
const selection=z.union([
  z.strictObject({kind:z.enum(['binary','move']),root:path,from:path,to:path}),
  z.strictObject({kind:z.literal('remove'),root:path,from:path}),
  z.strictObject({kind:z.enum(['undo','recover','keep']),id:keySchema}),
])
type Selection=z.infer<typeof selection>
type Action='apply'|'undo'|'recover'|'keep'
type State='pending'|'partial'|'applied'|'undone'|'aborted'|'kept'
type Decision={reserve:boolean;replace:boolean;steps:number[];end:State;interrupted:State}
type Order={indices:number[];code:boolean;pending:number[]}
type Settlement={state:Group['state'];close:boolean;release:boolean;undo:''|'complete'|'stopped'}
export type Receipt={
  request?:string
  writeStop?:WriteStop
  fileProgress?:FileProgress[]
  backupExpiredAt?:string
  id:string; version:number; state:State; plan:Plan; epoch:string; backupHash:string
  after?:FileStamp; restored?:FileStamp; problem?:string; at:string
  history:{at:string; action:Action; event:string; detail?:string}[]
}
const now=()=>new Date().toISOString()
const records='file-receipt'
const backups='file-backup'
const batch=z.strictObject({root:path,run:z.uuid().optional(),
  files:z.array(z.union([z.strictObject({kind:z.enum(['binary','move']),from:path,to:path}),
    z.strictObject({kind:z.literal('remove'),from:path})])).min(1).max(8)})
type Batch=z.infer<typeof batch>
export type Group={id:string;root:string;run?:string;state:'applying'|'stopped'|'complete'|'closed';at:string;
  version?:number;input?:Batch;lease?:GroupLease;pending?:string;scopeHash?:string;closedAt?:string
  originalPlans?:string[];previous?:{index:number;key:string}[]
  history?:{at:string;action:string;status:string;version:number;request:string;reason?:string}[]
  fingerprint:string;reason?:string;codeKey?:string;keys:string[];paths:string[][]
  undo?:{at:string;request:string;keys:string[];state:'running'|'stopped'|'complete';reason?:string}}
function summary(r:Receipt) {
  return {id:r.id,state:r.state,kind:r.plan.kind,root:r.plan.root,paths:r.plan.paths,version:r.version,
    at:r.at,problem:r.problem,writeStop:r.writeStop,backupExpiredAt:r.backupExpiredAt,
    latestFile:r.fileProgress?.at(-1)}
}
function pc(req:FastifyRequest) {
  // The server already checks the loopback Host and the PC credential. CLI
  // requests carry no browser metadata. Browser requests must be PC UI fetches.
  const h=req.headers
  if(h.origin===undefined&&h['sec-fetch-site']===undefined&&h['sec-fetch-mode']===undefined)return
  const same=h.origin==='http://'+h.host||(req.method==='GET'&&h.origin===undefined)
  if(!same||h['sec-fetch-site']!=='same-origin'||h['sec-fetch-mode']!=='cors'||h['sec-fetch-dest']!=='empty')
    throw new Problem(403,'PC_UI_ONLY')
}
function reason(error:unknown) {
  const e=error as NodeJS.ErrnoException
  for(const code of [e?.code,e?.message]) if(code && /^[A-Z][A-Z0-9_]{1,64}$/.test(code)) return code
  return 'FILE_OPERATION_INTERRUPTED'
}
function fileWriteCost(plan:Plan, action:Action, backupPending=true):WriteCost {
  const forward=action==='apply'
  const metadata=Buffer.byteLength(JSON.stringify(plan))+4096
  // Moves retain file IDs on the project volume. Their backup nevertheless
  // contains every binary file, encoded separately as base64 in the profile.
  const original=plan.kind==='move'
    ?plan.items.reduce((n,item)=>n+Math.ceil(item.bytes/3)*4+Buffer.byteLength(item.suffix)+64,0)
    :Math.ceil((plan.before.bytes??0)/3)*4
  return {
    profile:metadata+(forward&&backupPending?original:0),
    project:plan.kind==='move'?0:(plan.before.bytes??0)+(forward?(plan.candidate?.bytes??0):0),
  }
}
async function observe(r:Receipt) {
  const p=r.plan
  if(p.kind==='move') {
    const locations=await positions(p.root,p.route)
    const position=m7?await execution<{index:number;probe:number}>('groups.position',{
      route:p.route.map(path=>hashBody(path)),locations:locations.map(path=>hashBody(path)),
    },0):undefined
    requireFile(locations.length===1,'MOVE_CONFLICT')
    const current=locations[0]
    const index=position?.index??p.route.indexOf(current)
    const next=position?.probe??(index===0?1:index-1)
    requireFile(p.route[index]===current&&next===(index===0?1:index-1),'MOVE_CONFLICT')
    const {items}=await tree(p.root,current,p.route)
    await relocate(p.root,current,p.route[next],p.parents,items)
    requireFile(hashBody(items)===hashBody(p.items),'DISK_CHANGED')
    return {index,current}
  }
  const actual=signature(await asset(p.root,p.before.path))
  const verified=(forward:boolean)=>r.history.some(x=>
    (forward?x.action==='apply':x.action==='undo'||x.action==='recover') &&
    (x.event==='effect_confirmed'||x.event===(forward?'applied':'undone')))
  if(m7){
    const index=await execution<number>('groups.observe',{
      actual:hashBody(actual),before:hashBody(p.before),after:r.after?hashBody(r.after):'',
      restored:r.restored?hashBody(r.restored):'',absent:actual.bytes===null,
      existed:p.before.bytes!==null,confirmed:verified(true),reverted:verified(false),
    },0)
    return {index,current:actual}
  }
  const expected=[p.before,r.after,r.restored]
  const index=expected.findIndex(stamp=>stamp && hashBody(stamp)===hashBody(actual))
  requireFile(index>=0,'DISK_CHANGED')
  // An absent path has no file ID. An intent alone cannot distinguish
  // our removal from an editor deleting the target before COMMIT. New
  // receipts checkpoint the observed effect immediately after the OS call.
  // Completed receipts from earlier builds carry the terminal event instead.
  if(actual.bytes===null) {
    if(p.before.bytes!==null)requireFile(verified(true),'FILE_DELETION_UNCONFIRMED')
    else if(r.after||r.restored||verified(true)){
      requireFile(r.restored&&hashBody(r.restored)===hashBody(actual)&&verified(false),'FILE_DELETION_UNCONFIRMED')
      return {index:2,current:actual}
    }
  }
  return {index,current:actual}
}
// Closing a conflict never writes to the filesystem. Report even a foreign file
// or a missing endpoint without following the new object or reading its data.
async function keepObservation(plan:Plan) {
  return Promise.all((plan.kind==='move'?plan.route:[plan.before.path]).map(async name=>{
    const path=join(plan.root,name)
    await checkedDirectory(dirname(path))
    try {
      const st=await lstat(path,{bigint:true})
      return {name,id:st.dev+':'+st.ino,size:String(st.size),change:String(st.ctimeNs),
        type:st.isDirectory()?'directory':st.isFile()?'file':'other'}
    } catch(e) {
      if((e as NodeJS.ErrnoException).code==='ENOENT')return {name,missing:true}
      throw e
    }
  }))
}

export function registerFileOperations(app:FastifyInstance,engine:Engine,key:(req:FastifyRequest)=>string) {
  operations(engine,{app,key})
}

// The offline reader shares the PC implementation, including its path and
// identity guards. It cannot start a new Apply, run Undo or resume a plan.
export function recoverFileOffline(writer:Writer,id:string,keep:boolean,confirm?:string) {
  requireFile(writer.store.recoveryOnly,'DATABASE_RECOVERY_ONLY')
  return operations({writer,store:writer.store,stopped:false}).recoverOffline(id,keep,confirm)
}

function operations(
  engine:Pick<Engine,'writer'|'store'|'stopped'>,
  http?:{app:FastifyInstance;key:(req:FastifyRequest)=>string},
) {
  const app=http?.app
  function key(req:FastifyRequest) {
    requireFile(http,'DATABASE_RECOVERY_ONLY')
    return http.key(req)
  }
  const {store}=engine
  function read(id:string) { return store.read<Receipt>(records,id) }
  function generation(plan:Plan) { return store.find<string>('file-generation',plan.rootId)??'' }
  function backup(r:Receipt) {
    requireFile(!r.backupExpiredAt,'BACKUP_EXPIRED')
    const files=store.read<Backup>(backups,r.id)
    requireFile(hashBody(files)===r.backupHash,'DAMAGED_BACKUP')
    return files
  }
  function event(r:Receipt, action:Action, name:string, detail?:string) {
    r.at=now()
    r.version++
    r.history.push({at:r.at,action,event:name,detail})
    store.save(records,r.id,r)
  }
  function record(r:Receipt, action:Action, name:string, detail?:string) {
    store.tx(()=>{
      event(r,action,name,detail)
      if(r.request&&r.state!=='pending')store.settleFiles(r.request,r.state,summary(r))
    })
    engine.writer.registry.remember(r)
  }
  async function draft(input:Selection,parent?:GroupLease) {
    const {registry,busy}=engine.writer
    requireFile(!engine.stopped,'ENGINE_STOPPED')
    if(store.recoveryOnly)requireFile(!http&&(input.kind==='recover'||input.kind==='keep'),'DATABASE_RECOVERY_ONLY')
    if(!('id' in input)) {
      if(m7)isolateProject(input.root)
      await rootId(store,input.root)
      registry.check(input.root,undefined,parent)
      const prepared=await prepare(store,input)
      const {plan}=prepared
      await guardScope(store,plan)
      const view={action:'apply' as const,plan,generation:generation(plan),backupHash:hashBody(prepared.backup)}
      return {view,fingerprint:hashBody(view),prepared,receipt:undefined,observation:undefined}
    }
    const receipt=read(input.id)
    const {id,state,epoch,plan,version}=receipt
    if(m7)isolateProject(plan.root)
    requireFile(!busy.has(id),'WORKSPACE_LOCKED')
    requireFile(id===input.id,'DAMAGED_RECORD')
    if(m7)await execution('groups.receipt',{action:input.kind,state,offline:store.recoveryOnly},0)
    else requireFile(input.kind==='undo'?state==='applied':state==='partial'||(store.recoveryOnly&&state==='pending'),'INVALID_RECEIPT_STATE')
    if(input.kind==='undo') registry.check(plan.root,undefined,parent)
    else registry.assert(id,epoch,plan.root)
    requireFile(await rootId(store,plan.root)===plan.rootId,'ROOT_CHANGED')
    let observation:Awaited<ReturnType<typeof observe>>|undefined
    let kept:Awaited<ReturnType<typeof keepObservation>>|undefined
    if(input.kind==='keep') kept=await keepObservation(plan)
    else {
      await guardScope(store,plan)
      backup(receipt)
      observation=await observe(receipt)
      if(input.kind==='undo') requireFile(observation.index===(plan.kind==='move'?plan.route.length-1:1),'DISK_CHANGED')
      if(plan.kind!=='move' && observation.index===1) await probeRestoration(plan.root,[plan.before])
    }
    const view={action:input.kind,id,state,version,plan,observation,kept,generation:generation(plan)}
    const fingerprint=store.recoveryOnly
      ?hashBody(['offline-file',store.profileId,engine.writer.registry.owner,epoch,receipt.backupHash,view])
      :hashBody(view)
    return {view,fingerprint,receipt,observation,prepared:undefined}
  }
  app?.get('/api/files',async req=>{
    pc(req)
    void engine.writer
    return store.keys(records).map(id=>summary(read(id))).sort((a,b)=>b.at.localeCompare(a.at))
  })
  app?.get('/api/files/:id',async req=>{
    pc(req)
    void engine.writer
    const {epoch,...visible}=read(keySchema.parse((req.params as {id:string}).id))
    return visible
  })
  app?.post('/api/files/preview',async req=>{
    pc(req)
    const {view,fingerprint}=await draft(selection.parse(req.body))
    return {...view,fingerprint}
  })
  app?.post('/api/files/apply',async req=>{
    pc(req)
    const body=z.strictObject({input:selection,confirm:z.string().regex(/^[a-f0-9]{64}$/)}).parse(req.body)
    return applyOne(key(req),body)
  })
  async function applyOne(request:string,body:{input:Selection;confirm:string},parent?:GroupLease){
    originalWrites()
    const replay=store.receipt(request)
    if(replay) {
      requireFile(replay.action==='local-files' && replay.bodyHash===hashBody(body),'REQUEST_KEY_CONFLICT')
      const result=replay.result as {receiptId:string;snapshot?:ReturnType<typeof summary>}
      requireFile(result.snapshot,'ORIGINAL_RESULT_UNAVAILABLE')
      return result.snapshot
    }
    const writes=engine.writer.writes
    if(parent)writes.guard(parent.id)
    const {view,fingerprint,prepared,receipt,observation}=await draft(body.input,parent)
    if(parent)writes.guard(parent.id)
    const {registry,busy}=engine.writer
    const {action,plan}=view
    originalWrites(plan.root)
    const decision=m7?await execution<Decision>('groups.claim',{
      action,state:receipt?.state??'new',offline:store.recoveryOnly,kind:plan.kind,
      expected:fingerprint,confirm:body.confirm,generation:view.generation,current:generation(plan),
      count:plan.kind==='move'?plan.route.length:0,index:observation?.index??0,
      undoSeen:!!receipt?.history.some(h=>h.action==='undo'),restored:!!receipt?.restored,
    },0):undefined
    // No yielding between rechecking the receipt and reserving ownership.
    if(parent)writes.guard(parent.id)
    requireFile(!engine.stopped,'ENGINE_STOPPED')
    requireFile(body.confirm===fingerprint,'STALE_CONFIRMATION')
    const r:Receipt=receipt??{id:'file-'+randomUUID(),version:0,state:'pending',epoch:'',
      plan,at:now(),history:[],backupHash:hashBody(prepared!.backup)}
    const {id}=r
    requireFile(!busy.has(id) && generation(plan)===view.generation &&
      (!receipt || read(id).version===r.version),'STALE_CONFIRMATION')
    const reserving=decision?.reserve??(action==='apply'||action==='undo')
    if(action!=='keep')requireWriteSpace(store,registry.dir,plan.root,[fileWriteCost(plan,action)])
    if(reserving) r.epoch=registry.reserve(plan.root,id,parent)
    else registry.assert(id,r.epoch,plan.root)
    busy.add(id)
    let claimed=false, effect=false
    const guard=async()=>{
      writes.guard(id)
      requireFile(!engine.stopped,'ENGINE_STOPPED')
      await guardScope(store,plan)
      registry.assert(id,r.epoch,plan.root)
      requireFile(read(id).version===r.version,'STALE_RECEIPT')
      writes.guard(id)
    }
    const beforePublish=async()=>{
      await guard()
      backup(r)
      requireWriteSpace(store,registry.dir,plan.root,[fileWriteCost(plan,action,false)])
    }
    let started=0
    function track(path:string){
      const rows:FileProgress[]=r.fileProgress??=[]
      const row:FileProgress={path,direction:action==='apply'?'apply':action==='undo'?'undo':'rollback',
        round:(rows.at(-1)?.round??0)+1,startedAt:now(),attempts:0,status:'checking'}
      rows.push(row)
      if(rows.length>128)rows.shift()
      started=performance.now()
      writes.report(id,row)
      const mark=(status:FileProgress['status'],delay?:number)=>{
        row.status=status
        if(delay!==undefined)row.retryDelayMs=delay
        else delete row.retryDelayMs
        row.durationMs=Math.round(performance.now()-started)
      }
      return {
        onAttempt(){
          writes.guard(id)
          registry.assert(id,r.epoch,plan.root)
          requireFile(read(id).version===r.version,'STALE_RECEIPT')
          row.attempts++
          mark('checking')
          record(r,action,'file_checking',path)
        },
        onRetry(delay:number){
          writes.guard(id)
          mark('waiting',delay)
          record(r,action,'file_waiting',String(delay))
        },
        committing(){mark('committing')},
        confirmed(){mark('confirmed')},
      }
    }
    try {
      const claim=store.claim(request,store.recoveryOnly?'offline-file-recovery':'local-files',store.recoveryOnly?id:'pc',body,()=>{
        // Freeze the interrupted request separately from the new recovery.
        // Do both in this transaction so a second crash cannot lose the link.
        if(store.recoveryOnly&&r.request&&store.receipt(r.request)?.status==='accepted'){
          const prior=store.receipt(r.request)!
          requireFile((prior.result as {receiptId?:string})?.receiptId===id,'REQUEST_KEY_CONFLICT')
          r.state='partial'
          r.writeStop=writes.saved(id,r.request)
          r.problem=r.writeStop?.reason??'INTERRUPTED'
          const interrupted=r.fileProgress?.at(-1)
          if(interrupted&&['checking','waiting','committing'].includes(interrupted.status)){
            interrupted.status='stopped'
            interrupted.reason=r.problem
          }
          event(r,action,'interrupted',r.problem)
          store.settleFiles(r.request,r.state,summary(r))
        }
        r.state='pending'
        r.request=request
        delete r.problem
        delete r.writeStop
        if(prepared)store.save(backups,id,prepared.backup)
        store.save('file-generation',plan.rootId,request)
        event(r,action,'approved',fingerprint)
        // Request records carry a file receipt ID, never a fake coding run.
        return {id:'',actionResult:{receiptId:id,snapshot:summary(r)}}
      })
      requireFile(claim.fresh,'REQUEST_KEY_CONFLICT')
      claimed=true
      registry.remember(r)
      if(action==='keep') {
        requireFile('kept' in view && hashBody(await keepObservation(plan))===hashBody(view.kept),'DISK_CHANGED')
        registry.assert(id,r.epoch,plan.root)
        r.state=decision?.end??'kept'
      } else {
        writes.begin(id,request,action,parent?.id)
        const originals=backup(r)
        await guard()
        if(plan.kind==='move') {
          const {route,root,parents,items}=plan
          const forward=action==='apply'
          let at=forward?0:observation!.index
          const destination=forward?route.length-1:0
          // Case-only renames go through a private intermediate name.
          // Both legs spend the same file deadline and retry allowance.
          const budget=fileBudget()
          let leg=0
          while(at!==destination) {
            writes.guard(id)
            const next=decision?decision.steps[leg++]:at+(forward?1:-1)
            requireFile(next===at+(forward?1:-1),'MOVE_CONFLICT')
            const [from,to]=[route[at],route[next]]
            const progress=track(from+' → '+to)
            await relocate(root,from,to,parents,items,async()=>{
              await beforePublish()
              const present=await positions(root,route)
              requireFile(present.length===1 && present[0]===from,'MOVE_CONFLICT')
              writes.guard(id)
              progress.committing()
              record(r,action,'intent',from+' → '+to)
              effect=true
              writes.guard(id)
            },progress,budget)
            progress.confirmed()
            record(r,action,'moved',to)
            writes.progress(id)
            at=next
          }
          await guard()
          requireFile((await observe(r)).index===destination,'EFFECT_UNKNOWN')
          r.state=decision?.end??(forward?'applied':effect||r.history.some(h=>h.action==='undo')?'undone':'aborted')
        } else {
          const forward=action==='apply'
          if(decision?!decision.replace:!forward&&observation!.index!==1)
            r.state=decision?.end??(observation!.index===2||r.restored?'undone':'aborted')
          else {
            const before:DiskFile=forward?
              {...plan.before,content:originals[0].data}:await asset(plan.root,plan.before.path)
            if(!forward)requireFile(hashBody(signature(before))===hashBody(r.after),'DISK_CHANGED')
            const target=forward?prepared!.content!:originals[0].data
            const attributes=forward && plan.before.attributes?
              {...plan.before.attributes,modified100ns:'0'}:plan.before.attributes
            const progress=track(plan.before.path)
            await replaceAsset(plan.root,before,target,beforePublish,planned=>{
              writes.guard(id)
              progress.committing()
              if(forward)r.after=signature(planned)
              else r.restored=signature(planned)
              record(r,action,'intent',planned.identity)
              effect=true
              writes.guard(id)
            },target===null?null:attributes,progress)
            progress.confirmed()
            record(r,action,'effect_confirmed',plan.before.path)
            writes.progress(id)
            await guard()
            const result=await observe(r)
            requireFile(result.index===(forward?1:2) || (!forward&&result.index===0),'EFFECT_UNKNOWN')
            r.state=decision?.end??(forward?'applied':'undone')
          }
        }
      }
      writes.guard(id)
      record(r,action,r.state)
      writes.progress(id)
      registry.release(id,r.epoch)
      return summary(r)
    } catch(error) {
      if(!claimed) {
        if(reserving)registry.release(id,r.epoch)
        throw error
      }
      // A durable intent may already have reached the filesystem. Never guess or
      // compensate over a conflicting edit. Keep the workspace locked for recovery.
      const saved=read(id)
      if(saved.state==='pending') {
        saved.state=effect?'partial':decision?.interrupted??(!reserving?'partial':action==='undo'?'applied':'aborted')
        saved.problem=reason(error)
        saved.writeStop=writes.stopped(id)
        const latest=saved.fileProgress?.at(-1)
        if(latest&&['checking','waiting','committing'].includes(latest.status)){
          latest.status='stopped'
          latest.reason=saved.problem
          if(started)latest.durationMs=Math.round(performance.now()-started)
        }
        record(saved,action,'interrupted',saved.problem)
        if(saved.state!=='partial') registry.release(id,saved.epoch)
      }
      throw new Problem(409,reason(error))
    } finally {
      writes.end(id)
      busy.delete(id)
    }
  }

  // A batch is an ordered set of individually journaled operations. No
  // automatic replay or destructive rollback of already completed siblings.
  const active=new Set<string>()
  function codeReceipt(g:Group){
    if(!g.codeKey||!g.run)return
    const claim=store.receipt(g.codeKey)
    if(claim?.action!=='apply'||claim.target!==g.run||claim.runId!==g.run)return
    const id=(claim.result as {id?:string}|undefined)?.id??store.get(g.run).receiptId
    if(id&&engine.writer.receipt(id).runId===g.run)return id
  }
  const groupView=(g:Group)=>({
    id:g.id,root:g.root,run:g.run,at:g.at,reason:g.reason,version:g.version,history:g.history,
    locked:!!g.lease,closedAt:g.closedAt,
    canResume:!!g.input&&!!g.lease&&!g.undo&&!active.has(g.id)&&!g.closedAt&&g.state!=='complete',
    state:g.state==='applying'&&!active.has(g.id)?'interrupted':g.state,
    code:codeReceipt(g),
    undo:g.undo&&{at:g.undo.at,reason:g.undo.reason,state:g.undo.state==='running'&&!active.has(g.id)?'interrupted':g.undo.state},
    files:g.keys.map((k,i)=>{
      const ref=store.receipt(k)?.result as {receiptId?:string}|undefined
      return {paths:g.paths[i],receipt:ref?.receiptId?summary(read(ref.receiptId)):undefined}
    })
  })
  const prepareGroup=async(input:Batch,parent?:GroupLease)=>{
    if(m7)isolateProject(input.root)
    const occupied:string[]=[]
    const units:string[][][]=[]
    const costs:WriteCost[]=[]
    function add(paths:string[]){
      const normalized=paths.map(p=>p.replaceAll('\\','/').normalize('NFC').toUpperCase())
      if(m7){
        units.push(normalized.map(p=>{
          const parts=p.split('/')
          return parts.map((_,i)=>hashBody(parts.slice(0,i+1)))
        }))
        return
      }
      for(const p of normalized)requireFile(!occupied.some(q=>p===q||p.startsWith(q+'/')||q.startsWith(p+'/')),'OVERLAPPING_WORKSPACE')
      occupied.push(...normalized)
    }
    let code
    if(input.run){
      const run=store.get(input.run)
      requireFile(!run.input.automation&&!run.input.localInference&&run.input.scope==='applicable'&&
        run.input.dir===input.root&&run.state==='waiting_approval'&&!run.receiptId&&!store.pending(run.id),'STALE_APPROVAL')
      if(run.team){assertCanvas(store,run,policy());await verifyResources(run,store)}
      const p=readPrepared(store,run),v=p.review
      requireFile(!v.existing.length&&!v.acceptExisting&&!v.changed.some(x=>sensitivePath(x)||testRunner(x)||run.input.tests.includes(x))&&
        v.policyHash===policy()&&Date.parse(v.expiresAt)>Date.now(),'SEPARATE_APPROVAL_REQUIRED')
      await checkDisk(p.root,p.ours,p.repository)
      costs.push(codeWriteCost(p))
      add([...p.ours.map(x=>x.path),...p.targets,...p.final.map(x=>x.path)])
      code={run:run.id,goal:run.input.goal,patch:p.patch,review:v,
        approval:approveInput.parse({generation:v.generation,stateVersion:run.stateVersion,reviewHash:v.reviewHash,postTest:false})}
    }
    const plans=[]
    for(const item of input.files){
      const {view}=await draft({...item,root:input.root},parent)
      requireFile(view.action==='apply','INVALID_SELECTION')
      add(view.plan.kind==='move'?view.plan.route:view.plan.paths)
      costs.push(fileWriteCost(view.plan,'apply'))
      plans.push(view)
    }
    if(m7)await execution('groups.overlap',{units},0)
    if(costs.length)requireWriteSpace(store,engine.writer.registry.dir,input.root,costs)
    return {code,plans,fingerprint:hashBody([input,code,plans])}
  }
  function groupOrder(g:Group,view:ReturnType<typeof groupView>,action:'resume'|'undo'|'close'|'offline'){
    isolateProject(g.root)
    const code=view.code?engine.writer.receipt(view.code):undefined
    return execution<Order>('groups.order',{
      action,hasCode:!!g.run,code:code?.state??'',codeExpired:!!code?.backupExpiredAt,
      codeClaim:!!g.codeKey&&!!store.receipt(g.codeKey),
      files:view.files.map(({receipt},i)=>({state:receipt?.state??'',
        expired:!!receipt?.backupExpiredAt,claimed:!!store.receipt(g.keys[i])})),
    },0)
  }
  async function reversePlan(group:Group){
    requireFile(!active.has(group.id)&&!engine.stopped&&!store.recoveryOnly,'WORKSPACE_LOCKED')
    const view=groupView(group)
    const steps=[]
    const costs:WriteCost[]=[]
    const order=m7?await groupOrder(group,view,'undo'):undefined
    for(const {receipt} of order?order.indices.map(i=>view.files[i]):[...view.files].reverse()){
      if(!receipt||['aborted','undone'].includes(receipt.state))continue
      requireFile(receipt.state==='applied'&&!receipt.backupExpiredAt,'SEPARATE_RECOVERY_REQUIRED')
      const {view:plan}=await draft({id:receipt.id,kind:'undo'},group.lease)
      requireFile(plan.action==='undo','INVALID_RECEIPT_STATE')
      costs.push(fileWriteCost(plan.plan,'undo'))
      steps.push(plan)
    }
    let code
    if(view.code&&(!order||order.code)){
      const r=engine.writer.receipt(view.code)
      if(r.state!=='undone'){
        requireFile(['applied','partially_undone'].includes(r.state)&&!r.backupExpiredAt,'SEPARATE_RECOVERY_REQUIRED')
        const inspected=await engine.writer.observe(view.code,'remaining')
        requireFile(inspected.receipt.version===r.version&&inspected.actual.every(x=>x.matches),'DISK_CHANGED')
        costs.push(engine.writer.restoreCost(view.code))
        code={id:r.id,version:r.version,groups:r.groups.filter(x=>!x.restored),observation:inspected.observation}
      }
    }
    requireFile(steps.length||code,'UNDO_NOT_AVAILABLE')
    requireWriteSpace(store,engine.writer.registry.dir,group.root,costs)
    return {steps,code,fingerprint:hashBody([group.id,group.version,group.fingerprint,steps,code])}
  }
  type GroupOp='pc-file-group'|'pc-group-undo'|'pc-group-resume'|'pc-group-stop'
  type Result=ReturnType<typeof groupView>
  type PlanSet=Awaited<ReturnType<typeof prepareGroup>>
  const groupInput=z.strictObject({id:z.uuid()})
  const confirmation=groupInput.extend({confirm:z.string().regex(/^[a-f0-9]{64}$/)})
  const groups='file-group'
  const currentGroup=(id:string)=>store.read<Group>(groups,id)
  const planDigest=(p:PlanSet['plans'][number])=>hashBody([p.plan,p.backupHash])
  function replay(request:string,action:GroupOp,body:unknown){
    const old=store.receipt(request)
    if(!old)return
    requireFile(old.action===action&&old.bodyHash===hashBody(body),'REQUEST_KEY_CONFLICT')
    const result=old.result as {group:string;snapshot?:Result}
    requireFile(result.snapshot,'ORIGINAL_RESULT_UNAVAILABLE')
    return result.snapshot
  }
  function saveGroup(g:Group,request:string,action:GroupOp,status:string,why?:string){
    g.version=(g.version??0)+1
    g.at=now()
    ;(g.history??=[]).push({at:g.at,action,status,version:g.version,request,reason:why})
    store.save(groups,g.id,g)
  }
  // Parent acquisition and the first durable claim precede every child. The
  // lock covers the original project even while a child is being prepared.
  function startGroup(g:Group,request:string,action:GroupOp,body:unknown,change:()=>void){
    originalWrites(g.root)
    const registry=engine.writer.registry
    requireFile(!engine.stopped&&!active.has(g.id)&&!store.recoveryOnly,'WORKSPACE_LOCKED')
    const claim=store.claim(request,action,action==='pc-file-group'?'pc':g.id,body,()=>{
      if(action==='pc-file-group')requireFile(!store.find(groups,g.id),'REQUEST_KEY_CONFLICT')
      else requireFile(hashBody(currentGroup(g.id))===hashBody(g),'STALE_RECEIPT')
      if(g.lease)registry.assert(g.lease.id,g.lease.epoch,g.root)
      else{
        const id='batch-'+g.id,epoch=registry.reserve(g.root,id)
        store.onRollback(()=>registry.release(id,epoch))
        g.lease={id,epoch}
      }
      change()
      g.pending=request
      saveGroup(g,request,action,'running')
      const snapshot=groupView(g)
      // The active flag becomes visible only after commit.
      if(action==='pc-group-undo'&&snapshot.undo)snapshot.undo.state='running'
      else if(action!=='pc-group-stop')snapshot.state='applying'
      snapshot.canResume=false
      return {id:'',actionResult:{group:g.id,snapshot}}
    })
    requireFile(claim.fresh,'REQUEST_KEY_CONFLICT')
    active.add(g.id)
    // Shutdown must wait even while transitioning between child receipts.
    engine.writer.busy.add('batch-'+g.id)
    try { registry.rememberGroup({...g,version:g.version!}) }
    catch(error){active.delete(g.id);engine.writer.busy.delete('batch-'+g.id);throw error}
    if(action!=='pc-group-stop')engine.writer.writes.begin('batch-'+g.id,request,action)
  }
  function settleGroup(g:Group,action:GroupOp,status:'complete'|'closed'|'interrupted'|'stopped',why?:string){
    const request=g.pending!,lease=g.lease!,registry=engine.writer.registry
    const final=m7?executionSync<Settlement>('groups.settle',{action,status,state:g.state,undo:!!g.undo}):undefined
    const releasing=final?.release??(status==='complete'||status==='closed')
    if(releasing)registry.assert(lease.id,lease.epoch,g.root)
    if(final){
      g.state=final.state
      if(final.close)g.closedAt=now()
      if(final.undo&&g.undo){
        g.undo.state=final.undo
        g.undo.reason=why
      }else if(action!=='pc-group-stop')g.reason=why
    }else if(action==='pc-group-undo'&&g.undo){
      g.undo.state=status==='complete'?'complete':'stopped'
      g.undo.reason=why
      if(status==='complete'&&g.state!=='complete'){g.state='closed';g.closedAt=now()}
    }else if(status==='closed'){
      g.closedAt=now()
      if(g.state!=='complete')g.state='closed'
    }else if(action!=='pc-group-stop'){
      g.state=status==='interrupted'?'stopped':status
      g.reason=why
    }
    if(releasing)delete g.lease
    delete g.pending
    active.delete(g.id)
    const snapshot=store.tx(()=>{
      const current=currentGroup(g.id)
      requireFile(current.pending===request&&current.version===g.version,'STALE_RECEIPT')
      saveGroup(g,request,action,status,why)
      const view=groupView(g)
      store.settleFiles(request,status,view)
      return view
    })
    registry.rememberGroup({...g,version:g.version!})
    if(releasing)registry.release(lease.id,lease.epoch)
    return snapshot
  }
  async function runGroup(g:Group,action:GroupOp,operation:()=>Promise<void>){
    let error:string|undefined
    try{
      originalWrites(g.root)
      await operation()
      engine.writer.writes.guard('batch-'+g.id)
      engine.writer.registry.assert(g.lease!.id,g.lease!.epoch,g.root)
    }catch(err){error=engine.writer.writes.stopped('batch-'+g.id)?.reason??reason(err)}
    try{return settleGroup(g,action,error?'stopped':action==='pc-group-stop'?'closed':'complete',error)}
    finally{engine.writer.writes.end('batch-'+g.id);active.delete(g.id);engine.writer.busy.delete('batch-'+g.id)}
  }
  // Recovery publishes observations only. Never replay a write at startup.
  if(!store.recoveryOnly&&(store.keys(records).length||store.keys(groups).length)){
    const markers=engine.writer.registry.markers()
    for(const id of store.keys(records)){
      const item=read(id)
      if(item.request&&store.receipt(item.request)?.status==='accepted'&&item.state!=='pending'){
        const request=item.request
        store.tx(()=>store.settleFiles(request,item.state,summary(item)))
      }
    }
    for(const id of store.keys(groups)){
      const g=currentGroup(id)
      if(!g.lease)continue
      if(m7)isolateProject(g.root)
      if(g.lease.id!=='batch-'+id||!markers.some(m=>m.receipt===g.lease!.id&&m.epoch===g.lease!.epoch&&
        m.owner===engine.writer.registry.owner))throw new Problem(423,'OWNERSHIP_UNCONFIRMED')
      if(g.pending){
        const prior=store.receipt(g.pending)
        requireFile(prior?.status==='accepted','REQUEST_KEY_CONFLICT')
        settleGroup(g,prior.action as GroupOp,'interrupted',
          engine.writer.writes.saved('batch-'+id,g.pending)?.reason??'DAEMON_RESTARTED')
      }
    }
  }
  async function resumePlan(g:Group){
    requireFile(g.lease&&g.input&&g.originalPlans&&!g.undo&&!g.closedAt&&!g.pending&&
      !active.has(g.id)&&g.state==='stopped','GROUP_RESUME_UNAVAILABLE')
    const input=batch.parse(g.input)
    requireFile(input.root===g.root&&input.run===g.run&&input.files.length===g.keys.length&&
      g.keys.length===g.originalPlans.length,'DAMAGED_RECORD')
    engine.writer.registry.assert(g.lease.id,g.lease.epoch,g.root)
    const view=groupView(g)
    const order=m7?await groupOrder(g,view,'resume'):undefined
    const remaining:number[]=order?.indices??[]
    const completed:{index:number;receipt:string;version:number;observation:string}[]=[]
    if(view.code){
      const inspected=await engine.writer.observe(view.code)
      requireFile(inspected.receipt.state==='applied'&&!inspected.receipt.backupExpiredAt&&
        inspected.actual.every(x=>x.matches),'CODE_RECEIPT_CHANGED')
      completed.push({index:-1,receipt:view.code,version:inspected.receipt.version,observation:inspected.observation})
    }
    for(const [index,x] of view.files.entries()){
      if(!x.receipt){
        requireFile(!store.receipt(g.keys[index]),'REQUEST_UNCONFIRMED')
        if(!order)remaining.push(index)
        continue
      }
      if(x.receipt.state==='aborted'){if(!order)remaining.push(index);continue}
      requireFile(x.receipt.state==='applied'&&!x.receipt.backupExpiredAt,'SEPARATE_RECOVERY_REQUIRED')
      const r=read(x.receipt.id)
      requireFile(hashBody([r.plan,r.backupHash])===g.originalPlans[index],'FILE_PLAN_CHANGED')
      await guardScope(store,r.plan)
      backup(r)
      const observation=await observe(r)
      requireFile(observation.index===(r.plan.kind==='move'?r.plan.route.length-1:1),'DISK_CHANGED')
      completed.push({index,receipt:r.id,version:r.version,observation:hashBody(observation)})
    }
    if(g.run&&!view.code)requireFile(!store.receipt(g.codeKey!)&&!completed.length,'CODE_RECEIPT_CHANGED')
    const next=await prepareGroup({root:g.root,run:(order?order.code:!view.code)?g.run:undefined,
      files:remaining.map(i=>input.files[i])},g.lease)
    if(next.code)requireFile(hashBody(next.code)===g.scopeHash,'STALE_APPROVAL')
    for(const [i,p] of next.plans.entries())
      requireFile(planDigest(p)===g.originalPlans[remaining[i]],'FILE_PLAN_CHANGED')
    const fingerprint=hashBody([g.id,g.version,g.fingerprint,remaining,completed,next.fingerprint])
    return {...next,remaining,completed,fingerprint}
  }
  async function execute(g:Group,plan:PlanSet,indices:number[]){
    const {code,plans}=plan
    if(code){
      const current=store.get(code.run)
      if(current.team){assertCanvas(store,current,policy());await verifyResources(current,store)}
      requireFile(!engine.stopped&&current.state==='waiting_approval'&&!current.receiptId,'STALE_APPROVAL')
      const applied=await engine.writer.apply(g.codeKey!,code.run,code.approval,g.lease)
      requireFile(applied.state==='applied','CODE_APPLY_INTERRUPTED')
    }
    for(const [pos,p] of plans.entries()){
      const index=indices[pos]
      const confirm=hashBody({...p,generation:pos?g.keys[indices[pos-1]]:p.generation})
      const row=await applyOne(g.keys[index],{input:{root:g.root,...g.input!.files[index]},confirm},g.lease)
      requireFile(row.state==='applied','FILE_OPERATION_INTERRUPTED')
    }
  }
  app?.post('/api/file-groups/resume-preview',async req=>{
    pc(req)
    const {id}=groupInput.parse(req.body)
    return resumePlan(currentGroup(id))
  })
  app?.post('/api/file-groups/resume',async req=>{
    pc(req)
    const b=confirmation.parse(req.body),request=key(req)
    const previous=replay(request,'pc-group-resume',b)
    if(previous)return previous
    const g=currentGroup(b.id),plan=await resumePlan(g)
    requireFile(plan.fingerprint===b.confirm,'STALE_CONFIRMATION')
    startGroup(g,request,'pc-group-resume',b,()=>{
      g.state='applying'
      delete g.reason
      for(const index of plan.remaining){
        if(store.receipt(g.keys[index]))(g.previous??=[]).push({index,key:g.keys[index]})
        g.keys[index]=randomUUID()
      }
    })
    return runGroup(g,'pc-group-resume',()=>execute(g,plan,plan.remaining))
  })
  // Explicitly close a stopped batch without writing files or accepting a
  // partial child's conflict. The shared registry rejects any unsettled child.
  async function closePlan(g:Group){
    requireFile(g.lease&&!active.has(g.id)&&!g.pending,'GROUP_CLOSE_UNAVAILABLE')
    engine.writer.registry.assert(g.lease.id,g.lease.epoch,g.root)
    const view=groupView(g)
    if(m7)await groupOrder(g,view,'close')
    requireFile(!view.files.some(x=>x.receipt&&['partial','pending'].includes(x.receipt.state)),
      'SEPARATE_RECOVERY_REQUIRED')
    const code=view.code?engine.writer.receipt(view.code):undefined
    if(code)requireFile(!['pending','partial','undoing','preparing'].includes(code.state),'SEPARATE_RECOVERY_REQUIRED')
    return {view,code,fingerprint:hashBody([g.id,g.version,view,code])}
  }
  app?.post('/api/file-groups/stop-preview',async req=>{
    pc(req)
    return closePlan(currentGroup(groupInput.parse(req.body).id))
  })
  app?.post('/api/file-groups/stop',async req=>{
    pc(req)
    const b=confirmation.parse(req.body),request=key(req)
    const previous=replay(request,'pc-group-stop',b)
    if(previous)return previous
    const g=currentGroup(b.id)
    requireFile((await closePlan(g)).fingerprint===b.confirm,'STALE_CONFIRMATION')
    startGroup(g,request,'pc-group-stop',b,()=>{})
    return runGroup(g,'pc-group-stop',async()=>{})
  })
  app?.post('/api/file-groups/undo-preview',async req=>{
    pc(req)
    const {id}=groupInput.parse(req.body)
    return reversePlan(currentGroup(id))
  })
  app?.post('/api/file-groups/undo',async req=>{
    pc(req)
    const b=confirmation.parse(req.body),request=key(req)
    const previous=replay(request,'pc-group-undo',b)
    if(previous)return previous
    const group=currentGroup(b.id),plan=await reversePlan(group)
    requireFile(plan.fingerprint===b.confirm,'STALE_CONFIRMATION')
    const keys=Array.from({length:plan.steps.length+1},()=>randomUUID())
    startGroup(group,request,'pc-group-undo',b,()=>{
      group.undo={at:now(),state:'running',request,keys}
    })
    return runGroup(group,'pc-group-undo',async()=>{
      for(const [index,step] of plan.steps.entries()){
        const confirm=hashBody({...step,generation:index?keys[index-1]:step.generation})
        const result=await applyOne(keys[index],{input:{id:step.id,kind:'undo'},confirm},group.lease)
        requireFile(result.state==='undone','FILE_OPERATION_INTERRUPTED')
      }
      if(plan.code){
        const {id,version,groups,observation}=plan.code
        requireFile(!engine.stopped&&(await engine.writer.observe(id,'remaining')).observation===observation,'DISK_CHANGED')
        const result=await engine.writer.restore(keys[plan.steps.length],id,'undo',
          {version,groups:groups.map(x=>x.id)},group.lease)
        requireFile(result.state==='undone','CODE_APPLY_INTERRUPTED')
      }
    })
  })
  app?.get('/api/file-groups',async req=>{
    pc(req)
    return store.keys(groups).map(k=>groupView(currentGroup(k))).sort((a,b)=>b.at.localeCompare(a.at))
  })
  app?.post('/api/file-groups/preview',async req=>{
    pc(req)
    return prepareGroup(batch.parse(req.body))
  })
  app?.post('/api/file-groups/apply',async req=>{
    originalWrites()
    pc(req)
    const b=z.strictObject({input:batch,confirm:z.string().regex(/^[a-f0-9]{64}$/)}).parse(req.body)
    const k=key(req),prior=replay(k,'pc-file-group',b)
    if(prior)return prior
    const {input}=b
    const plan=await prepareGroup(input)
    requireFile(plan.fingerprint===b.confirm,'STALE_CONFIRMATION')
    const group:Group={id:k,input,root:input.root,run:input.run,at:now(),fingerprint:plan.fingerprint,state:'applying',
      scopeHash:plan.code?hashBody(plan.code):undefined,originalPlans:plan.plans.map(planDigest),
      codeKey:plan.code?randomUUID():undefined,keys:plan.plans.map(()=>randomUUID()),paths:plan.plans.map(p=>p.plan.paths)}
    startGroup(group,k,'pc-file-group',b,()=>{})
    return runGroup(group,'pc-file-group',()=>execute(group,plan,plan.plans.map((_,i)=>i)))
  })

  async function recoverOffline(id:string,keep:boolean,confirm?:string) {
    originalWrites()
    requireFile(store.recoveryOnly&&!http,'DATABASE_RECOVERY_ONLY')
    if(!id.startsWith('batch-')) {
      const input={id:keySchema.parse(id),kind:keep?'keep' as const:'recover' as const}
      const {view,fingerprint}=await draft(input)
      if(!confirm)return {...view,confirm:fingerprint}
      requireFile(confirm===fingerprint,'STALE_CONFIRMATION')
      return applyOne(randomUUID(),{input,confirm})
    }
    const g=currentGroup(z.uuid().parse(id.slice(6)))
    originalWrites(g.root)
    const lease=g.lease,registry=engine.writer.registry
    requireFile(lease&&lease.id===id&&id==='batch-'+g.id&&(!g.closedAt||g.undo),'GROUP_CLOSE_UNAVAILABLE')
    const prior=g.pending?store.receipt(g.pending):undefined
    if(g.pending)requireFile(prior?.status==='accepted'&&
      ['pc-file-group','pc-group-resume','pc-group-undo','pc-group-stop'].includes(prior.action)&&
      (prior.result as {group?:string})?.group===g.id,'REQUEST_KEY_CONFLICT')
    const view=groupView(g)
    const code=view.code?engine.writer.receipt(view.code):undefined
    const order=m7?await groupOrder(g,view,'offline'):undefined
    const pending=order?order.pending.map(i=>view.files[i].receipt!.id):
      view.files.flatMap(x=>x.receipt&&['partial','pending'].includes(x.receipt.state)?[x.receipt.id]:[])
    if(code&&(order?order.code:['pending','partial','undoing','preparing'].includes(code.state)))pending.push(code.id)
    if(pending.length) {
      requireFile(!confirm,'SEPARATE_RECOVERY_REQUIRED')
      return {id,view,code,pending,action:'recover-children-first'}
    }
    // A crash can leave a terminal child between its profile commit and
    // registry release. Never release an unknown or still-pending child.
    const children=registry.markers().filter(m=>m.parent?.id===id)
    for(const m of children){
      requireFile(m.parent?.epoch===lease.epoch&&m.owner===registry.owner,'OWNERSHIP_UNCONFIRMED')
      const child=m.receipt===code?.id?engine.writer.journal(m.receipt):
        view.files.some(x=>x.receipt?.id===m.receipt)?read(m.receipt):undefined
      requireFile(child&&child.epoch===m.epoch,'OWNERSHIP_UNCONFIRMED')
      registry.assert(m.receipt,m.epoch,g.root)
    }
    if(!children.length)registry.assert(id,lease.epoch,g.root)
    // Stop the interrupted request without replaying any approved work.
    // The default keeps the lease for later PC review/resume. Explicit keep
    // also closes the parent and leaves all completed siblings untouched.
    if(!g.pending&&!keep){
      requireFile(!confirm,'STALE_CONFIRMATION')
      return {id,view,code,action:'review-on-pc-or-use-keep-current'}
    }
    const action=keep?'close-group':'pause-group'
    const digest=hashBody(['offline-group',store.profileId,registry.owner,action,g,view,code,children])
    if(!confirm)return {id,view,code,action,confirm:digest}
    requireFile(confirm===digest,'STALE_CONFIRMATION')
    for(const m of children){
      registry.resumeCheckpoint(m.receipt===code?.id?engine.writer.journal(m.receipt):read(m.receipt))
      registry.release(m.receipt,m.epoch)
    }
    registry.assert(id,lease.epoch,g.root)
    if(g.pending&&prior)settleGroup(g,prior.action as GroupOp,'interrupted',
      engine.writer.writes.saved(id,g.pending)?.reason??'DAEMON_RESTARTED')
    if(!keep)return groupView(g)
    registry.assert(id,lease.epoch,g.root)
    store.tx(()=>{
      requireFile(hashBody(currentGroup(g.id))===hashBody(g),'STALE_RECEIPT')
      g.closedAt=now()
      if(g.state!=='complete')g.state='closed'
      delete g.lease
      saveGroup(g,randomUUID(),'pc-group-stop','closed','OFFLINE_KEEP_CURRENT')
    })
    registry.rememberGroup({...g,version:g.version!})
    registry.release(id,lease.epoch)
    return groupView(g)
  }
  return {recoverOffline}
}

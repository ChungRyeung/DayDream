import {z} from 'zod'
import type {FastifyInstance,FastifyRequest} from 'fastify'
import {Problem,type Run} from '../shared/contracts.ts'
import {hashBody} from '../shared/local.ts'
import {originStamp} from './workspace.ts'
import type {Store} from './store.ts'
type Stamp=Awaited<ReturnType<typeof originStamp>>
type Hold={id:string;at:string;reason:string[];before:Stamp;after:Stamp;closed?:string;note?:string}
const history='origin-quarantine',baseline='origin-stamp',index='origin-pending'
const pending=(s:Store,scope:string)=>(s.find<string[]>(index,scope)??[])
const differences=(a:Stamp,b:Stamp)=>['identity','git','scope','head','branch','stash','refs']
  .filter(k=>a[k as keyof Stamp]!==b[k as keyof Stamp])
function assertOpen(s:Store,r:Run,current:Stamp){
  if(s.find<Hold>(history,r.id))throw new Problem(409,'REPO_TAMPERED')
  if(pending(s,current.scope).length)throw new Problem(409,'ORIGIN_REVIEW_REQUIRED')
}
export async function beginOrigin(s:Store,r:Run){
  const before=s.find<Stamp>(baseline,r.id)
  if(before)return guardOrigin(s,r)
  const stamp=await originStamp(r.input.dir)
  assertOpen(s,r,stamp)
  s.save(baseline,r.id,stamp)
}
export async function guardOrigin(s:Store,r:Run){
  const before=s.find<Stamp>(baseline,r.id)
  if(!before)return // historical jobs still go through the old repository checks
  const after=await originStamp(r.input.dir)
  const reason=differences(before,after)
  if(reason.length){
    s.tx(()=>{
      if(s.find<Hold>(history,r.id))return
      const entry:Hold={id:r.id,at:new Date().toISOString(),reason,before,after}
      s.save(history,r.id,entry)
      for(const scope of new Set([before.scope,after.scope]))s.save(index,scope,[...pending(s,scope),r.id])
    })
    throw new Problem(409,'REPO_TAMPERED')
  }
  assertOpen(s,r,after)
}
export function registerOrigins(app:FastifyInstance,s:Store,key:(req:FastifyRequest)=>string,param:(req:FastifyRequest)=>string){
  const path='/api/runs/:id/origin'
  async function read(id:string){
    const r=s.get(id),own=s.find<Hold>(history,id),now=await originStamp(r.input.dir)
    const first=pending(s,now.scope)[0]
    const hold=own&&!own.closed?own:first?s.find<Hold>(history,first):own
    if(!hold)return {state:'clear' as const}
    const current=await originStamp(s.get(hold.id).input.dir)
    return {state:hold.closed?'closed' as const:'pending' as const,hold,current,
      changedAgain:differences(hold.after,current),digest:hashBody([hold,current])}
  }
  app.get(path,async req=>read(param(req)))
  app.post(path+'/ack',async req=>{
    const id=param(req),k=key(req)
    const body=z.strictObject({digest:z.string().regex(/^[a-f0-9]{64}$/),cause:z.enum(['user_git','known_sync','investigated']),freshOnly:z.literal(true)}).parse(req.body)
    const prior=s.receipt(k)
    if(prior){
      if(prior.action!=='origin-ack'||prior.target!==id||prior.bodyHash!==hashBody(body))throw new Problem(409,'REQUEST_KEY_CONFLICT')
      return prior.result
    }
    const info=await read(id)
    if(info.state!=='pending'||info.digest!==body.digest)throw new Problem(409,'STALE_DECISION')
    const {hold}=info
    return s.claim(k,'origin-ack',id,body,()=>{
      if(s.read<Hold>(history,hold.id).closed)throw new Problem(409,'STALE_DECISION')
      const closed=new Date().toISOString()
      s.save(history,hold.id,{...hold,closed,note:body.cause,confirmed:info.current})
      for(const scope of new Set([hold.before.scope,hold.after.scope]))s.save(index,scope,pending(s,scope).filter(i=>i!==hold.id))
      return {id:hold.id,actionResult:{closed,freshOnly:true}}
    }).receipt.result
  })
}

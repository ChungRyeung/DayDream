import { realpathSync,statSync } from 'node:fs'
import { hashBody } from '../shared/local.ts'
import { Problem,type AgentRole,type Run } from '../shared/contracts.ts'
import type { Store } from './store.ts'
import type { NativeTurn } from './native-session.ts'
import type { ProviderRequest } from './provider-types.ts'
import {requiresLocalInference} from './provider-policy.ts'

type Link={scope:string;attempt:string;expires:number;binding:Omit<NativeTurn,'steer'>}
type RecordSet={roles:Record<string,Link>}
export type ArchiveContext={store:Store;run:Run}
const book='codex-role-history'
const read=(s:Store,key:string)=>s.find<RecordSet>(book,key)??{roles:{}}
const remove=(s:Store,key:string,role:string)=>{
  const data=read(s,key)
  delete data.roles[role]
  s.save(book,key,data)
}
function available(r:Run,role:string,link:Link){
  const agent=r.team?.roles[role]
  return link.expires>Date.now()&&agent?.attemptId===link.attempt&&agent.state==='completed'&&
    !agent.sourceAttempt&&!r.input.automation&&!r.input.localOnly&&!requiresLocalInference(r.input)&&
    !['failed','cancelled','unknown','recovery_required'].includes(r.state)
}
export function roleLinks(s:Store,key:string,forget?:string){
  const r=s.get(key)
  if(forget)remove(s,key,forget)
  const items=Object.entries(read(s,key).roles).flatMap(([role,item])=>{
    if(item.expires<=Date.now()){remove(s,key,role);return []}
    return [{role,expires:item.expires,available:available(r,role,item)}]
  })
  return {items}
}
export function expireRoleLinks(s:Store,now:number){
  for(const key of s.keys(book)){
    const data=read(s,key)
    const expired=Object.entries(data.roles).filter(([,item])=>item.expires<=now)
    if(!expired.length)continue
    for(const [role] of expired)delete data.roles[role]
    s.save(book,key,data)
  }
}
function roleScope(r:Run,role:AgentRole,q:ProviderRequest,stamp:string){
  const i=r.input
  if(i.automation||i.localOnly||i.rerun||requiresLocalInference(i)||!i.planHash||role.context||
     role.skills?.length||role.hooks?.length||role.memories?.length||role.sourceAttempt||
     Object.values(r.team?.roles??{}).some(source=>source.memories?.length)||
     !['code','test','A','B'].includes(role.nodeRole??role.id)||role.provider!=='codex'||q.task||
     !q.model||q.localOnly||q.outputTokens||process.env.DAYDREAM_CODEX_LIVE!=='1')
    throw new Problem(403,'NATIVE_SCOPE_DENIED')
  const root=realpathSync(i.dir),meta=statSync(root,{bigint:true})
  return hashBody([root,String(meta.dev),String(meta.ino),i.base,i.recipe,i.flowId,i.flowVersion,i.scope,
    i.files,i.tests,stamp,role.id,role.nodeRole,role.resourceHash,role.readPaths,role.sendPaths,
    role.writePaths,q.model,q.effort,q.files,q.readOnly,q.create,q.remove,q.moves,q.appendTests])
}
// Take one exclusive continuation. The old reference stays consumed even if delivery
// later becomes uncertain. No retry, terminal, bot or remote route can claim it.
export function beginRoleLink(ctx:ArchiveContext,role:AgentRole,q:ProviderRequest,stamp:string,from?:string){
  const {store:s,run:r}=ctx
  const scope=roleScope(r,role,q,stamp)
  const binding=from?s.tx(()=>{
    const parent=s.get(from),links=read(s,from).roles
    const item=Object.hasOwn(links,role.id)?links[role.id]:undefined
    if(!item||from===r.id||item.scope!==scope||!available(parent,role.id,item))
      throw new Problem(409,'NATIVE_RESUME_BLOCKED')
    remove(s,from,role.id)
    return item.binding
  }):undefined
  return {binding,save:(native:NativeTurn)=>{
    const {thread,turn,account}=native
    if(q.signal.aborted||scope!==roleScope(r,role,q,stamp))return
    const item:Link={binding:{thread,turn,account},expires:Date.now()+7*86400000,scope,attempt:role.attemptId}
    s.save(book,r.id,{roles:{...read(s,r.id).roles,[role.id]:item}})
  }}
}

import {nodeRuntime,executionPin,m6} from './rust-host.ts'
import { Problem, type Run, type AgentRole } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import type { Store } from './store.ts'
import { projectFor } from './project-policy.ts'
import { effectiveSettings } from './setting-sources.ts'

// A blanket "skip" may not bypass a required hook. Only explicit optional
// settings can opt a team into running without all its selected hooks.
export function canDisableHooks(r:Run){
  if(r.input.automation||r.input.localInference)return false
  if(!r.team)return true
  const graph=r.input.graph
  if(!graph)return false
  return Object.values(r.team.roles).every(role=>{
    if(!role.hooks?.length)return true
    const n=graph.nodes.find(n=>n.kind==='Agent'&&n.id===role.id)
    if(!n)return false
    const settings=effectiveSettings(graph,n)
    if(settings.mode('hooks')!=='empty'&&n.config.hooks?.length)return false
    const sources=settings.contributors('hooks').filter(s=>s.config.hooks?.length)
    return sources.every(s=>s.config.optionalHooks)&&
      role.hooks.every(token=>sources.some(s=>s.config.hooks?.includes(token)))
  })
}

type Grant={epoch:number;trusted:boolean}
type Permit={key:string;epoch:number;mode:'disable'|'trust'|'allow_once'}
const record=(s:Store,key:string)=>s.find<Grant>('team-hook-trust',key)??{trusted:false,epoch:0}
const binding=(r:AgentRole)=>hashBody([r.provider,r.model,r.profile,r.identity,r.version,r.resourceHash,r.skills,r.hooks])
export function teamGrant(s:Store,r:Run){
  const i=r.input
  const roles=Object.values(r.team!.roles).filter(x=>x.hooks?.length&&
    !(x.id==='synthesis'&&i.recipe==='local-to-review')).map(x=>[x.id,binding(x)]).sort(([a],[b])=>a.localeCompare(b))
  const key=hashBody([i.dir,projectFor(i.dir,s)??null,i.recipe,i.scope,i.graph,i.automation,roles,
    process.platform,nodeRuntime(),process.version,...(m6?[executionPin()]:[])])
  const grant=record(s,key)
  return {key,...grant,trusted:!i.automation&&grant.trusted}
}
export function permitTeamHooks(s:Store,r:Run,pin:ReturnType<typeof teamGrant>,mode:unknown){
  const now=teamGrant(s,r)
  if(now.key!==pin.key||now.epoch!==pin.epoch)throw new Problem(409,'HOOK_REVOKED')
  if(mode==='disable'&&!canDisableHooks(r))throw new Problem(409,'HOOK_REQUIRED')
  if(mode!=='disable'&&mode!=='allow_once'&&(mode!=='trust'||r.input.automation))
    throw new Problem(409,'HOOK_DECISION_EXPIRED')
  if(mode==='trust')s.save('team-hook-trust',pin.key,{trusted:true,epoch:pin.epoch})
  s.save('team-hook-permit',r.id,{key:pin.key,epoch:pin.epoch,mode})
}
export function revokeTeamHooks(s:Store,r:Run){
  const {key,epoch}=teamGrant(s,r)
  s.save('team-hook-trust',key,{epoch:epoch+1,trusted:false})
}
export function enabledTeamHook(s:Store,r:Run,role:AgentRole){
  const p=s.find<Permit>('team-hook-permit',r.id)
  if(p?.mode==='disable')return false
  const now=teamGrant(s,r)
  const expected=r.team!.roles[role.id==='synthesis'&&r.input.recipe==='local-to-review'?'plan':role.id]
  if(!p||p.key!==now.key||p.epoch!==now.epoch||!expected||binding(role)!==binding(expected))
    throw new Problem(409,'HOOK_REVOKED')
  return true
}

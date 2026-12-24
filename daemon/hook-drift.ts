import { AsyncLocalStorage } from 'node:async_hooks'
import { Problem, type Run } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import type { Store } from './store.ts'
import type { HookInfo } from './resources.ts'
import {effectiveSettings} from './setting-sources.ts'

export type Drift={before:HookInfo;after:HookInfo;fingerprint:string;canDisable:boolean}
type Context={run:Run;disabled:Set<string>;dir:string;prior:HookInfo[];ask:(change:Drift)=>Promise<void>;once:Map<string,string>;pending:Map<string,Promise<void>>}
const active=new AsyncLocalStorage<Context>()
export const previousHooks=(store:Store,id:string)=>store.find<HookInfo[]>('hook-original',id)??[]
export function withHookReview<T>(store:Store,run:Run,hooks:HookInfo[],ask:Context['ask'],work:()=>T):T{
  if(run.input.automation||run.input.localInference)return work()
  let prior=previousHooks(store,run.id)
  if(!prior.length&&hooks.length){
    prior=structuredClone([...new Map(hooks.filter(h=>h.executable&&h.provider==='host').map(h=>[h.target+'/'+h.id,h])).values()])
    store.save('hook-original',run.id,prior)
  }
  return prior.length?active.run({run,disabled:new Set(),dir:run.input.dir,prior,ask,once:new Map(),pending:new Map()},work):work()
}
function optional(r:Run,h:HookInfo){
  if(r.input.automation||r.input.localInference||h.provider!=='host')return false
  const g=r.input.graph
  if(!g)return !r.team
  // Only explicitly optional setting links can turn off a changed team hook.
  let found=false
  const matches=(x:string)=>x===h.id||x.normalize('NFC').toLowerCase()===h.name.normalize('NFC').toLowerCase()
  for(const node of g.nodes.filter(x=>x.kind==='Agent'&&x.config.provider===h.target)){
    const policy=effectiveSettings(g,node)
    if(policy.mode('hooks')!=='empty'&&node.config.hooks?.some(matches))return false
    for(const source of policy.contributors('hooks')){
      if(!source.config.hooks?.some(matches))continue
      if(!source.config.optionalHooks)return false
      found=true
    }
  }
  return found
}
export function setHookUse(change:Drift,disabled:boolean){
  const c=active.getStore()
  if(!c||disabled&&!change.canDisable)throw new Problem(409,'HOOK_REPLAN_REQUIRED')
  const k=change.before.target+'/'+change.before.id
  if(disabled)c.disabled.add(k)
  else c.disabled.delete(k)
}
export function hookSkipped(h:HookInfo){return active.getStore()?.disabled.has(h.target+'/'+h.id)}
// A changed file never replaces the executable in a running plan. The operator
// may keep the reviewed in-memory copy for this run, or cancel and plan afresh.
export async function pinnedHook(dir:string,current:HookInfo){
  const c=active.getStore()
  if(!c||c.dir!==dir)return current
  const before=c.prior.find(h=>h.id===current.id&&h.target===current.target)
  if(!before||before.fingerprint===current.fingerprint)return current
  if(!current.executable||current.provider!=='host'||before.name!==current.name||
     before.event!==current.event||before.matcher!==current.matcher||before.order!==current.order||
     before.command!==current.command)throw new Problem(409,'HOOK_REPLAN_REQUIRED')
  const key=current.target+'/'+current.id,fingerprint=hashBody([before.fingerprint,current.fingerprint])
  if(c.once.get(key)!==fingerprint){
    let wait=c.pending.get(fingerprint)
    if(!wait){
      wait=c.ask({before,after:current,fingerprint,canDisable:optional(c.run,before)}).then(()=>{c.once.set(key,fingerprint)})
        .finally(()=>{c.pending.delete(fingerprint)})
      c.pending.set(fingerprint,wait)
    }
    await wait
  }
  return structuredClone(before)
}

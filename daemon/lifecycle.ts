import { Problem, type ReceiptView } from '../shared/contracts.ts'
import { z } from '../shared/flow.ts'
import { hashBody } from '../shared/local.ts'
import type { Store } from './store.ts'

// A PC operator may select only built-in predicates and observations. This
// module never loads project files, runs scripts or dispatches network calls.
const event=z.enum(['blocked','applied','undo','recovery','needs_recovery','aborted'])
const schema=z.strictObject({
  maxFiles:z.number().int().min(1).max(10000).optional(),
  protect:z.array(z.string().regex(/^\.[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/)).max(64).default([]),
  events:z.array(event).max(6).default([...event.options]),
  notify:z.boolean().default(false),
})
type Event=z.infer<typeof event>
type Settings=z.infer<typeof schema> & {invalid:boolean}
function readPolicy():Settings|undefined {
  const raw=process.env.DAYDREAM_APPLY_POLICY
  if (raw===undefined)return
  try {
    if (!raw.trim() || raw.length>8192)throw Error()
    const parsed=schema.parse(JSON.parse(raw))
    return {...parsed,invalid:false,protect:[...new Set(parsed.protect.map(x=>x.toLowerCase()))].sort()}
  } catch {
    // Do not disable enforcement after a typo. The PC can still recover.
    return {...schema.parse({}),invalid:true}
  }
}
// The daemon fixes one policy at startup. Display-only choices never
// invalidate an otherwise valid approval.
const config=readPolicy()
export const lifecycleEnabled=!!config
export function lifecyclePin() {
  if(!config || (!config.invalid&&!config.maxFiles&&!config.protect.length))return []
  return [hashBody(['pc-apply-boundary-v1',config.invalid,config.maxFiles,config.protect])]
}
type Notice={id:string;at:string;kind:Event;runId:string;receiptId?:string;paths:number;reason?:string}
const slot='pc-effect-events-v1'
function history(store:Store) { return store.find<Notice[]>(slot,'recent')??[] }
function append(store:Store,item:Notice) {
  // Notification availability is independent of the effect journal.
  try {
    const previous=history(store)
    if (!previous.some(x=>x.id===item.id))store.save(slot,'recent',[item,...previous.slice(0,199)])
  } catch { /* Never affect a write, recovery or post-commit receipt. */ }
}
export function beforeApply(store:Store,runId:string,reviewHash:string,paths:string[]) {
  if(!config)return
  const reason=config.invalid?'APPLY_POLICY_INVALID':
    config.maxFiles && paths.length>config.maxFiles?'APPLY_POLICY_LIMIT':
    paths.some(path=>config.protect.some(suffix=>path.toLowerCase().endsWith(suffix)))?'APPLY_POLICY_SUFFIX':undefined
  if(!reason)return
  if(config.events.includes('blocked')){
    const id=hashBody([runId,reviewHash,reason])
    store.onRollback(()=>append(store,{id,runId,kind:'blocked',at:new Date().toISOString(),paths:paths.length,reason}))
  }
  throw new Problem(409,reason)
}
const phases:Record<string,Event>={
  applied:'applied', aborted_before_write:'aborted', failed_rolled_back:'recovery',
  recovery_required:'needs_recovery', interrupted:'needs_recovery',
  undone:'undo',partially_undone:'undo','confirm-kept_accepted':'recovery',
}
export function afterEffect(store:Store,r:ReceiptView,phase:string) {
  const kind=phases[phase]
  if(!config || !kind || !config.events.includes(kind))return
  try {
    const notice:Notice={
      id:hashBody([r.id,r.version,kind]),at:new Date().toISOString(),kind,runId:r.runId,
      receiptId:r.id,paths:r.total,
    }
    store.onCommit(()=>append(store,notice))
  } catch { /* The journal always takes precedence. */ }
}
export function pcLifecycle(store:Store) {
  if(!config)return {enabled:false}
  try { return {enabled:true,...config,items:history(store)} }
  catch { return {enabled:true,...config,items:[],unavailable:true} }
}

import { randomUUID } from 'node:crypto'
import { Problem, type PaidProvider } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import type { Rate } from '../web/cost-policy.js'
import { forecast } from '../web/cost-policy.js'
import type { Store } from './store.ts'

type Disclosure = {
  runId:string
  attempt:string
  role:string
  provider:PaidProvider
  model:string
  endpoint:string
  body:unknown
  rate:Rate
  limit:number
  recipients:string[]
}
type Ticket = {preview:Disclosure; token:string; accepted:boolean; expires:number}
// Only a random binding is stored with the tool. Prompt material, the one-use
// ticket and authorization never become part of the graph, replay or event log.
const pending = new Map<string,Ticket>()

export async function requestPayment(preview:Disclosure, authorize:(binding:string)=>Promise<void>) {
  const binding = hashBody([randomUUID(),preview])
  const slot:Ticket = {preview,token:randomUUID(),accepted:false,expires:0}
  pending.set(binding,slot)
  try {
    await authorize(binding)
    if (!slot.accepted || slot.expires<=Date.now()) throw new Problem(403,'DIRECT_CONSENT_REQUIRED')
    return slot.expires
  } finally {
    pending.delete(binding)
  }
}

export function paymentPreview(store:Store,toolId:string) {
  const run = store.list().find(r=>r.tool?.id===toolId)
  const tool = run?.tool
  const slot = tool?.binding && pending.get(tool.binding)
  if (!slot || !run || run.state!=='waiting_tool_approval' || run.paused || !tool ||
      tool.command[0]!=='paid.node' || slot.accepted || slot.preview.runId!==run.id ||
      Date.parse(tool.expiresAt)<=Date.now()) throw new Problem(409,'STALE_DECISION')
  slot.expires=Date.parse(tool.expiresAt)
  return {...slot.preview,token:slot.token,estimate:forecast(slot.preview.rate)}
}

export function confirmPayment(store:Store,binding:string|undefined,
  consent?:{token:string;billing:true;rights:true}) {
  const slot = binding && pending.get(binding)
  if (!slot || slot.accepted || slot.expires<=Date.now() || !consent?.billing || !consent.rights ||
      consent.token!==slot.token) throw new Problem(403,'DIRECT_CONSENT_REQUIRED')
  store.onCommit(()=>{ slot.accepted=true })
}

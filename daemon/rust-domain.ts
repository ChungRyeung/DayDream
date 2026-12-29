// Only bounded data projections go to the local worker. Side effects and all
// grant, credential, authorization and ledger operations stay in the PC host.
import type {AgentRole,Candidate,Run} from '../shared/contracts.ts'
import type {Node} from '../web/graph.js'
import {callActivity} from '../web/usage-activity.js'
import {validCostPlan,matchesAgents,forecast,canonicalCost,type CostPlan,type Rate} from '../web/cost-policy.js'
import {hashBody} from '../shared/local.ts'
import {mergeOpinions} from '../web/review-merge.js'
import {candidateLock,selectionBlocker,selectionMatches,type GroupPreview} from '../web/candidate-gate.js'
import {notificationChanges} from '../web/mobile/state.js'
import {compareRule} from './rust-rules.ts'

type Dispatch=Parameters<typeof callActivity>[0][number]
const dispatch=({runId,role,attempt,purpose,kind,state,awaitingSend,retried,continuation}:Dispatch)=>
  ({runId,role,attempt,purpose,kind,state,awaitingSend,retried,continuation})
export async function activity(rows:Dispatch[]){
  const reference=callActivity(rows)
  // Never split one retry across batches. The dashboard can exceed the IPC
  // frame cap. Retain the complete legacy result in that case.
  if(rows.length>20_000)return reference
  return compareRule('domain.activity',rows.map(dispatch),reference)
}

// Warm a bounded, effect-free quote while planning. The synchronous slot /
// ledger section must never await IPC or reuse prices from another plan.
const quotes=new Map<string,{canonical:CostPlan;estimates:Map<string,number>}>()
export function reservationQuote(plan:CostPlan,rate:Rate){
  const quote=quotes.get(hashBody(plan))
  return {canonical:quote?.canonical??canonicalCost(plan),amount:quote?.estimates.get(rate.id)??forecast(rate)}
}
// Keep malformed extra fields and unknown object values out of IPC. A null
// price cannot pass the strict integer guard. Preserve invalid key counts.
function invalidPlan(value:unknown){
  const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
  const number=(v:unknown)=>Number.isSafeInteger(v)?v:null
  const text=(v:unknown)=>typeof v==='string'?v:null
  if(!object(value)||Object.keys(value).some(k=>!['limit','rates'].includes(k)))return null
  const rates=Array.isArray(value.rates)&&value.rates.length<=64?value.rates.map(row=>{
    if(!object(row)||Object.keys(row).some(k=>!['id','provider','model','input','output','inputRate','outputRate'].includes(k)))return null
    return {id:text(row.id),provider:text(row.provider),model:text(row.model),input:number(row.input),output:number(row.output),
      inputRate:number(row.inputRate),outputRate:number(row.outputRate)}
  }):null
  return {limit:number(value.limit),rates}
}
export async function costDecision(plan:unknown,nodes:Node[]=[]){
  const valid=validCostPlan(plan)
  const expected={valid,matches:valid&&matchesAgents(plan,nodes),forecasts:valid?plan.rates.map(forecast):[]}
  const agents=nodes.filter(n=>n.kind==='Agent').map(({id,config})=>({id,provider:config.provider,model:config.model}))
  if(!valid)return compareRule('domain.cost',{plan:invalidPlan(plan),agents},expected)
  const key=hashBody(plan)
  const ids=plan.rates.map(r=>r.id)
  const [decision,canonical]=await Promise.all([
    compareRule('domain.cost',{plan,agents},expected),
    compareRule('domain.canonical',plan,canonicalCost(plan)),
  ])
  if(decision.matches&&hashBody(plan)===key){
    if(quotes.size>=32)quotes.delete(quotes.keys().next().value!)
    for(const r of canonical.rates)Object.freeze(r)
    Object.freeze(canonical.rates)
    quotes.set(key,{canonical:Object.freeze(canonical),estimates:new Map(ids.map((id,i)=>[id,decision.forecasts[i]]))})
  }
  return decision
}

type Note={path?:string;line?:number;request?:string;evidence?:string;owner?:string;severity?:string}
type Tagged={items:{sources:{owner:number}[]}[];duplicates:number;
  disputedVerdicts:{target:string;verdicts:string[]}[];differentRequests:[string,string,number][]}
const normalized=(x:unknown)=>String(x??'').normalize('NFC').trim().replace(/\s+/gu,' ')

// Review content is never copied to the worker. Per-request symbols retain
// JS NFC / whitespace rules; only finding ordinals and comparison keys cross.
export async function reviewOpinions(input:AgentRole[]):Promise<ReturnType<typeof mergeOpinions>>{
  const reference=mergeOpinions(input)
  const symbols=new Map<unknown,number>()
  const intern=(value:unknown)=>{
    if(!symbols.has(value))symbols.set(value,symbols.size+1)
    return symbols.get(value)!
  }
  const notes:{review:number;note:Note}[]=[]
  const projected=input.map(({target,verdict,findings},review)=>({
    target:intern(target),verdict:intern(verdict),findings:(findings as Note[]??[]).map(note=>{
      notes.push({review,note})
      return {path:note.path?intern(note.path):0,line:note.line??0,
        request:intern(normalized(note.request)),evidence:intern(normalized(note.evidence))}
    })
  }))
  // Replacing the source label with an ordinal does not affect the web
  // grouping key. It lets us compare *every* source, including repeated IDs.
  let ordinal=0
  const marked=mergeOpinions(input.map(r=>({...r,findings:(r.findings as Note[]??[]).map(f=>({...f,owner:ordinal++}))}))) as Tagged
  const expected={
    duplicates:marked.duplicates,
    items:marked.items.map(item=>item.sources.map(source=>source.owner)),
    disputedVerdicts:marked.disputedVerdicts.map(d=>d.verdicts.map(v=>input.findIndex(r=>r.target===d.target&&r.verdict===v))),
    differentRequests:marked.differentRequests.map(([target,path,line])=>notes.findIndex(n=>
      input[n.review].target===target&&n.note.path===path&&n.note.line===line))
  }
  const grouped=await compareRule('domain.reviews',projected,expected)
  if(grouped===expected)return reference
  const items=grouped.items.map(indices=>{
    const first=notes[indices[0]],{path,line,evidence,request}=first.note
    return {target:input[first.review].target,path,line,evidence,request,sources:indices.map(i=>{
      const {review,note}=notes[i]
      return {id:input[review].id,owner:note.owner,severity:note.severity}
    })}
  })
  const disputedVerdicts=grouped.disputedVerdicts.map(indices=>({
    target:input[indices[0]].target,verdicts:indices.map(i=>input[i].verdict)
  }))
  const differentRequests=grouped.differentRequests.map(i=>{
    const {review,note}=notes[i]
    return [input[review].target,note.path,note.line]
  })
  const result={reviews:reference.reviews,items,duplicates:grouped.duplicates,disputedVerdicts,differentRequests}
  // The exact object property order is significant to the ResultSet digest.
  return JSON.stringify(result)===JSON.stringify(reference)?result:reference
}

export async function lockMessage(run:Run,candidate:Candidate,allowedActions:string[]){
  const team=run.team
  return compareRule('domain.candidate',{candidate:candidate.id,state:candidate.state,winner:team?.winner,
    states:team?.candidates.map(c=>c.state),minSuccess:team?.minSuccess,selected:team?.selected,allowedActions,
    closed:!!(run.collected||run.receiptId)},candidateLock({...run,allowedActions},candidate))
}
export async function selectionMessage(p:GroupPreview){
  const {blocker,selectionAllowed}=p
  const missingPaths=p.missingPaths.map((_,i)=>String(i))
  const message=await compareRule('domain.blocker',{missingPaths,blocker,
    duplicateGroupIds:p.duplicateGroupIds?.length?[1]:[],unknownGroupIds:p.unknownGroupIds?.length?[1]:[],selectionAllowed},
    selectionBlocker({...p,missingPaths}))
  return missingPaths.length?selectionBlocker(p):message
}
export async function currentSelection(p:GroupPreview,version:number,c:Candidate,ids:string[]){
  const {stateVersion,candidate,candidatePatchHash,groupIds}=p
  return compareRule('domain.matches',{version,stateVersion,id:c.id,candidate,patchHash:c.patchHash,candidatePatchHash,ids,groupIds},
    selectionMatches(p,version,c,ids))
}

type NoticeView=Parameters<typeof notificationChanges>[1]
export async function noticeCategories(previous:NoticeView|undefined,next:NoticeView){
  // The view is already the authorized coarse projection. Never submit an
  // entire device snapshot, application URL or question text.
  const symbols=new Map<string,string>()
  const alias=(id:string)=>{
    if(!symbols.has(id))symbols.set(id,String(symbols.size))
    return symbols.get(id)!
  }
  const project=(view:NoticeView)=>({
    runs:view.runs.map(({id,state,generation,needsResponse,postTest,pcQuestions})=>
      ({id:alias(id),state,generation,needsResponse,postTest,pcQuestions:pcQuestions?.map(alias)})),
    bots:view.bots?.map(({id,pending,questions})=>({id:alias(id),pending,questions:questions?.map(alias)}))
  })
  return compareRule('domain.notices',{previous:previous&&project(previous),next:project(next)},notificationChanges(previous,next))
}

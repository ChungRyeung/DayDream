import type { FastifyInstance } from 'fastify'
import type { Engine } from './engine.ts'
import type { Store } from './store.ts'
import { projectId } from './project-policy.ts'
import { active, id, looksSecret, type Run, type AgentRole } from '../shared/contracts.ts'

export type Quota = {
  window?: number
  percent?: number
  reset?: number
  retry?: boolean
  reached?: boolean
}
export type MeterSample = {
  failedUsage?: {input_tokens:number;output_tokens:number;cached_input_tokens?:number;cache_write_tokens?:number}
  cacheBasis?: 'input-detail'|'separate-field'|'unconfirmed'
  context?: number
  promptBytes?: number
  outputLimit?: number
  reportedUSD?: number
  limits?: Quota[]
}
type Slot = { id:string; attemptId:string; provider:string; model?:string }
type Usage = {
  input?: number
  output?: number
  cached?: number
  written?: number
}
type Entry = MeterSample & Usage & {
  number:number
  role:string
  attempt:string
  provider:string
  model?:string
  kind:'role'|'consult'
  outcome?:'completed'|'failed'
  at:number
  endedAt?:number
  observed?:number
  limitHistory?:{at:number;limits:Quota[]}[]
  state:'pending'|'reported'|'unknown'|'unsent'
  limited?:boolean
  estimate?:number
  held?:number
  old?:boolean
}
const key='measured-usage-v1'
const maxHistory=32
const safe = (value:unknown) => typeof value === 'string' && /^[\w.-][\w.:/-]{0,149}$/.test(value) &&
  !looksSecret(value) && !value.includes('..') && !value.includes(':/') ? value : undefined
const number = (v:unknown, max=1e10) =>
  typeof v === 'number' && Number.isFinite(v) && v>=0 && v<=max ? v : undefined
const count = (v:unknown) => Number.isSafeInteger(v) ? number(v) : undefined
const limited = (code?:string) => !!code && /^(?:[A-Z]+_RATE_LIMIT|DIRECT_LIMIT)$/.test(code)
function counters(usage: unknown):Usage {
  const u = usage as Record<string,unknown> | undefined
  return { input:count(u?.input_tokens),output:count(u?.output_tokens),
    cached:count(u?.cached_input_tokens), written:count(u?.cache_write_tokens) }
}
function quota(v: Quota, now:number):Quota[] {
  const percent = number(v?.percent,100)
  const window = number(v?.window,60*24*366)
  const reset = number(v?.reset,now+366*86400000)
  const time = reset && reset>=now-86400000 ? reset : undefined
  return percent!==undefined || time || v?.reached===true
    ? [{percent,window:window||undefined,reset:time,reached:v?.reached===true,retry:v?.retry===true}] : []
}

// Sidecar is local to this PC. Its only key is the run ID / reserved call slot.
// It cannot approve a request, change budgets, or cause an external retry.
// Do not copy provider objects, usernames, session IDs, headers, prompts or file paths.
export function openUsage(store:Store,run:Run,ordinal:number,slot:Slot,kind:Entry['kind']) {
  const entry:Entry = {
    number:ordinal,role:safe(slot.id)??'unknown',attempt:safe(slot.attemptId)??'unknown',
    provider:safe(slot.provider)??'unknown',model:safe(slot.model),kind,at:Date.now(),state:'pending',
  }
  let lastSampleWrite=0
  let failed:Usage|undefined
  function persist() {
    try {
      const prior=store.find<Entry[]>(key,run.id)??[]
      const index=prior.findIndex(e=>e.number===ordinal)
      if(index<0) prior.push(entry)
      else if(prior[index].attempt===entry.attempt&&prior[index].state==='pending') prior[index]=entry
      else return
      store.save(key,run.id,prior)
    } catch { /* An optional report must never prevent a write receipt or a model response. */ }
  }
  persist()
  return {
    sample: (s:MeterSample)=>{
      if(entry.state!=='pending')return
      if(s.failedUsage){
        const data=counters(s.failedUsage)
        if(data.input!=null&&data.output!=null)failed=data
      }
      const now=Date.now()
      const firstContext=!entry.context
      const firstLimits=!entry.limits
      if(s.cacheBasis==='input-detail'||s.cacheBasis==='separate-field')entry.cacheBasis=s.cacheBasis
      if(s.context!==undefined)entry.context=count(s.context)||undefined
      if(s.outputLimit!==undefined)entry.outputLimit=count(s.outputLimit)
      if(s.promptBytes!==undefined)entry.promptBytes=count(s.promptBytes)
      if(s.reportedUSD!==undefined)entry.reportedUSD=number(s.reportedUSD,1e6)
      if(Array.isArray(s.limits)) {
        const limits=s.limits.slice(0,4).flatMap(l=>quota(l,now))
        if(limits.length){
          const history=entry.limitHistory??=[]
          // Repeated status frames are not additional changes. Preserve the
          // initial measurement and recent changes, even within the same ms.
          if(JSON.stringify(limits)!==JSON.stringify(entry.limits)){
            if(history.length>=maxHistory)history.splice(1,1)
            history.push({at:now,limits})
          }
          entry.limits=limits
          entry.observed=now
        }
      }
      // Publish the first known window promptly. Later stream samples are
      // coalesced so long calls can stream chart updates without a write per token.
      if((firstContext&&entry.context)||(firstLimits&&entry.limits)||
        (entry.observed===now&&now-lastSampleWrite>=5000)){
        lastSampleWrite=now
        persist()
      }
    },
    finish:(usage:unknown,model?:string,reason?:string,unsent=false)=>{
      if(entry.state!=='pending')return
      Object.assign(entry,!unsent&&usage==null&&failed?failed:counters(usage))
      if(entry.cached==null&&entry.written!=null&&['claude','anthropic-api'].includes(entry.provider))
        entry.cacheBasis='separate-field'
      else if(entry.cached==null)delete entry.cacheBasis
      else if(!entry.cacheBasis||(entry.cacheBasis==='input-detail'&&(entry.input==null||entry.cached>entry.input)))
        entry.cacheBasis='unconfirmed'
      entry.model=safe(model)??entry.model
      entry.endedAt=Math.max(entry.at,Date.now())
      entry.state=unsent?'unsent':entry.input!=null&&entry.output!=null?'reported':'unknown'
      entry.limited=limited(reason)
      persist()
    },
  }
}

export function roleMeters(store:Store,run:Run) {
  try {
    return Object.fromEntries((store.find<Entry[]>(key,run.id)??[])
      .filter(row=>row.kind==='role'&&row.state!=='unsent'&&run.team?.roles[row.role]?.attemptId===row.attempt)
      .map(row=>[row.role,{input:row.input,output:row.output,context:row.context,
        cached:row.cached,written:row.written,cacheBasis:row.cacheBasis,
        limited:row.limited||row.limits?.some(q=>q.reached||q.percent===100)}]))
  } catch {return {}}
}

function historical(r:Run):Entry[] {
  const costs=r.team?.costLedger??r.costLedger
  const roles=new Map<string,AgentRole>()
  for(const a of [...(r.team?.attempts??[]),...Object.values(r.team?.roles??{})]){
    if(!a.sourceAttempt&&a.attemptId&&(a.startedAt||a.usage)) roles.set(a.attemptId,a)
  }
  const role=(a?:AgentRole) => ({
    role:a?.id??'single',attempt:a?.attemptId??r.attemptId,
    provider:a?.provider??r.route?.provider??r.input.provider??'unknown',
    model:safe(a?.actualModel??a?.model??r.actualModel??r.input.model),
    limited:limited(a?.reason??(!r.team?r.reason:undefined)),
  })
  // Older builds have per-call prices only when a cost plan was enabled.
  // Do not add the same turn again by also counting the role or parent run.
  if(costs?.entries.length)return costs.entries.map(c=>{
    const a=roles.get(c.attempt)
    const price=(r.input.graph?.costPlan??r.input.costPlan)?.rates.find(p=>p.id===c.role)
    const latest=costs.entries.filter(e=>e.attempt===c.attempt&&e.kind==='role').at(-1)
    return {
      ...role(a),role:c.role,attempt:c.attempt,model:safe(price?.model)??role(a).model,
      provider:price?.provider??role(a).provider,
      number:c.number,kind:c.kind,at:Date.parse(c.at),input:c.input,output:c.output,
      state:c.state==='reserved'?'unknown':c.state,limited:latest===c&&role(a).limited,old:true,
    }
  })
  const rows:Entry[]=[]
  function append(a?:AgentRole){
    const data=counters(a?a.usage:r.usage)
    rows.push({...role(a),...data,number:rows.length+1,kind:'role',at:Date.parse(a?.startedAt??r.createdAt),
      state:data.input!=null&&data.output!=null?'reported':'unknown',old:true})
  }
  if(r.team)for(const a of roles.values())append(a)
  else if(r.route?.provider!=='manual'&&(r.usage||['completed','accepted','unknown','dispatching'].includes(r.delivery??'')||limited(r.reason)))append()
  return rows
}

function readRunUsage(store:Store,r:Run) {
    const costs=r.team?.costLedger??r.costLedger
    const entries=store.find<Entry[]>(key,r.id)??historical(r)
    // An attempt can contain several model calls and independent consultations.
    // Count its terminal result once, on the last sent role call only.
    const completed=new Map<string,'completed'|'failed'>()
    for(const slot of [...(r.team?.attempts??[]),...Object.values(r.team?.roles??{})]){
      if(slot.sourceAttempt||!slot.attemptId)continue
      if(slot.state==='completed')completed.set(slot.attemptId,'completed')
      else if(slot.state==='failed'||slot.state==='timed_out')completed.set(slot.attemptId,'failed')
    }
    const lastRoleCall=new Map<string,number>()
    for(const e of entries){
      if(e.kind==='role'&&e.state!=='unsent'&&!costs?.entries.some(p=>p.number===e.number&&p.state==='unsent'))
        lastRoleCall.set(e.attempt,Math.max(e.number,lastRoleCall.get(e.attempt)??0))
    }
    const seen=new Set<number>()
    const rows=entries.flatMap(e=>{
      if(e.state==='unsent'||seen.has(e.number))return []
      seen.add(e.number)
      const price=costs?.entries.find(p=>p.number===e.number&&p.role===e.role&&p.attempt===e.attempt)
      if(price?.state==='unsent')return []
      return [{...e,
        outcome:e.kind==='role'&&lastRoleCall.get(e.attempt)===e.number?completed.get(e.attempt):undefined,
        state:e.state==='pending'&&!active.includes(r.state)?'unknown':e.state,
        estimate:price?.state==='reported'?price.actual:undefined,
        held:price?.state==='unknown'||price?.state==='reserved'?price.reservation:undefined,
        limited:e.limited||(e.state==='pending'&&limited(r.team?.roles[e.role]?.reason??r.reason)),
      }]
    })
    return {id:r.id,parent:r.parentId,
      missing:Math.max(0,(r.team?.calls??costs?.entries.length??0)-entries.length),rows}
}

export function projectUsage(store:Store,anchor:Run) {
  const scope=projectId(anchor.input.dir)
  const list=store.list().filter(r=>!r.collected&&r.sessionState!=='deleted'&&projectId(r.input.dir)===scope)
  const ids=new Set(list.map(r=>r.id))
  const runs=list.map(r=>{
    const item=readRunUsage(store,r)
    if(item.parent&&!ids.has(item.parent))item.parent=undefined
    return item
  })
  return {asOf:Date.now(),runs}
}

const maxDashboardRuns=4096
const maxDashboardBytes=8*1024*1024
const stamp=(v:unknown)=>Number.isSafeInteger(v)?number(v,8640000000000000):undefined
const identifier=(v:string)=>safe(v)&&/^[\w.-]+$/.test(v)?v:'unknown'
function numericLimits(values:unknown,at:number){
  if(!Array.isArray(values))return
  const limits=values.slice(0,4).flatMap(value=>quota(value,at))
  return limits.length?limits:undefined
}

// Explicit projection is intentional: a future provider field on a local
// sidecar must not be included in a cross-project report by default.
function dashboardRow(e:Entry):Entry[] {
  const at=stamp(e.at)
  if(at===undefined||!count(e.number)||e.state==='unsent')return []
  const ended=stamp(e.endedAt),observed=stamp(e.observed)
  const history=Array.isArray(e.limitHistory)?e.limitHistory.slice(-maxHistory).flatMap(point=>{
    const time=stamp(point?.at)
    if(time===undefined)return []
    const limits=numericLimits(point?.limits,time)
    return limits?[{at:time,limits}]:[]
  }):[]
  return [{
    at,number:e.number,role:identifier(e.role),attempt:identifier(e.attempt),provider:identifier(e.provider),
    model:safe(e.model),kind:e.kind==='consult'?'consult':'role',
    outcome:e.outcome==='completed'||e.outcome==='failed'?e.outcome:undefined,
    state:e.state==='pending'||e.state==='reported'?e.state:'unknown',
    endedAt:ended!==undefined&&ended>=at&&e.state!=='pending'?ended:undefined,
    old:e.old===true||undefined,limited:e.limited===true,observed,
    input:count(e.input),output:count(e.output),cached:count(e.cached),written:count(e.written),
    cacheBasis:e.cacheBasis==='input-detail'||e.cacheBasis==='separate-field'||e.cacheBasis==='unconfirmed'
      ?e.cacheBasis:undefined,
    context:count(e.context),promptBytes:count(e.promptBytes),outputLimit:count(e.outputLimit),
    reportedUSD:number(e.reportedUSD,1e6),estimate:number(e.estimate,Number.MAX_SAFE_INTEGER),
    held:number(e.held,Number.MAX_SAFE_INTEGER),limits:numericLimits(e.limits,observed??at),
    limitHistory:history.length?history:undefined,
  }]
}

// Read newest first. SQLite's cursor avoids loading every historical prompt
// and patch into memory. The response always ends on a complete run boundary.
function* visibleRuns(store:Store):Iterable<Run>{
  if(!store.db){yield* store.list();return}
  const sql="SELECT data FROM runs WHERE json_extract(data,'$.sessionState') IS NOT 'deleted' "+
    "AND coalesce(json_extract(data,'$.collected'),0)=0 ORDER BY rowid DESC LIMIT ?"
  for(const row of store.db.prepare(sql).iterate(maxDashboardRuns+1))yield JSON.parse(String(row.data))
}

export function dashboardUsage(store:Store) {
  const runs:{id:string;parent?:string;rows:Entry[];missing:number}[]=[]
  const projects=new Map<string,string>()
  let bytes=64,truncated=false
  for(const run of visibleRuns(store)){
    if(run.collected||run.sessionState==='deleted'||identifier(run.id)!==run.id)continue
    if(runs.length>=maxDashboardRuns){truncated=true;break}
    const summary=readRunUsage(store,run)
    const rows=summary.rows.flatMap(dashboardRow)
    const result={id:run.id,parent:summary.parent,rows,
      missing:(count(summary.missing)??0)+summary.rows.length-rows.length}
    bytes+=Buffer.byteLength(JSON.stringify(result))+1
    if(bytes>maxDashboardBytes){truncated=true;break}
    projects.set(run.id,projectId(run.input.dir))
    runs.push(result)
  }
  for(const r of runs)if(!r.parent||projects.get(r.id)!==projects.get(r.parent))delete r.parent
  return {asOf:Date.now(),runs,truncated}
}

export function registerUsageReport(app:FastifyInstance,engine:Engine) {
  // Registered only under the authenticated PC API. No remote bridge, path
  // or provider input is accepted and no model is launched by this handler.
  app.get('/api/usage/dashboard',async()=>dashboardUsage(engine.store))
  app.get('/api/runs/:id/usage',async req=>{
    const run=engine.store.get(id.parse((req.params as {id:string}).id))
    return projectUsage(engine.store,run)
  })
}

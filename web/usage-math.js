import {providers} from './ui.js'
import {cacheInput,inputCount,rollup,tokenCount} from './usage-report.js'

export const HOUR=3600000
const palette={codex:'#9abaff',claude:'#ed946d',gemini:'#8b94fb',antigravity:'#b8a1ff',
  ollama:'#73d4b5',lmstudio:'#e9b366',isolated:'#c599ff','openai-api':'#54bfba',
  'anthropic-api':'#e38582','gemini-api':'#879bfb','xai-api':'#b4b7d3'}
export const providerColor=id=>Object.hasOwn(palette,id)?palette[id]:'#97adc2'
export const providerName=id=>Object.hasOwn(providers,id)?providers[id].split(' · ')[0]:id||'모름'
export const availableProviders=Object.keys(palette)
export const metrics={tokens:'총 토큰',output:'출력',cached:'캐시 읽기',cost:'비용 ($)',calls:'호출 수'}
export const keyOf=r=>r.runId+'#'+r.number
export const modelId=r=>JSON.stringify([r.provider,r.model??''])
export const money=n=>n==null?'—':'$'+n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:n>0&&n<0.01?6:2})
export const short=n=>{
  if(n==null||!Number.isFinite(n))return '—'
  const scale=n>=1e9?['B',1e9]:n>=1e6?['M',1e6]:n>=1e3?['K',1e3]:null
  return scale?+(n/scale[1]).toFixed(2)+scale[0]:n.toLocaleString('en-US')
}
export const format=(n,key)=>key==='cost'?money(n):short(n)
export const percent=(n,of)=>Number.isFinite(n)&&of>0?(100*n/of).toFixed(1)+'%':'—'
export const pad=n=>String(n).padStart(2,'0')
export const dayKey=at=>{
  const d=new Date(at)
  return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())
}
export const hourKey=at=>pad(new Date(at).getHours())+':00'
export const timeLabel=at=>{
  const d=new Date(at)
  return dayKey(at).slice(5).replace('-','.')+' '+pad(d.getHours())+':'+pad(d.getMinutes())
}
export function daysEnding(at,count){
  const d=new Date(at)
  // Local calendar days, including the current day. DST need not be 24h.
  return Array.from({length:count},(_,i)=>dayKey(new Date(d.getFullYear(),d.getMonth(),d.getDate()+1-count+i)))
}
export function range(asOf,period,from,to){
  if(period==='custom'){
    const start=Date.parse(from+'T00:00:00'),end=new Date(to+'T00:00:00')
    if(!Number.isFinite(start)||!Number.isFinite(+end)||start>end||start>asOf)return null
    end.setDate(end.getDate()+1)
    return {start,end:Math.min(asOf+1,+end)}
  }
  return {start:asOf-Number(period)*HOUR,end:asOf+1}
}
export const within=(rows,span)=>span?rows.filter(r=>r.at>=span.start&&r.at<span.end):[]
export function groupBy(rows,fn){
  const map=new Map()
  for(const r of rows){
    const id=fn(r)
    if(!map.has(id))map.set(id,[])
    map.get(id).push(r)
  }
  return map
}
export function flatten(report){
  const seen=new Set(),rows=[]
  for(const run of report.runs)for(const row of run.rows){
    if(row.state==='unsent'||!Number.isFinite(row.at)||row.at>report.asOf)continue
    const r={...row,runId:run.id}
    if(seen.has(keyOf(r)))continue
    seen.add(keyOf(r))
    rows.push(r)
  }
  return rows.sort((a,b)=>b.at-a.at||b.number-a.number)
}
export function scoped(rows,selection,ctx){
  const ids=selection.scope==='project'?new Set(ctx.runs().filter(r=>r.input.dir.toLowerCase()===ctx.dir().toLowerCase()).map(r=>r.id)):null
  const current=ctx.current()?.id
  return rows.filter(r=>(!ids||ids.has(r.runId))&&(selection.scope!=='run'||r.runId===current)&&
    (!selection.provider||r.provider===selection.provider)&&(!selection.role||r.role===selection.role)&&
    (!selection.model||modelId(r)===selection.model))
}
export function rowValue(r,key){
  if(key==='cost')return r.reportedUSD??(r.estimate==null?undefined:r.estimate/1e9)
  if(key==='input')return inputCount(r)
  if(key==='tokens')return tokenCount(r)
  if(key==='calls')return 1
  return r[key]
}
// Read only data explicitly reported for this slot. A reported USD amount
// takes precedence over the price estimate for the same call.
export function stats(rows){
  const t=rollup(rows)
  let estimate=0,priced=0,hits=0,base=0,attributed=0
  const seen=new Set()
  for(const r of rows){
    if(r.state==='unsent'||seen.has(keyOf(r)))continue
    seen.add(keyOf(r))
    if(r.reportedUSD==null&&r.estimate!=null){estimate+=r.estimate/1e9;priced++}
    const input=cacheInput(r)
    if(input>0){base+=input;hits+=r.cached;attributed++}
  }
  const covered=t.reportedCalls+priced
  return {...t,tokens:t.known?t.input+t.output:undefined,output:t.known?t.output:undefined,input:t.known?t.input:undefined,
    cached:t.cachedKnown?t.cached:undefined,written:t.writtenKnown?t.written:undefined,
    cost:covered?t.reported+estimate:undefined,estimate,priced,covered,attributed,
    coverage:t.calls?covered/t.calls:undefined,hit:base?hits/base:undefined}
}
export function buckets(rows,bucket,key){
  const cells=new Map()
  for(const row of rows){
    const id=bucket(row)
    if(!cells.has(id))cells.set(id,{value:undefined,known:0,calls:0})
    const c=cells.get(id),v=rowValue(row,key)
    c.calls++
    if(v!=null){c.value=(c.value??0)+v;c.known++}
  }
  return cells
}
export function intensity(v,max){
  if(v==null)return 'unknown'
  if(v===0||!max)return '0'
  if(v===max)return 'peak'
  return String(1+Math.min(4,Math.floor(Math.sqrt(v/max)*5)))
}
export function latestLimit(rows,window,asOf){
  let latest
  for(const row of rows){
    if(row.state==='unsent')continue
    const at=row.observed??row.at
    for(const sample of [...(row.limitHistory??[]),{at,limits:row.limits}]){
      if(!Number.isSafeInteger(sample.at)||sample.at<=0||sample.at>asOf||latest&&latest.at>sample.at)continue
      const limit=sample.limits?.find(x=>x.window===window&&!x.retry&&
        (x.percent==null?x.reached:Number.isFinite(x.percent)&&x.percent>=0&&x.percent<=100))
      if(limit)latest={...limit,at:sample.at,stale:limit.reset!=null&&limit.reset<=asOf}
    }
  }
  return latest
}

// Keep the PC history clock separate from the account clock. Polling the
// history must never turn an earlier quota sample into a new observation.
export function observationTime(s){
  return Math.max(s.asOf,s.wallAt||0,...Object.values(s.connections??{}).map(x=>x.at||0))
}
export function quotaReading(provider,minutes,records,s){
  const now=observationTime(s)
  const account=s.connections?.[provider]
  const current=account?.status==='connected'?latestLimit([account],minutes,now):undefined
  const history=latestLimit(records,minutes,now)
  const previous=latestLimit((s.observations??[]).filter(r=>r.provider===provider),minutes,now)
  const last=previous&&(!history||previous.at>=history.at)?previous:history
  const sample=current??last
  if(!sample)return {state:'missing'}
  const source=current?'account':sample===previous?'session':'run'
  const expired=sample.stale||(!sample.reset&&now-sample.at>=minutes*60000)
  const state=expired?'expired':now-sample.at>HOUR?'old':current?'current':'history'
  return {state,source,at:sample.at,percent:sample.percent,reset:sample.reset,reached:sample.reached}
}
export function byMetric(groups,key,ascending){
  return [...groups].sort((a,b)=>{
    const av=a.stats[key],bv=b.stats[key]
    if(av==null||bv==null)return av==null?bv==null?0:1:-1
    return (ascending?1:-1)*(av-bv)
  })
}

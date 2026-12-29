// Only scheduling inputs and consent projections cross this pipe. Profile
// content, event bodies, webhook keys and provider settings never do.
import {Problem} from '../shared/contracts.ts'
import {executionSync,m8,quarantined} from './rust-host.ts'
import type {Store} from './store.ts'
export {m8}

const decisions=new Map<string,unknown>()
// Cache only pure predicates over all their inputs, never the current time,
// trigger claims, side effects, execution replies or permission to send.
export function decide<T>(op:string,body:object,repeatable=false):T{
  if(!m8||quarantined())throw new Problem(409,'JOB_UNKNOWN')
  const key=repeatable?JSON.stringify([op,body]):''
  if(key&&decisions.has(key))return decisions.get(key) as T
  const result=executionSync<T>('automation.'+op,body)
  if(key){
    if(decisions.size>=128)decisions.delete(decisions.keys().next().value!)
    decisions.set(key,result)
  }
  return result
}

type Fields={mins:number[];hours:number[];dates:number[];months:number[];days:number[];requireBoth:boolean}
type Segment={start:number;end:number;offset:number}
const tables=new Map<string,Segment[]>()
const fields=new Map<string,Fields>()
const day=86_400_000,minute=60_000
export const tzdb=process.versions.tz??('icu-'+process.versions.icu)

// Node supplies the same IANA tzdata as legacy DayDream. Offset changes are
// rounded to the first matching UTC minute, including non-hour DST changes.
// The Rust scheduler intersects each wall-clock candidate with its segment.
function table(zone:string,after:number,local:(at:number)=>number){
  const year=new Date(after).getUTCFullYear()
  const key=JSON.stringify([tzdb,zone,year])
  const hit=tables.get(key)
  if(hit)return hit
  const begin=Date.UTC(year,0,1)-day,end=Date.UTC(year+10,0,1)+14*day
  if(!Number.isSafeInteger(begin)||!Number.isSafeInteger(end)||begin>after)throw new Problem(400,'INVALID_CRON_DATE')
  const rows:Segment[]=[]
  const offset=(at:number)=>local(at)-at
  let start=begin,current=offset(begin)
  for(let t=begin+day;t<=end;t+=day){
    const value=offset(t)
    if(value===current)continue
    let lo=t-day,hi=t
    while(hi-lo>minute){
      const mid=lo+Math.floor((hi-lo)/minute/2)*minute
      if(offset(mid)===current)lo=mid
      else hi=mid
    }
    rows.push({start,end:hi,offset:current})
    start=hi
    current=value
  }
  rows.push({start,end:end+day,offset:current})
  if(tables.size>=16)tables.delete(tables.keys().next().value!)
  tables.set(key,rows)
  return rows
}
function remember(expression:string,data:Fields){
  if(fields.size>=128)fields.delete(fields.keys().next().value!)
  fields.set(expression,data)
  return data
}
function cronError(error:unknown):never{
  if(error instanceof Error&&['INVALID_CRON','INVALID_CRON_DATE','INVALID_TIME_ZONE'].includes(error.message))
    throw new Problem(400,error.message)
  throw error
}
export function cronShape(expression:string){
  try{return fields.get(expression)??remember(expression,decide<Fields>('cron',{expression}))}
  catch(e){return cronError(e)}
}
export function cronSlot(expression:string,zone:string,after:number,local:(at:number)=>number){
  try{
    const segments=table(zone,after,local)
    const result=decide<{slots:number[];fields:Fields}>('cron',{expression,segments,after,count:1})
    const utc=result.slots[0]
    if(!Number.isSafeInteger(utc)||utc<=after||!segments.some(s=>s.start<=utc&&s.end>utc&&local(utc)===utc+s.offset))
      throw new Problem(400,'INVALID_CRON_DATE')
    remember(expression,result.fields)
    return utc
  }catch(e){return cronError(e)}
}
export function advance(now:number,prior:number,period:number,count=1){
  return decide<number[]>('advance',{now,prior,period,count})
}

// One timer per owner. Writes notify only after the synchronous transaction
// returns to the event loop. A wake recomputes from persisted state, even
// when the transaction rolled back or many events arrived at once.
const wakes=new WeakMap<Store,Partial<Record<'bot'|'canvas',()=>void>>>()
export function notify(store:Store,lane:'bot'|'canvas'){
  wakes.get(store)?.[lane]?.()
}
export function wakeAt(store:Store,lane:'bot'|'canvas',run:()=>Promise<void>,
    next:()=>number|undefined,fail:(e:unknown)=>void){
  let timer:NodeJS.Timeout|undefined,closed=false,busy=false,dirty=false,requested=false
  const arm=(delay:number)=>{
    if(timer)clearTimeout(timer)
    timer=setTimeout(tick,Math.min(60_000,Math.max(20,delay)))
    timer.unref()
  }
  const wake=()=>{
    if(closed||requested)return
    if(busy){dirty=true;return}
    requested=true
    arm(20)
  }
  const tick=async()=>{
    requested=false
    if(closed||busy)return
    busy=true
    try{await run()}catch(e){fail(e)}
    finally{
      busy=false
      if(!closed){
        if(dirty){dirty=false;wake()}
        else try{
          const due=next()
          if(due!==undefined){
            const left=due-Date.now()
            // An overdue cursor surviving a failed tick must not busy-loop.
            arm(left<=0?1000:left)
          }
        }catch(e){fail(e);arm(60000)}
      }
    }
  }
  const registered=wakes.get(store)??{}
  registered[lane]=wake
  wakes.set(store,registered)
  wake()
  return ()=>{
    closed=true
    if(timer)clearTimeout(timer)
    if(registered[lane]===wake)delete registered[lane]
  }
}

// Local projections for the M8 engine: no option payload, user input, response
// content, access token or idempotency key crosses this policy interface.
import { id } from '../shared/contracts.ts'
import { execution, executionSync, m8, m9 } from '../daemon/rust-host.ts'
import type { DecisionWatch } from './tui-view.ts'

export const pcCommand=m9?'.\\DayDream.exe cli':m8?'.\\DayDream-M8.cmd cli':'.\\daydream.cmd'

const verbs = new Set(('web recovery cli help tui native native-recovery database skill-root worktree '+
  'writes files advise consult deps-pin isolate bot live flow run open handoff up down status doctor ui ls gc '+
  'request origin watch context send answer pause resume hooks decide diff checks prepare reject approve '+
  'receipt undo recover cancel export proceed comment retry token rotate pair').split(' '))
const known = new Set('no-open usage swarm project-confirm shell edit-in-code workflow takeover remote-origin remote-port name id version from no-post-test plan code test-agent review coverage a b advisory role-skill max-calls max-cost-usd min-success timeout-sec candidate role memo resolve-note reopen-note line side assignment answer-id all-groups retract dir provider acp capabilities-only brief include-goal resume-check model profile local-only local-steps local-check local-detail skills choose skill hook session source-turn withdraw checkpoint context submission pin forget exclude reset hours trust disable cancel cancel-runs revoke next revise create remove move target group receipt confirm full partial final days accept-existing post-test keep-current review-changes file test scope base watch json send preview all help allow-once deny dry-run kind to recover'.split(' '))

function shape(word:string){
  if(word==='--'||word==='-')return word
  if(word.startsWith('--')){
    const eq=word.indexOf('='), name=word.slice(2,eq<0?undefined:eq)
    return '--'+(known.has(name)?name:'?')+(eq<0?'':'=')
  }
  if(word.startsWith('-'))return '-?'
  return verbs.has(word)?word:id.safeParse(word).success?'#id':'*'
}

type Layout={route:string;items?:(string|number|[string,number,boolean,boolean,boolean])[]}
type Parsed={positionals:string[];values:Record<string,string|boolean|string[]>}

// Rust selects the verb and fields, resolving only local offsets here.
export async function nativeArgs<T extends {positionals:string[];values:object}>(args:string[],launcher=false){
  const layout=await execution<Layout>('commands.parse',{tokens:args.map(shape),launcher},0).catch(error=>{
    if(error.message==='INVALID_COMMAND')throw Error('INVALID_COMMAND')
    throw error
  })
  const parsed:Parsed={values:Object.create(null),positionals:[]}
  for(const field of layout.items??[]){
    if(typeof field==='number')parsed.positionals.push(args[field])
    else if(typeof field==='string')parsed.positionals.push(field)
    else {
      const [name,index,inline,flag,many]=field
      const data=args[index]
      const value=inline?data.slice(data.indexOf('=')+1):data
      if(many)((parsed.values[name]??=[]) as string[]).push(value)
      else parsed.values[name]=flag||value
    }
  }
  return {route:layout.route,parsed:parsed as unknown as T}
}

export function nativeError(code:string,status?:number,kind?:string){
  return executionSync<number>('commands.error',{
    code:/^[A-Z0-9_]{1,100}$/.test(code)?code:'FAILED',
    status:Number.isSafeInteger(status)&&status!>=0?status:0,
    parse:!!kind?.startsWith('ERR_PARSE_ARGS'),
  })
}
export function markResult(kind:'run'|'receipt'|'export',state:string){
  const code=executionSync<number>('commands.result',{kind,state})
  if(code)process.exitCode=code
}

export type TerminalRules={keys:Record<string,string>;actions:string[];prefixMs:number;refreshMs:number}
export function bindings(){return executionSync<TerminalRules>('commands.bindings',{})}
export function current(watch:DecisionWatch,current:object){
  return execution<boolean>('commands.watch',{
    watch,current,deadlineMs:watch.deadline?(Date.parse(watch.deadline)||0):undefined
  },0)
}

// Privileged operations never retry on ambiguous delivery. A frozen journal
// result is authoritative only for the exact request, run and effect.
const pieces=new Set(('providers plan sessions questions preview flows run runs prepare retry withdraw bots '+
  'resume bot-automations toggle advice send apply recover undo exports gc release files file-groups '+
  'receipts confirm-kept messages').split(' '))
export function routeTemplate(path:string){
  return path.split('/').map(s=>!s||pieces.has(s)?s:id.safeParse(s).success?'#':'*').join('/')
}
export type ApiPlan={timeout:number;action:string;record:boolean}
export async function policy(path:string,post:boolean){
  return execution<ApiPlan>('commands.api',{path:routeTemplate(path),post},0)
}
type Receipt={key:string;action:string;target:string;bodyHash:string;runId:string;status:string;
  result?:{id:string;runId:string;state:string}}
export async function reconcile<T>(
  api:<A>(path:string)=>Promise<A>, path:string, key:string, hash:string
):Promise<T|undefined>{
  const receipt=(await api<{receipt?:Receipt}>('/requests/'+key))?.receipt
  const result=receipt?.result
  if(!receipt||!result||!id.safeParse(result.id).success||!id.safeParse(result.runId).success)return
  const target=path.split('/')[2]
  const known=await execution<boolean>('commands.receipt',{
    path:routeTemplate(path),action:receipt.action,status:receipt.status,state:result.state,
    sameKey:receipt.key===key,sameHash:receipt.bodyHash===hash,sameTarget:receipt.target===target,
    sameRun:receipt.runId===result.runId,
    sameReceipt:(receipt.action==='apply'?result.runId:result.id)===target,
  },0)
  if(known)return result as T
}
export async function retryPermitted(path:string,record:boolean,confirmed:boolean,rows:{
  key:string;path:string;hash:string;unreceived?:boolean
}[],intent:{key:string;hash:string}){
  const matching=rows.filter(row=>row.path===path&&row.hash===intent.hash&&row.key===intent.key)
  return execution<boolean>('commands.retry',{path:routeTemplate(path),record,confirmed,
    unreceived:!!matching[0]?.unreceived,matches:matching.length===1},0)
}

import { looksSecret, type Case, type Run } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import type { Store } from './store.ts'
import type { TextFile } from './workspace.ts'

// Keep presentation hints out of the canonical result, comparison, evidence
// hashes, role handoffs and remote events. Treat all reporter fields as input.
type Hint = { category:string; operator?:string; path?:string; line?:number; types?:string }
const hints=new WeakMap<Case,Hint>()
export function diagnostic(row:Case,raw?:{category?:unknown;operator?:unknown;path?:unknown;line?:unknown;
  expectedType?:unknown;actualType?:unknown}):Case{
  if(row.status!=='failed'||!raw)return row
  const category=typeof raw.category==='string'?
    /\b(AssertionError|AssertionFailedError|TypeError|RangeError|ReferenceError|KeyError|IndexError|ValueError|AttributeError|ZeroDivisionError|TimeoutError)\b/.exec(raw.category.slice(0,256))?.[1]:undefined
  const operator=typeof raw.operator==='string'&&
    /^(?:equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notStrictEqual|notDeepEqual|notDeepStrictEqual|match|doesNotMatch|throws|rejects|ok|fail)$/.test(raw.operator)?raw.operator:undefined
  const path=typeof raw.path==='string'&&raw.path.length<=256?
    raw.path.replaceAll('\\','/').replace(/^<slot>\//,''):undefined
  const line=typeof raw.line==='number'&&Number.isSafeInteger(raw.line)&&raw.line>0&&raw.line<10_000_000?raw.line:undefined
  const type=(s:unknown)=>typeof s==='string'&&['null','array','object','string','number','boolean','undefined',
    'function','bigint','symbol'].includes(s)
  const types=type(raw.expectedType)&&type(raw.actualType)?'expected '+raw.expectedType+', actual '+raw.actualType:undefined
  hints.set(row,{category:category??'Failure',operator,path,line,types})
  return row
}
type Failure={row:number;idHash:string;causeHash:string;category:string;operator?:string;at?:string;types?:string}
export type DraftReport={passed:number;failed:number;skipped:number;ref?:string;failures?:Failure[]}
type Evidence={
  role:string;stage:string;attempt:string;suite:string;ref:string;bytes:number;at:string
  counts:DraftReport;sections:Failure[];first:string;last:string;instructionVersion?:number
  roleAttempt?:string;candidateAttempt?:string
}

// Keep a bounded, navigable index even when the check table is too large
// to send. No test titles, assertion values, stdout or stack text are saved.
export function recordToolOutput(
  store:Store,run:Run,role:string,stage:string,suite:string,cases:Case[],
  visible:TextFile[],detail=false,
  instructionVersion=run.team ? run.team.instructionVersion??0 : run.instructionVersion??run.turn,
  owner?:{roleAttempt:string}|{candidateAttempt:string},
):DraftReport{
  const source=JSON.stringify(cases)
  // Parallel roles and rechecks can produce identical cases. Keep old indexes
  // intact and mark new results with the attempt captured before the check.
  const ref=hashBody([run.id,run.attemptId,role,stage,suite,sha(source),instructionVersion,...(owner?[owner]:[])])
  const counts={passed:0,failed:0,skipped:0}
  const sections:Failure[]=[]
  const available=new Map(visible.filter(f=>f.path.length<=200&&!looksSecret(f.path))
    .map(f=>[f.path,f.content.split('\n').length]))
  const excerpt=(c:Case)=>c.status+' · '+sha(c.id).slice(0,16)
  for(const [i,c] of cases.entries()){
    counts[c.status]++
    if(c.status!=='failed'||sections.length>=128)continue
    const h=hints.get(c)
    const at=h?.path&&h.line&&(available.get(h.path)??0)>=h.line?h.path+'#L'+h.line:undefined
    sections.push({row:i+1,idHash:sha(c.id).slice(0,16),causeHash:sha(c.cause??'').slice(0,16),
      category:h?.category??'Failure',operator:h?.operator,types:h?.types,at})
  }
  const reports=store.find<Evidence[]>('tool-reports',run.id)??[]
  const row:Evidence={role,stage,attempt:run.attemptId,suite,ref,instructionVersion,...owner,at:new Date().toISOString(),
    bytes:Buffer.byteLength(source),counts,sections,first:excerpt(cases[0]),last:excerpt(cases[cases.length-1])}
  const next=[...reports.filter(item=>item.ref!==ref),row].slice(-48)
  while(next.length>1&&Buffer.byteLength(JSON.stringify(next))>256*1024)next.shift()
  store.save('tool-reports',run.id,next)
  if(!detail||!sections.length)return counts
  const failures:Failure[]=[]
  for(const failure of sections){
    if(failures.length>=5||Buffer.byteLength(JSON.stringify([...failures,failure]))>1024)break
    failures.push(failure)
  }
  return {...counts,ref,failures}
}

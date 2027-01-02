// Compatibility checks operate on metadata. Actual prompts, names of skills,
// models, hooks and the serialized user handoff never cross the rules pipe.
import { assignment, canvasAssignment, type Role } from '../shared/contracts.ts'
import { compareRule } from './rust-rules.ts'

type Range={start:number;end:number}
export function rangeMeta(source:string,{start,end}:Range) {
  const selected=source.slice(start,end)
  return {start,end,length:source.length,nonBlank:!!selected.trim(),
    startsLow:/^[\uDC00-\uDFFF]/.test(selected),endsHigh:/[\uD800-\uDBFF]$/.test(selected)}
}

// Count widths AFTER JSON.stringify. Escapes, omitted keys and paired
// surrogates are then charged exactly as they appear in the actual request.
export function contextWidths(data:string){
  const widths=[0,0,0,0]
  for(const scalar of data){
    const n=scalar.codePointAt(0)!
    widths[n<0x80?0:n<0x800?1:n<0x10000?2:3]++
  }
  return widths
}

// Session checkpoints use synchronous transactions. Queue a pure comparison
// outside the transaction, preserving the original synchronous allow/deny path.
export function auditPoint(kind:'range'|'context',meta:ReturnType<typeof rangeMeta>|number[],accepted:boolean){
  queueMicrotask(()=>{void compareRule('contract.'+kind,meta,accepted)})
}

// The pinned Zod string validators count Unicode code points, whereas source
// ranges address UTF-16 code units. Keep these two length contracts distinct.
const pathLength=(path:unknown)=>typeof path==='string'&&path.length<=4096&&!/[\x00-\x1f\x7f-\x9f]/.test(path)?[...path].length:0
function field(k:string,v:unknown){
  switch(k){
    case 'provider':return canvasAssignment.shape.provider.safeParse(v).data??null
    case 'effort':return assignment.shape.effort.safeParse(v).data??null
    case 'model':{
      const model=typeof v==='string'?v.trim():''
      return model.startsWith('-')?0:pathLength(model)
    }
    case 'skills':case 'hooks':return Array.isArray(v)?v.slice(0,17).map(pathLength):null
    case 'localSteps':case 'outputTokens':return Number.isSafeInteger(v)?v:null
    case 'required':case 'localCheck':case 'localDetail':return typeof v==='boolean'?v:null
    default:return null
  }
}
export function assignmentMeta(value:unknown,canvas=false){
  if(!value||typeof value!=='object'||Array.isArray(value))return {canvas,fields:null}
  const fields:Record<string,unknown>=Object.create(null)
  for(const [key,v] of Object.entries(value)){
    if(!Object.hasOwn(assignment.shape,key)){fields.unrecognized=null;break}
    if(v!==undefined)fields[key]=field(key,v)
  }
  return {canvas,fields}
}

// Binding also receives enriched AgentRole objects with run state and output.
// Only project the declared assignment; strict rejection of foreign request
// keys already occurs at the original API boundary.
export async function compareBoundRole(role:Role,canvas:boolean){
  const schema=canvas?canvasAssignment:assignment
  const input=Object.fromEntries(Object.keys(schema.shape).filter(k=>Object.hasOwn(role,k)).map(k=>[k,role[k as keyof Role]]))
  return compareRule('contract.assignment',assignmentMeta(input,canvas),schema.safeParse(input).success)
}

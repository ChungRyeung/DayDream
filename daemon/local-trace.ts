import type { Store } from './store.ts'

export type LocalView = {
  provider:'ollama'|'lmstudio'
  model:string
  context:number
  promptBytes:number
  outputLimit:number
  additionalCalls?:number
  checkAllowed?:boolean
  mode:'full'|'requested'|'auto'|'tool'
  files:{path:string;lines:number;bytes:number;hash:string;ranges:{from:number;to:number}[]}[]
}
type Counts={input_tokens:number;output_tokens:number}
type Fragment={bytes:number;hash:string;reason:string;excerpt?:string;clipped?:boolean}
export type LocalEvent =
  | {kind:'chain';steps:unknown[]}
  | {kind:'sending';view:LocalView}
  | {kind:'reply';usage:Counts}
  | {kind:'truncated';fragment:Fragment;usage?:Counts}
  | {kind:'read';requests:string[]}
  | {kind:'edits';paths:string[];failedAt?:number;reason?:string;rejected?:{path:string;reason:string;first:number}[]}
  | {kind:'inspect';action:'git'|'syntax';results:unknown}
  | ({kind:'check'} & import('./tool-output.ts').DraftReport)

type Entry = {
  attempt:string
  role:string
  at:string
  view:LocalView
  usage?:Counts
  fragment?:Fragment
  edits?:Extract<LocalEvent,{kind:'edits'}>
  chain?:unknown[]
  tool?:Extract<LocalEvent,{kind:'check'|'read'|'inspect'}>
}
// Kept separately from Run, public events, prompt history and role handoffs.
// A later attempt from a role cannot update an earlier attempt's trace.
export function localTrace(store:Store,id:string,attempt:string,role='single'){
  let at=-1
  return (event:LocalEvent)=>{
    const entries=store.find<Entry[]>('local-turns',id)??[]
    if(event.kind==='sending'){
      at=entries.length
      entries.push({attempt,role,at:new Date().toISOString(),view:event.view})
    }else{
      const row=entries[at]
      if(!row||row.attempt!==attempt||row.role!==role)return
      if(event.kind==='truncated'||event.kind==='reply'){
        row.usage=event.usage
        if(event.kind==='truncated')row.fragment=event.fragment
      }else if(event.kind==='edits')row.edits=event
      else if(event.kind==='chain')row.chain=event.steps
      else row.tool=event
    }
    store.save('local-turns',id,entries)
  }
}

import type { Approval, Run, ReceiptState } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import type { DiskFile } from './effects.ts'
import type { Journal } from './journal.ts'
import { execution,executionSync } from './rust-host.ts'

export function approvalDecision(run:Run,approval:Approval,requested:string,queued:boolean,policy:string){
  const r=run.review
  return executionSync<'link'|'claim'>('journal.approve',{
    state:run.state,version:run.stateVersion,queued,policy,requested,
    decision:run.decisionHash,receipt:run.receiptId,approval,
    review:r&&{generation:r.generation,reviewHash:r.reviewHash,acceptExisting:r.acceptExisting,
      policyHash:r.policyHash,expiry:Date.parse(r.expiresAt)||0},
  })
}
export function interrupted(r:Journal){
  return executionSync<'abort'|'hold'>('journal.restart',{state:r.state,
    changed:r.operations.some(o=>o.intent||o.applied)})==='abort'
}
export function restoreDecision(r:Journal,action:string,
    body:{version:number;groups?:string[];observation?:string},actual?:string){
  return execution<string[]>('journal.restore',{
    version:r.version,requested:body.version,state:r.state,action,expired:!!r.backupExpiredAt,
    left:r.groups.filter(g=>!g.restored).map(g=>g.id),groups:body.groups,actual,observation:body.observation,
  },0)
}
export async function writeOrder(r:Journal,reverse:boolean){
  const indices=await execution<number[]>('journal.order',{
    selected:r.selected,blocked:[...new Set(r.blocked)],reverse,
    files:r.operations.map(o=>({group:o.group,path:o.before.path,remove:o.content===null,
      applied:!!o.applied,restored:!!o.restored,intent:!!o.intent})),
  },0)
  return indices.map(i=>r.operations[i])
}
export function restoreResult(r:Journal){
  return execution<{groups:string[];state:ReceiptState}>('journal.finish',{
    selected:r.selected,blocked:[...new Set(r.blocked)],direction:r.direction,
    groups:r.groups.map(g=>({id:g.id,restored:g.restored,pending:r.operations.some(o=>
      o.group===g.id&&(o.intent||o.applied&&!o.restored))})),
  },0)
}
export function writeFailure(r:Journal,stopped:boolean){
  return execution<'hold'|'abort'|'rollback'>('journal.failure',{
    changed:r.operations.some(o=>o.intent||o.applied),reason:r.problem,stopped
  },0)
}
export function resolveIntent(actual:DiskFile,intent:{before:DiskFile;planned:DiskFile}){
  const digest=(f:DiskFile)=>hashBody([f.path,f.identity,f.content,f.attributes!==undefined,f.attributes])
  return execution<'unchanged'|'confirm'|'block'>('journal.intent',{
    before:digest(intent.before),actual:digest(actual),planned:digest(intent.planned),
    present:intent.planned.content!==null,
  },0)
}

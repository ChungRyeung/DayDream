import type { Engine } from './engine.ts'
import { clean,looksSecret,view,Problem,type Run,type Team } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { candidateGroups,semantic } from '../web/graph.js'
import type { FlowInput } from '../shared/flow.ts'
import { sealRole,requireCandidateNote } from './team-evidence.ts'
import { assertCanvas } from './flow-guard.ts'
import { policy } from './review.ts'
import { requiresLocalInference } from './provider-policy.ts'

type Route=NonNullable<Team['corrections']>['routes'][number]
type Recipient=Omit<Route,'source'|'reviewer'|'reviewId'|'ref'>
type Issue={ref:string;source:string;reviewer?:string;reviewId?:string;targetHash?:string;path?:string;
  line?:number;side?:string;text:string;recipients:Recipient[]}
function requireReady(ok:unknown):asserts ok{
  if(!ok)throw new Problem(409,'CORRECTION_CHANGED')
}
const safe=(s:string)=>s.length<=8192&&s.isWellFormed()&&clean(s)===s&&!looksSecret(s)

export function routingOptions(engine:Engine,parent:Run){
  const {team,input}=parent,graph=input.graph
  requireReady(team&&graph&&!engine.slots.has(parent.id)&&!requiresLocalInference(input)&&
    view(parent).allowedActions.includes('canvas_comment'))
  assertCanvas(engine.store,parent,policy())
  const compete=graph.nodes.some(n=>n.kind==='Check'&&n.config.mode==='compete')
  const groups=candidateGroups(graph)
  const changes=new Map<string,Set<string>>()
  const authors=Object.values(team.roles).flatMap(r=>{
    if(!['code','test'].includes(r.nodeRole??'')||r.state!=='completed'||!r.identity||!r.patchHash||!r.patch)return []
    const asset=sealRole(engine.store,parent,r)
    requireReady(asset)
    changes.set(r.id,new Set(asset.edits.map(e=>e.path)))
    const candidate=compete?groups.find(g=>g.ids.includes(r.id))?.id:'combined'
    if(!candidate)return []
    const combined=team.candidates.find(c=>c.id===candidate&&!!c.patchHash)
    return [{role:r.id,attempt:r.attemptId,patchHash:r.patchHash,candidate,
      candidateAttempt:combined?.attemptId,candidatePatchHash:combined?.patchHash}]
  })
  const rows:Issue[]=[]
  const append=(row:Omit<Issue,'ref'>)=>{
    if(!row.recipients.length||!safe(row.text)||rows.length>=256)return
    rows.push({...row,ref:hashBody([parent.id,parent.stateVersion,parent.snapshotHash,team.selectionHash,row])})
  }
  for(const note of team.comments){
    if(note.stale||note.resolvedAt)continue
    requireCandidateNote(engine.store,parent,note)
    const recipients=authors.filter(a=>a.role===note.role&&a.attempt===note.attemptId&&note.patchHash===a.patchHash&&
      (!note.candidate||note.candidate.id===a.candidate))
    append({source:note.id,path:note.path,line:note.line,side:note.side,text:note.text,recipients})
  }
  for(const review of team.reviews){
    const r=team.roles[review.roleId]
    if(review.verdict!=='changes_requested'||!r||r.state!=='completed'||r.attemptId!==review.attemptId||
      r.targetHash!==review.targetHash||review.policyVersion!==policy()||r.target!==review.scope)continue
    sealRole(engine.store,parent,r)
    requireReady(hashBody(r.findings??[])===hashBody(review.findings)&&
      (r.summary??'')===review.summary&&r.verdict===review.verdict)
    const [issuer,port]=review.scope.split('.')
    if(!['patch','candidate','final','checks','finalChecks'].includes(port))continue
    const eligible=authors.filter(a=>port==='patch'?a.role===issuer:
      team.selected?a.candidate===team.selected:!compete)
    const details=review.findings.length?review.findings:[{request:review.summary}]
    for(const [index,raw] of details.entries()){
      if(!raw||typeof raw!=='object')continue
      const f=raw as Record<string,unknown>
      if(typeof f.request!=='string')continue
      const text=[typeof f.evidence==='string'?f.evidence:'',f.request].filter(Boolean).join('\n')
      const path=typeof f.path==='string'?f.path.replaceAll('\\','/'):undefined
      const line=typeof f.line==='number'&&Number.isSafeInteger(f.line)&&f.line>0?f.line:undefined
      const actual=path&&path!==issuer+'.patch'&&path!==port+'.json'?path:undefined
      const recipients=eligible.filter(a=>{
        const owner=team.roles[a.role]
        if(actual&&!owner.writePaths?.includes(actual))return false
        // Keep role-scoped material out of recipients with a narrower file grant.
        if([...input.files,...input.tests].some(name=>!owner.files.includes(name)&&text.includes(name)))return false
        return true
      })
      const exact=actual?recipients.filter(a=>changes.get(a.role)?.has(actual)):[]
      append({source:review.reviewId+'/'+index,reviewId:review.reviewId,reviewer:r.id,targetHash:review.targetHash,
        text,path,line,recipients:exact.length?exact:recipients})
    }
  }
  return rows
}

export function correctionPlan(engine:Engine,body:FlowInput){
  const {corrections:choice,rerun}=body
  requireReady(choice&&rerun&&!body.reply)
  const run=engine.store.get(rerun.parentId)
  requireReady(run.stateVersion===choice.stateVersion&&run.graphHash===hashBody(semantic(body.graph))&&
    run.input.flowId===body.flowId&&run.input.flowVersion===body.version&&
    hashBody(run.input.answers??{})===hashBody(body.answers??{}))
  const rows=routingOptions(engine,run)
  const routes:Route[]=[]
  const messages=new Map<string,Omit<Issue,'recipients'>[]>()
  for(const item of choice.items){
    const row=rows.find(x=>x.ref===item.ref)
    const actor=row?.recipients.find(x=>x.role===item.role)
    requireReady(row&&actor&&!routes.some(x=>x.ref===row.ref))
    const {recipients,...request}=row
    routes.push({...actor,source:row.source,ref:row.ref,reviewer:row.reviewer,reviewId:row.reviewId})
    messages.set(item.role,[...messages.get(item.role)??[],request])
  }
  requireReady(messages.size===rerun.from.length&&new Set(rerun.from).size===messages.size&&
    rerun.from.every(id=>messages.has(id)))
  const packets=[...messages].map(([role,requests])=>{
    const old=run.team!.roles[role]
    const patch=choice.includePatch?old.patch:undefined
    const value=JSON.stringify({requests,patch})
    if(value.length>15800||looksSecret(value))throw new Problem(409,'CORRECTION_TOO_LARGE')
    return {role,value}
  })
  return {run,packets,link:{parent:run.id,routes}}
}

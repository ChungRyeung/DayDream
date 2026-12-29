// PC projection for the pure M5 rules process. Never send paths, project
// contents, settings, model prompts, approval tokens, or terminal text.
import {hashBody} from '../shared/local.ts'
import {isPaid,type RunInput,type Run} from '../shared/contracts.ts'
import {affected,analyze,candidateGroups,proofContracts,semantic,testRunner,validateShape,
  workspaceCode,workspaceOps,workspaceTests,type Graph,type Analysis,type Provider} from '../web/graph.js'
import {reviewWave} from '../web/review-merge.js'
import {compareRule} from './rust-rules.ts'
import {ruleReceipt} from './rule-replay.ts'
import type {reusePlan} from './flow-reuse.ts'

// The live coordinator owns real-time permission and enforces it again on send.
// The worker only sees opaque role IDs and bounds, never the active question.
export async function liveAudience(r:Run,live:{sharedAllowed:boolean;sharedCalls:number;sharedRecipients:string[]}){
  const team=r.team
  if(!team)return live
  const roles=Object.values(team.roles)
  const ids=roles.filter(row=>row.identity&&row.id!=='synthesis').map(row=>row.id)
  const result=await compareRule('graph.audience',{
    roles:roles.map(row=>({id:row.id,bound:!!row.identity})),synthesize:r.input.recipe==='local-to-review',
    revisable:live.sharedAllowed,used:team.calls,limit:team.maxCalls
  },{ids:live.sharedAllowed?ids:[],calls:live.sharedCalls,allowed:live.sharedAllowed})
  const sharedRecipients=result.ids.map(id=>{
    const row=team.roles[id]
    return [id,row?.provider,row?.model].filter(Boolean).join(' · ')
  })
  return JSON.stringify(sharedRecipients)===JSON.stringify(live.sharedRecipients)?
    {sharedRecipients,sharedCalls:result.calls,sharedAllowed:result.allowed}:live
}

// Keep localized messages and the ordering of all errors in the legacy
// validator. Compare the exact multiset (including node and port) we own.
const managed=new Set([
  'DUPLICATE_NODE','SCOPE_MISMATCH','DUPLICATE_SUBFLOW','SUBFLOW_MEMBER_CHANGED','DUPLICATE_TASK',
  'UNKNOWN_OUTPUT','UNKNOWN_INPUT','PORT_TYPE_MISMATCH','FINAL_REQUIRES_APPLY','CROSS_GROUP_PATCH',
  'DUPLICATE_EDGE','DUPLICATE_INPUT','MISSING_INPUT','MERGE_WIRING','SWARM_INVALID_TARGETS',
  'MULTIPLE_SOURCES','UNBOUND_PATCH','UNBOUND_REVIEW','CYCLE','AGENT_REQUIRED','BUDGET_EXHAUSTED',
  'READ_ONLY','CODE_REQUIRED','COMPETITION_AUTHORS','INVALID_MINIMUM','TEST_AUTHOR_REQUIRED',
  'TEST_LIMIT','TEST_REQUIRED','DUPLICATE_OR_EXCESS_PATH','TEST_ROLE_REQUIRED','NODE_TEST_REQUIRED',
  'MIXED_TEST_RUNNERS',...['INPUT','WORKSPACE','CHECK','APPROVAL','APPLY'].flatMap(k=>['MISSING_'+k,'MULTIPLE_'+k]),
])
const slash=(s:string)=>s.replaceAll('\\','/')
function workspaceProjection(g:Graph) {
  const node=g.nodes.find(n=>n.kind==='Workspace')
  if(!node)return
  const w=node.config
  const keys=new Map<string,number>()
  const originals:string[]=[]
  const {create,moves,remove}=workspaceOps(w)
  const path=(field:string)=>(raw:string)=>{
    const file=slash(raw)
    const key=file.normalize('NFC').toLowerCase()
    if(!keys.has(key))keys.set(key,keys.size)
    originals.push(file)
    const filename=file.split('/').at(-1)!
    const parts=filename.split('.')
    const stem=parts.slice(0,-1).join('.')
    const suffix=parts.at(-1)??''
    const tag=parts.at(-2)?.toLowerCase()
    return {field,key:keys.get(key)!,ext:parts.length>=2&&/^(?:py|[mc]?[jt]s)$/i.test(suffix)?suffix:'',
      prefix:stem.startsWith('test_')&&stem.length>5,suffix:stem.endsWith('_test')&&stem.length>5,
      tag:parts.length>=3&&(tag==='test'||tag==='spec')?tag:'',
      vitest:/(?:^|\/)vitest\/|\.vitest\.(?:test|spec)\./i.test(file)}
  }
  // Preserve JS array order. Appended creates precede moved destinations in
  // code scope and follow existing test paths in test scope.
  const paths=[...(w.files??[]).map(path('file')),...(w.tests??[]).map(path('test')),
    ...create.map(path('create')),...moves.map(m=>m.to).map(path('move'))]
  const ids=(files:string[])=>{
    const seen=new Set<number>()
    return files.map(p=>{
      const i=originals.findIndex((s,n)=>s===p&&!seen.has(n))
      seen.add(i)
      return i
    })
  }
  const code=workspaceCode(w),tests=workspaceTests(w)
  // Identical literals may intentionally be present in an invalid draft.
  // Select the same origin class even when the code and test names overlap.
  const indexes=(suite:boolean)=>paths.flatMap(({field},i)=>{
    const isTest=field==='test'||field==='create'&&!!testRunner(originals[i])
    return isTest===suite?[i]:[]
  })
  const duplicate=new Set(originals).size!==originals.length
  return {originals,input:{id:node.id,paths,operations:!!(create.length||remove.length||moves.length)},
    expected:{code:duplicate?indexes(false):ids(code),tests:duplicate?indexes(true):ids(tests),
      runners:[...new Set(tests.map(p=>testRunner(p)??''))].sort()}}
}
export function graphProjection(g:Graph,report=analyze(g)){
  const workspace=workspaceProjection(g)
  const input={
    scope:g.scope,stopAt:g.stopAt,maxCalls:g.maxCalls,edges:g.edges,
    nodes:g.nodes.map(({id,kind,config:c})=>({id,kind,role:c.role,orchestrator:c.orchestrator,research:c.research,
      group:c.groupId,compete:c.mode==='compete',minSuccess:c.minSuccess,requireTest:c.requireTest})),
    fragments:(g.fragments??[]).map(p=>({id:p.id,members:Object.values(p.members)})),
    workspace:workspace?.input,
  }
  const canonical=semantic(g)
  const {layers,calls,workspaces,checks}=report
  const issues=report.errors.filter(e=>managed.has(e.code)).map(e=>[e.code,e.node??'',e.port??''].join(':')).sort()
  const expected={layers,calls,workspaces,checks,issues,scope:workspace?.expected??null,
    ids:canonical.nodes.map(n=>n.id),wires:canonical.edges}
  return {input,expected,canonical,files:workspace?.originals??[]}
}
export async function graphPlan(g:Graph,report:Analysis=analyze(g)){
  const {input,expected,canonical,files}=graphProjection(g,report)
  const decision=await compareRule('graph.plan',input,expected)
  const {layers,calls,workspaces,checks,scope}=decision
  const byId=new Map(canonical.nodes.map(n=>[n.id,n]))
  // Duplicate node IDs are valid editor diagnostics but not executable graphs.
  const ordered=byId.size===canonical.nodes.length?decision.ids.map(id=>byId.get(id)!):canonical.nodes
  const graphHash=hashBody({...canonical,nodes:ordered,edges:decision.wires})
  return {report:{...report,layers,calls,workspaces,checks},graphHash,
    code:scope?.code.map(i=>files[i])??[],tests:scope?.tests.map(i=>files[i])??[]}
}
export async function graphReport(g:unknown){
  const raw=analyze(g)
  return validateShape(g)?(await graphPlan(g,raw)).report:raw
}
function changeProjection(g:Graph){
  const {nodes,edges,fragments,...policy}=semantic(g)
  const contracts=proofContracts(g)
  return {policy:hashBody(policy),edges,nodes:nodes.map(n=>({
    id:n.id,leader:!!n.config.orchestrator,delegation:hashBody([n.config.role,n.config.paths]),
    local:hashBody([n,contracts.get(n.id),(fragments??[]).filter(p=>Object.values(p.members).includes(n.id))]),
  }))}
}
export async function changedNodes(before:Graph,after:Graph){
  const legacy=affected(before,after)
  if(!validateShape(before)||!validateShape(after))return legacy
  return compareRule('graph.change',{before:changeProjection(before),after:changeProjection(after)},legacy)
}

type Reuse=ReturnType<typeof reusePlan>
type Resolved={id:string;provider:Provider;reason?:string;identity?:string;hooks:string[]}
// Called only after assertCanvas, binding comparison and the original evidence
// seals. Rust never receives a transcript, reusable artifact, or file handle.
export async function graphReplay(input:RunInput,roles:Resolved[],layers:string[][],prior:Reuse):Promise<Reuse>{
  const {parent,signatures}=prior,g=input.graph!
  if(!parent?.team||!parent.input.graph)return prior
  const team=parent.team
  let shared=prior.sharedInstructions
  if(shared){
    const values=shared.rules.map(r=>r.text)
    const part={ids:Object.keys(team.roles),edges:parent.input.graph.edges,
      scopes:team.instructionScopes??values.map(()=>null),
      roles:Object.values(team.roles).map(r=>({id:r.id,completed:r.state==='completed',receipt:r.sharedRuleHash??null,
        expected:ruleReceipt(r.id,values,team.instructionScopes)??null}))}
    const next=await compareRule('graph.rules',part,{invalidate:shared.invalidate,recipients:shared.rules.map(r=>r.recipients)})
    shared={...shared,invalidate:next.invalidate,rules:shared.rules.map((r,i)=>({...r,recipients:next.recipients[i]}))}
  }
  const groups=candidateGroups(g)
  const previous=parent.input.graph
  const priorGroups=candidateGroups(previous)
  const check=g.nodes.find(n=>n.kind==='Check')
  const choice=team.candidates.find(c=>c.id===team.selected)
  const stable=check?.config.mode==='integrate'&&parent.state==='waiting_approval'&&input.base==='current'&&
    parent.review?.oursDiffersFromBase===false&&choice?.state==='passed'&&choice.groups.length===team.selectedGroups?.length
  const order=layers.flat().map(id=>{
    const n=g.nodes.find(n=>n.id===id)!
    const r=roles.find(r=>r.id===id)
    const old=team.roles[id]
    return {id,human:n.kind==='Human'&&!!n.config.duringRun,
      role:r&&{paid:isPaid(r.provider),wave:!!reviewWave(g,id),blocked:!!r.reason,hooks:!!r.hooks.length,
        signature:signatures[id],identity:r.identity?hashBody(r.identity):null,
        old:old&&{state:old.state,question:!!old.question,signature:old.signature,identity:old.identity?hashBody(old.identity):null,
          review:old.nodeRole==='review',approved:old.verdict==='approved',
          finalTarget:/\.(candidate|checks|final|finalChecks)$/.test(old.target??'')}}}
  })
  const decision=await compareRule('graph.reuse',{
    order,stable,edges:g.edges,dirty:[...(input.rerun?.from??[]),...(shared?.invalidate??[])],
    check:check?.id,forced:check&&input.rerun?.from.includes(check.id),
    unchanged:check&&previous.nodes.some(n=>n.id===check.id&&n.kind==='Check'&&hashBody(n.config)===hashBody(check.config)),
    compete:check?.config.mode==='compete',groups:groups.length,
    candidates:team.candidates.map(c=>({id:c.id,passed:c.state==='passed',
      group:groups.find(g=>g.id===c.id)?.ids??[],prior:priorGroups.find(g=>g.id===c.id)?.ids??[]})),
  },{reuse:prior.reuse,rerun:prior.rerun,reuseChecks:prior.reuseChecks,reusedCandidateIds:prior.reusedCandidateIds})
  return {...prior,...decision,sharedInstructions:shared}
}

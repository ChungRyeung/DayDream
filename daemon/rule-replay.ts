import { Problem, type Run, type RunInput, type Team } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { semantic } from '../web/graph.js'
import { assertProjectAttempt } from './project-policy.ts'
import { requiresLocalInference } from './provider-policy.ts'
import { closure } from './revision-scope.ts'
import type { Store } from './store.ts'

// Shared requirements live only on the operator's PC. No client can inject a
// recipient list or claim that an old attempt received a particular rule.
export const ruleChannel='pc-team-rules-v1'
export function loadRules(store:Store,run:Run) {
  if (!run.team?.instructionHash || run.collected) return []
  const values=store.read<string[]>(ruleChannel,run.id)
  const scopes=run.team.instructionScopes
  if (!Array.isArray(values)||values.length!==run.team.instructionVersion||
      !values.length||values.some(text=>typeof text!=='string'||!text.trim())||
      (scopes&&scopes.length!==values.length)||
      hashBody([run.id,run.attemptId,values,...(scopes?[scopes]:[])])!==run.team.instructionHash)
    throw new Problem(409,'SHARED_RULE_CHANGED')
  return values
}

// Stable across child run IDs, unlike the authority hash. Only versions
// delivered to this role count. A later change to another branch is immaterial.
export function ruleReceipt(id:string,values:string[],scopes:Team['instructionScopes']) {
  const delivery=values.flatMap((text,i)=>{
    const scope=scopes?.[i]
    return scope&&!scope.includes(id)?[]:[{version:i+1,scope:scope??null,text}]
  })
  return delivery.length?hashBody([id,delivery]):undefined
}
function requireMatch(valid:unknown):asserts valid {
  if(!valid)throw new Problem(409,'SHARED_RULE_REPLAN_REQUIRED')
}
function boundary(input:RunInput){
  // Node-local instructions can change: the normal dependency signature
  // invalidates that node and every consumer. Wiring and grants stay frozen.
  const graph=input.graph&&semantic(input.graph)
  if(graph)for(const n of graph.nodes)if(n.kind==='Agent')delete n.config.instruction
  return hashBody([input.dir,input.base,input.expectedHash,input.goal,input.recipe,
    input.files,input.tests,input.create,input.remove,input.moves,input.scope,
    !!input.localOnly,input.answers,input.targets,graph])
}
export function sharedPlan(store:Store,parent:Run,input:RunInput){
  const t=parent.team
  if(!t?.instructionHash){
    requireMatch(!t?.instructionVersion&&!t?.instructionScopes?.length)
    return
  }
  requireMatch(!parent.collected&&!requiresLocalInference(parent.input)&&
    !requiresLocalInference(input)&&boundary(input)===boundary(parent.input))
  assertProjectAttempt(store,parent)
  const values=loadRules(store,parent)
  const ids=Object.keys(t.roles)
  if(input.recipe==='local-to-review'&&!ids.includes('synthesis'))ids.push('synthesis')
  const rules=values.map((text,i)=>{
    const scope=t.instructionScopes?.[i]??null
    const recipients=scope??ids
    requireMatch(Array.isArray(recipients)&&recipients.length&&
      new Set(recipients).size===recipients.length&&recipients.every(id=>ids.includes(id)))
    return {version:i+1,text,recipients:[...recipients].sort(),digest:hashBody([i+1,text,scope])}
  })
  const outdated=Object.values(t.roles).filter(r=>r.state==='completed'&&
    r.sharedRuleHash!==ruleReceipt(r.id,values,t.instructionScopes)).map(r=>r.id)
  // Legacy attempts with no recipient-bound receipt are recalculated, as
  // are their downstream roles. Unaffected siblings can still be restored.
  const invalidate=[...closure(parent,outdated)].filter(id=>ids.includes(id)).sort()
  return {origin:parent.id,sourceHash:t.instructionHash,version:values.length,rules,invalidate}
}
type Plan=ReturnType<typeof sharedPlan>
type Recipient={id:string;provider:string;model?:string;identity?:string;resourceHash?:string;
  localSteps?:number;localCheck?:boolean;localDetail?:boolean;memories?:unknown}

// Check the resolved bindings after probing. A familiar model name is not
// evidence that an account, host, tool policy or underlying resource is the same.
export function checkRuleRecipients(parent:Run,roles:Recipient[],plan:Plan) {
  if(!plan)return
  const prior=parent.team!.roles
  const proof=(r:Recipient)=>hashBody([r.id,r.provider,r.model,r.identity,r.resourceHash,
    r.localSteps,!!r.localCheck,!!r.localDetail,r.memories??[]])
  const synthesis=parent.input.recipe==='local-to-review'
  const ids=Object.keys(prior).filter(id=>!synthesis||id!=='synthesis')
  requireMatch(roles.length===ids.length&&ids.every(id=>{
    const next=roles.find(r=>r.id===id)
    return next&&proof(prior[id])===proof(next)
  }))
}

// Called in the same transaction that reserves the child and, when requested,
// invalidates the old review. Re-read the protected source before copying it.
export function bindRuleReplay(store:Store,run:Run,parent:Run|undefined,plan:Plan){
  if(!plan)return run
  requireMatch(parent&&parent.id===plan.origin&&run.team)
  const current=store.get(parent.id)
  requireMatch(current.stateVersion===parent.stateVersion&&current.attemptId===parent.attemptId&&
    hashBody(sharedPlan(store,current,run.input)??null)===hashBody(plan))
  const values=loadRules(store,current)
  const scopes=current.team!.instructionScopes??values.map(()=>null)
  const team={...run.team,instructionVersion:values.length,instructionScopes:scopes,
    instructionHash:hashBody([run.id,run.attemptId,values,scopes])}
  store.save(ruleChannel,run.id,values)
  return store.step(run.id,{team,phase:'shared_rules_bound'})
}

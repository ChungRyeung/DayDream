import {Problem, type Run, type Team} from '../shared/contracts.ts'
import {hashBody} from '../shared/local.ts'
import {matchesAgents} from '../web/cost-policy.js'
import {reservationQuote} from './rust-domain.ts'

// Called in the same synchronous section that acquires the model-call slot.
// No external billing API is involved. A price plan is an accounting bound
// on user assumptions, never a claim about a subscription's actual invoice.
export function reserveEstimate(run:Run,team:Pick<Team,'planHash'|'calls'|'costLedger'>,
  role:{id:string;attemptId:string;provider:string;model?:string},kind:'role'|'consult'){
  const graph=run.input.graph,plan=graph?.costPlan??run.input.costPlan
  if(!plan)return
  const key=!graph && role.id==='synthesis' ? 'plan' : role.id
  const rate=plan.rates.find(r=>r.id===key)
  if(!rate||(graph && !matchesAgents(plan,graph.nodes))||rate.provider!==role.provider||rate.model!==role.model)
    throw new Problem(409,'COST_PLAN_CHANGED')
  const {canonical,amount:reservation}=reservationQuote(plan,rate)
  const policy=hashBody([run.id,run.graphHash,team.planHash,canonical])
  if(!team.costLedger&&team.calls)throw new Problem(409,'COST_PLAN_CHANGED')
  const ledger:NonNullable<Team['costLedger']> = team.costLedger ??= {policy,limit:plan.limit,reserved:0,spent:0,entries:[]}
  if(ledger.policy!==policy || ledger.entries.length!==team.calls)
    throw new Problem(409,'COST_PLAN_CHANGED')
  if(ledger.hold)throw new Problem(409,ledger.hold)
  if(ledger.spent+ledger.reserved+reservation>ledger.limit)
    throw new Problem(409,'COST_PLAN_EXHAUSTED')
  const entry:NonNullable<Team['costLedger']>['entries'][number]={
    role:role.id,attempt:role.attemptId,kind,number:team.calls+1,state:'reserved',
    at:new Date().toISOString(),reservation,
  }
  ledger.reserved+=reservation
  ledger.entries.push(entry)
  return (usage:unknown,actualModel?:string,unsent=false)=>{
    if(entry.state!=='reserved')return
    if(unsent){
      ledger.reserved-=reservation
      entry.state='unsent'
      return
    }
    const u=usage as {input_tokens?:unknown;output_tokens?:unknown}|undefined
    const count=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0&&n<=10000000
    const input=u?.input_tokens,output=u?.output_tokens
    if(!count(input)||!count(output)||(actualModel&&actualModel!==rate.model)){
      // An unreported attempt may have used tokens. Preserve its reservation.
      entry.state='unknown'
      ledger.hold=actualModel&&actualModel!==rate.model?'COST_MODEL_MISMATCH':'COST_USAGE_UNKNOWN'
      return
    }
    entry.state='reported'
    entry.input=input
    entry.output=output
    entry.actual=input*rate.inputRate+output*rate.outputRate
    ledger.reserved-=reservation
    ledger.spent+=entry.actual
    if(ledger.spent>=ledger.limit&&!ledger.hold)ledger.hold='COST_PLAN_EXHAUSTED'
  }
}

// Run with a built and pinned native helper for cross-language parity. A source
// checkout must continue to work if the binary is absent or explicitly disabled.
import assert from 'node:assert/strict'
import {test,after} from 'node:test'
import {existsSync} from 'node:fs'
import type {AgentRole,Candidate,Run} from '../shared/contracts.ts'
import {activity,costDecision,reservationQuote,reviewOpinions,lockMessage,selectionMessage,currentSelection,noticeCategories} from '../daemon/rust-domain.ts'
import {ruleStats,closeRules} from '../daemon/rust-rules.ts'
import {reserveEstimate} from '../daemon/budget.ts'
import {callActivity} from '../web/usage-activity.js'
import {forecast,validCostPlan,canonicalCost,type Rate} from '../web/cost-policy.js'
import {mergeOpinions} from '../web/review-merge.js'
import {candidateLock,selectionBlocker,selectionMatches,type GroupPreview} from '../web/candidate-gate.js'
import {notificationChanges} from '../web/mobile/state.js'
import {type Node} from '../web/graph.js'

const available=process.platform==='win32'&&process.env.DAYDREAM_RUST_RULES!=='off'&&
  existsSync(new URL('../dist/DayDream-Rules-windows-x64.exe',import.meta.url))
after(closeRules)
function measured(rule:string,count:number){
  const sample=ruleStats().find(s=>s.name==='domain.'+rule)
  assert.ok(sample)
  if(available){
    assert.equal(sample.different,0,rule)
    assert.equal(sample.fallback,0,rule)
    assert.ok(sample.matched>=count,rule)
  }else assert.ok(sample.fallback>=count)
}

test('M5 U7 call purposes, unique attempts, retries, follow-ups and unsent calls',async()=>{
  const call={runId:'run',role:'code',attempt:'v1',state:'reported',purpose:'code' as const,kind:'role',retried:true}
  const rows=[call,{...call,continuation:true},{...call,state:'unsent'},{...call,kind:'consult'}]
  const first=await activity(rows)
  assert.deepEqual(first,{purposes:{plan:0,code:2,test:0,review:0,synthesis:0,consult:1},
    attempts:1,retries:1,retryCalls:2,followups:1,unclassified:0})
  const purposes=['plan','code','test','review','synthesis','consult',undefined] as const
  for(let seed=0;seed<64;seed++){
    const data=Array.from({length:seed+3},(_,i)=>({...call,
      runId:'r'+i%3,attempt:i%8?'same':'unknown',role:'a'+(seed+i)%5,
      retried:i%3===0,continuation:i%4===0,awaitingSend:i%11===0,
      state:i%13?'pending':'unsent',purpose:purposes[(i+seed)%7]}))
    assert.deepEqual(await activity(data),callActivity(data))
  }
  measured('activity',65)
})

const rate:Rate={id:'a',provider:'codex',model:'m',input:2,output:4,inputRate:3,outputRate:5}
const agent=({id,provider,model}:Rate)=>({id,kind:'Agent',x:0,y:0,label:id,config:{provider,model}} as Node)
test('M5 U3 exact integer pricing and UTF-16 canonical order, with no ledger side effects during planning',async()=>{
  const plan={limit:26,rates:[rate]}
  const decision=await costDecision(plan,[agent(rate)])
  assert.deepEqual(decision,{valid:true,matches:true,forecasts:[26]})
  const role={...rate,attemptId:'a1'}
  const run={input:{costPlan:plan},id:'run'} as Run
  const team={calls:0,planHash:'hash'}
  const settle=reserveEstimate(run,team,role,'role')!
  assert.equal(team.calls,0)
  team.calls++
  settle({input_tokens:2,output_tokens:4})
  assert.throws(()=>reserveEstimate(run,team,role,'role'),/COST_PLAN_EXHAUSTED/)
  for(const id of ['😀','z','\uE000','한글','α']){
    const rates=[{...rate,id,inputRate:0},{...rate,id:'b',inputRate:1_000_000,outputRate:1_000_000,input:2_000_000,output:2_000_000}]
    const p={limit:100_000_000_000_000,rates}
    assert.deepEqual(await costDecision(p,rates.map(agent)),{valid:true,matches:true,forecasts:rates.map(forecast)})
    assert.deepEqual(reservationQuote(p,rates[0]).canonical,canonicalCost(p))
    assert.equal((await costDecision(p,[agent(rate)])).matches,false)
    rates[0].inputRate=200
    assert.equal(reservationQuote(p,rates[0]).amount,forecast(rates[0]))
  }
  const invalid=[null,{...plan,limit:0},{...plan,limit:100_000_000_000_001},{...plan,rates:[]},
    {...plan,rates:[rate,rate]}, {...plan,extra:true},
    ...[{provider:'extra'},{model:'a '},{model:'\uFEFFm'},{model:'😀'.repeat(129)},{id:'😀'.repeat(21)},
      {input:0},{output:2_000_001},{inputRate:1_000_001},{outputRate:-1},{unknown:0}].map(change=>({...plan,rates:[{...rate,...change}]}))]
  for(const p of invalid){
    assert.equal(validCostPlan(p),false)
    assert.deepEqual(await costDecision(p),{matches:false,valid:false,forecasts:[]})
  }
  // A non-integral value reaches the integer guard as a null field.
  assert.equal((await costDecision({...plan,rates:[{...rate,inputRate:1.5}]})).valid,false)
  measured('cost',28)
  measured('canonical',11)
})

test('M5 U5 review ordering, duplicate sources and conflicting decisions preserve exact JSON bytes',async()=>{
  const reviewer=(id:string,target:string,verdict:string,request:string,path='src/가.ts',line=3)=>({
    id,target,attemptId:id,summary:'공통',verdict,findings:[{owner:'code',severity:'error',request,path,line,evidence:'가\t나'}]
  } as unknown as AgentRole)
  const pair=[reviewer('r1','patch','approved',' 가  나 '),reviewer('r2','patch','changes','가\t나')]
  const grouped=await reviewOpinions(pair)
  assert.equal(grouped.items.length,1)
  assert.equal(grouped.duplicates,1)
  assert.deepEqual(grouped.disputedVerdicts,[{target:'patch',verdicts:['approved','changes']}])
  for(let i=0;i<32;i++){
    const rows=pair.concat(Array.from({length:i},(_,n)=>reviewer('r'+n,n%3?'patch':'final',
      n%2?'pass':'check',n%5?'가 나':'추가 요청',n%4?'src/가.ts':'',n%3?3:0)))
    if(i%2)rows.reverse()
    assert.equal(JSON.stringify(await reviewOpinions(rows)),JSON.stringify(mergeOpinions(rows)))
  }
  measured('reviews',33)
})

test('M5 candidate and group recommendations cannot bypass stale version, minimum or winner checks',async()=>{
  const c={id:'author',patchHash:'hash',state:'passed'} as Candidate
  for(const extra of [{},{winner:'other'},{minSuccess:2},{selected:c.id}]){
    const r={team:{candidates:[c],minSuccess:1,...extra}} as Run
    const allowed=['approve']
    assert.equal(await lockMessage(r,c,allowed),candidateLock({...r,allowedActions:allowed},c))
  }
  for(const extra of [{},{missingPaths:['src/a','test/b']},{blocker:'CODE_GROUP_REQUIRED'},
    {duplicateGroupIds:['a']},{unknownGroupIds:['b']},{selectionAllowed:false}]){
    const p:GroupPreview={missingPaths:[],groupIds:['a','b'],candidate:c.id,candidatePatchHash:'hash',stateVersion:4,
      selectionAllowed:true,full:false,blocker:undefined,includedPaths:[],excludedPaths:[],requiredPaths:[],
      missingGroupIds:[],unknownGroupIds:[],duplicateGroupIds:[],groups:[],...extra}
    assert.equal(await selectionMessage(p),selectionBlocker(p))
    for(const ids of [['b','a'],['a','a'],['a']]){
      for(const version of [3,4]){
        assert.equal(await currentSelection(p,version,c,ids),selectionMatches(p,version,c,ids))
      }
    }
  }
  measured('candidate',4);measured('blocker',6);measured('matches',36)
})

test('M5 mobile PC-only notifications compare the authorized projection without a push',async()=>{
  const previous={runs:[{id:'r',state:'applied',needsResponse:false,generation:1}],bots:[{id:'b',questions:['old'],pending:1}]}
  for(const state of ['applied','failed','unknown','proposal_ready','recovery_required','review_blocked','cancelled']){
    for(const postTest of ['running','failed','passed',undefined]){
      const next={runs:[{...previous.runs[0],state,postTest,pcQuestions:['new']}],bots:[{id:'b',questions:['next'],pending:1}]}
      assert.deepEqual(await noticeCategories(previous,next),notificationChanges(previous,next))
    }
  }
  measured('notices',28)
})

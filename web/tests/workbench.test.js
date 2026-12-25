import test from 'node:test'
import assert from 'node:assert/strict'
import {lineage, progressFor} from '../run-history.js'
import {taskGroups} from '../subtasks.js'
import {guideSteps} from '../work-guide.js'
import {reviewerDetails} from '../review-series.js'

function run(id, parentId, dir='C:\\sample') {
  return {id,parentId,input:{dir},team:{roles:{edit:{id:'edit',attemptId:id+'-edit',state:'queued'}}}}
}
test('lineage follows related attempts without including removed projects or duplicated reuse',()=>{
  const a=run('a'),b=run('b','a'),c=run('c','b','c:\\SAMPLE'),d=run('d','b','C:\\other')
  b.team.roles.edit.sourceAttempt='a-edit'
  const history=lineage(c,[c,d,b,a,run('x'),{...run('e','a'),collected:true},{...run('f','a'),sessionState:'deleted'}])
  assert.deepEqual(history.rows.map(({run,depth})=>[run.id,depth]),[['a',0],['b',1],['c',2]])
  assert.equal(history.attempts.get('a-edit').run,a)
  assert.equal(history.attempts.has('b-edit'),false)
})
test('CLI milestones are scoped to an attempt, call and current process',()=>{
  const role=run('r').team.roles.edit
  const event=(step,call='call')=>({role:'edit',attempt:role.attemptId,call,step})
  const turn={...event(),interactive:true}
  const info={log:[event('adopted','previous'),{...event('submitted'),attempt:'older'},
    event('connected'),event('submitted'),event('gap'),event('closed'),event('connected'),event('prepared')],
    connections:[{...turn,call:'previous',until:9},{...turn,state:'running'}]}
  const live={console:{turns:[turn]}}
  const current=progressFor(role,info,live)
  assert.equal(current.events.length,7)
  assert.equal(current.gap,true)
  assert.equal(current.parked,false)
  assert.equal(current.connection,'실행 중')
  assert.match(current.submit,/제출 미확인/)
  assert.match(current.result,/확인되지/)
  info.log.push(event('submitted'),event('parked'))
  info.connections[1].until=1000
  assert.equal(progressFor(role,info,live).parked,true)
  assert.match(progressFor(role,info,live).submit,/접수 별도 확인/)
  info.log.push(event('reattached'),event('adopted'),event('closed'))
  info.connections=[]
  assert.equal(progressFor(role,info).result,'사용자가 채택함')
  assert.equal(progressFor(role,info).connection,'종료')
})
test('a partial report cannot complete a group and missing reports stay visible',()=>{
  const members=[{role:'audit',attempt:'a',required:true},{role:'test',attempt:'t',required:true}]
  const events=[{seq:1,kind:'batch',members},{seq:2,kind:'consult',role:'audit',group:1},
    {seq:3,kind:'advice',role:'audit',attempt:'a',group:1}]
  const [g]=taskGroups(events,true)
  assert.equal(g.state,'pending')
  assert.deepEqual(g.statuses.map(x=>x.status),['응답 완료','대기'])
  assert.equal(taskGroups(events,false)[0].state,'interrupted')
  events.push({seq:4,kind:'error',group:1,role:'test',attempt:'t'},{seq:5,kind:'batch',group:1,result:'timeout'})
  const [ended]=taskGroups(events)
  assert.equal(ended.state,'timeout')
  assert.equal(ended.statuses[1].status,'실패')
})
test('reviewer navigation matches role, attempt and reviewed version',()=>{
  const r=run('r'), v={attempt:'r-edit',role:'edit',target:'final',scope:'all',verdict:'changes_requested',findings:1}
  r.team.reviews=[{roleId:v.role,attemptId:v.attempt,targetHash:v.target,scope:v.scope,verdict:v.verdict,
    summary:'<review>',findings:[{path:'file.ts',line:6,request:'<fix>',evidence:'missing field'}]}]
  const html=reviewerDetails(r,v,r)
  assert.match(html,/data-review-role="edit"/)
  assert.match(html,/missing field/)
  assert.doesNotMatch(html,/<review>|<fix>/)
  assert.doesNotMatch(reviewerDetails(r,{...v,target:'other'},r),/missing field/)
  r.team.roles.edit.attemptId='different'
  assert.doesNotMatch(reviewerDetails(r,v,r),/data-review-role/)
})

test('guide adapts to the selected workspace, actual participation and recovery',()=>{
  const canvas={graph:{nodes:[{kind:'Workspace',id:'work',config:{files:['one.ts']}},
    {kind:'Agent',id:'edit',config:{provider:'ollama',model:'q'}}]},profiles:[{provider:'ollama',available:true,models:['q']}]}
  const starters=guideSteps(null,canvas,{},null,'C:\\sample')
  assert.equal(starters.find(x=>x[2]==='probe')[3],true)
  assert.equal(starters.find(x=>x[2]==='workspace')[4],'work')
  canvas.graph.localOnly=true
  assert.equal(guideSteps(null,canvas,{},null,'dir').find(x=>x[2]==='probe')[3],false)
  canvas.graph.localOnly=false
  canvas.graph.nodes[1].config.model='stale'
  assert.equal(guideSteps(null,canvas,{},null,'dir').find(x=>x[2]==='probe')[3],false)
  const r=run('r'), turn={interactive:true,role:'edit',attached:true,placed:true}
  const steps=()=>guideSteps(r,canvas,{}, {console:{turns:[turn]}},r.input.dir)
  assert.equal(steps().some(x=>x[2]==='adopt'),false)
  turn.submitted=true
  assert.equal(steps().find(x=>x[2]==='adopt')[4],'edit')
  r.state='unknown'
  assert.equal(steps()[0][2],'history')
  r.state='applied';r.receiptId='receipt'
  assert.match(steps()[0][0],/Undo/)
})

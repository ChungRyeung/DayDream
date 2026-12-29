// Cross-implementation tests. The source edition has no native binary and
// still exercises the compatibility path. Run a native build to test parity.
import assert from 'node:assert/strict'
import {test,after} from 'node:test'
import {existsSync} from 'node:fs'
import {graphProjection,graphPlan,graphReplay,changedNodes,graphReport,liveAudience} from '../daemon/rust-graph.ts'
import {closeRules,ruleStats,rustRule} from '../daemon/rust-rules.ts'
import {ruleReceipt} from '../daemon/rule-replay.ts'
import {affected,analyze,semantic,template,workspaceCode,workspaceTests,type Graph} from '../web/graph.js'
import {hashBody} from '../shared/local.ts'
import type {RunInput} from '../shared/contracts.ts'
const available=process.platform==='win32'&&process.env.DAYDREAM_RUST_RULES!=='off'&&
  existsSync(new URL('../dist/DayDream-Rules-windows-x64.exe',import.meta.url))
after(closeRules)
const defaults={dir:'C:\\example',files:['a.ts','b.ts'],tests:['a.test.ts'],goal:'Do not send my instructions'}
const make=(name='three-providers')=>template(name,defaults)
const variants=['three-providers','fix-and-test','plan-and-code','codex-ollama','gemma-team','local-to-review',
  'best-of-n','branch','retry','repair-team','group-race','merge-plans','merge-reviews','four-providers','five-providers','empty']
const workspace=(g:Graph)=>g.nodes.find(n=>n.kind==='Workspace')!.config

test('CLI shared instructions count synthesis once while excluding unbound roles and respecting live permission', {skip:!available},async()=>{
  const roles={
    writer:{id:'writer',provider:'codex',model:'m',identity:{}},idle:{id:'idle'},
    synthesis:{id:'synthesis',identity:{}},review:{id:'review',provider:'ollama',identity:{}}
  }
  const run={input:{recipe:'local-to-review'},team:{roles,calls:1,maxCalls:4}} as unknown as Parameters<typeof liveAudience>[0]
  const live={sharedAllowed:true,sharedCalls:3,sharedRecipients:['writer · codex · m','review · ollama']}
  assert.deepEqual(await liveAudience(run,live),live)
  const deny={sharedAllowed:false,sharedCalls:3,sharedRecipients:[]}
  assert.deepEqual(await liveAudience(run,deny),deny)
  assert.ok(ruleStats().some(s=>s.name==='graph.audience'&&s.matched>=2&&!s.different&&!s.fallback))
  assert.deepEqual(await rustRule('graph.audience',{
    roles:Object.values(roles).map(r=>({id:r.id,bound:'identity' in r})),
    used:2,limit:4,revisable:true,synthesize:true
  }),{ids:[],calls:3,allowed:false})
})

test('M5 U4 keeps original path spelling and array order while folding equivalent NFC file keys',async()=>{
  const g=make()
  workspace(g).files=['Src/가.ts','src\\가.ts']
  const {input,expected}=graphProjection(g)
  assert.ok(expected.issues.some(i=>i.startsWith('DUPLICATE_OR_EXCESS_PATH:')))
  assert.doesNotMatch(JSON.stringify(input),/가\.ts|example|Do not send|a\.test/)
  if(available)assert.deepEqual(await rustRule('graph.plan',input),expected)
  const plan=await graphPlan(g)
  assert.deepEqual(plan.code,['Src/가.ts','src/가.ts'])
  const copy=structuredClone(g)
  copy.edges.reverse();copy.nodes.reverse()
  for(const node of copy.nodes)node.x+=50
  assert.equal((await graphPlan(copy)).graphHash,hashBody(semantic(g)))
  assert.deepEqual(await changedNodes(g,copy),[])
  workspace(copy).files!.reverse()
  assert.notEqual((await graphPlan(copy)).graphHash,plan.graphHash)
  assert.deepEqual(await changedNodes(g,copy),affected(g,copy))
  assert.deepEqual(await graphReport({nodes:[]}),analyze({nodes:[]}))
})

test('M5 typed graph, candidate count, retry loop, partial order, test runners and fragments',{skip:!available},async()=>{
  const all=variants.map(make)
  for(const key of ['three-providers','branch','retry','group-race','merge-reviews']){
    const src=make(key)
    for(const edge of src.edges){
      const target=structuredClone(src)
      target.edges.push(edge)
      all.push(target)
    }
    for(let i=0;i<src.edges.length;i++){
      const target=structuredClone(src)
      target.edges.splice(i,1)
      all.push(target)
    }
  }
  for(const tests of [['suite.test.js','x.spec.ts'],['vitest/x.test.ts','folder/test_x.py'],
    ['Module.spec.MTS','x.vitest.test.Js'],['z.py'],['test_case.py','util_test.py'],['test_.py'],['.spec.js']]){
    const g=make()
    Object.assign(workspace(g),{tests,create:['path/new.ts','new.test.js'],moves:['a.ts -> sub/z.ts']})
    all.push(g)
  }
  const bad=make()
  bad.edges.push({from:'workspace.workspace',to:'code.plan'},{from:'xx.null',to:'absent.missing'})
  all.push(bad)
  const cyc=make()
  const planner=cyc.nodes.find(n=>n.config.role==='plan')!
  cyc.edges.push({from:planner.id+'.plan',to:planner.id+'.plan'})
  all.push(cyc)
  const pins=make()
  const pin={name:'Fixture',version:1,digest:'0'.repeat(64),id:'00000000-0000-0000-0000-000000000000',members:{step:'input'}}
  pins.fragments=[pin,pin]
  all.push(pins)
  for(const [i,g] of all.entries()){
    const {input,expected}=graphProjection(g)
    const result=await rustRule('graph.plan',input)
    assert.deepEqual(result,expected,'case #'+i+' '+g.name+'  '+JSON.stringify([result,expected]))
    const w=g.nodes.find(n=>n.kind==='Workspace')?.config
    const plan=await graphPlan(g)
    assert.deepEqual(plan.code,workspaceCode(w))
    assert.deepEqual(plan.tests,workspaceTests(w))
    assert.deepEqual(plan.report,analyze(g))
  }
  assert.equal(ruleStats().find(s=>s.name==='graph.plan')!.different,0)
  console.log('graph.plan parity cases',all.length)
})

test('M5 replay invalidates new recipients and their descendants, leaves unrelated roles, denies paid reuse',{skip:!available},async()=>{
  const graph=make()
  graph.edges=[{from:'source.plan',to:'writer.plan'},{from:'writer.patch',to:'gate.patches'}]
  const ids=['source','writer','sibling','paid']
  graph.nodes=ids.map(id=>({id,kind:'Agent',x:1,y:1,label:id,config:{role:'code'}}))
  const roles=ids.map(id=>({id,hooks:[],provider:id==='paid'?'openai-api' as const:'codex' as const,identity:id}))
  const instructions=['private instruction']
  const scopes=[['source','writer']]
  const snapshots=roles.map(r=>({...r,state:'completed',signature:r.id,sharedRuleHash:r.id==='source'?undefined:ruleReceipt(r.id,instructions,scopes)}))
  const team={roles:Object.fromEntries(snapshots.map(row=>[row.id,row])),instructionScopes:scopes,candidates:[]}
  const prior={parent:{input:{graph},team},sharedInstructions:{rules:[{text:instructions[0],recipients:scopes[0]}],invalidate:['source','writer']},
    reuse:['sibling'],rerun:['source','writer','paid'],reusedCandidateIds:[],reuseChecks:false,
    signatures:Object.fromEntries(ids.map(id=>[id,id]))} as unknown as Parameters<typeof graphReplay>[3]
  const out=await graphReplay({graph} as RunInput,roles,[ids],prior)
  assert.deepEqual(out,prior)
  for(const name of ['graph.rules','graph.reuse','graph.change']){
    if(name==='graph.change')await changedNodes(make(),make('branch'))
    const stats=ruleStats().find(s=>s.name===name)!
    assert.ok(stats.matched&&stats.different===0&&!stats.fallback,JSON.stringify(stats))
  }
})

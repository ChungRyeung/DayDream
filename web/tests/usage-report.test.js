import test from 'node:test'
import assert from 'node:assert/strict'
import {heatBuckets,rollup,selectRows,usageBadge} from '../usage-report.js'

const now=new Date(2026,9,20,14,37,0).getTime()
const first={number:1,at:now-3600000,input:40,output:12,cached:20,role:'a',provider:'codex',model:'m',estimate:800,reportedUSD:1}
const latest={number:2,at:now,input:10,output:0,cached:0,role:'b',provider:'ollama',model:'local'}
const report={asOf:now,runs:[
  {id:'first',rows:[first]},
  {id:'child',parent:'first',rows:[latest]},
  {id:'grandchild',parent:'child',rows:[]},
  {id:'sibling',parent:'first',rows:[{...first,number:3,at:now-3600001}]},
  {id:'unrelated',rows:[first]}
]}

test('role and project filtering preserve lineage and aligned window boundaries',()=>{
  assert.equal(selectRows(report,'child').length,1)
  const family=selectRows(report,'grandchild',{scope:'family'})
  assert.equal(family.length,3)
  assert.equal(selectRows(report,'child',{scope:'family',hours:1}).length,2)
  assert.equal(selectRows(report,'child',{scope:'project'}).length,4)
  assert.equal(selectRows(report,'child',{scope:'project',role:'b'}).length,1)
  assert.equal(selectRows(report,'child',{scope:'family',model:'Codex · m'}).length,2)
  assert.equal(selectRows(report,'absent',{scope:'project'}).length,0)
})
test('usage counts calls once, keeps incomplete cache counters and price sources apart',()=>{
  const rows=selectRows(report,'child',{scope:'family',hours:1})
  const t=rollup([...rows,...rows,{number:10,state:'pending',held:200},{number:11,state:'unsent'}])
  assert.equal(t.calls,3)
  assert.equal(t.known,2)
  assert.equal(t.input,50)
  assert.equal(t.output,12)
  assert.equal(t.cached,20)
  assert.equal(t.cachedKnown,2)
  assert.equal(t.reported,1)
  assert.equal(t.estimated,800)
  assert.equal(t.reserved,200)
})
test('35 local calendar days keep zero, missing and measured time cells distinct',()=>{
  const bins=heatBuckets([{...latest,input:0},first,{...first,at:0}],now)
  assert.equal(bins.size,35)
  const last=Array.from(bins.values()).at(-1)
  assert.equal(last[14],0)
  assert.equal(last[13],52)
  assert.equal(last[12],null)
})
test('Claude report, heat map and CLI role badge include external cache fields once without changing budget data',()=>{
  const claude={...first,provider:'claude',cacheBasis:'separate-field',cached:50,written:10}
  const t=rollup([claude,claude,latest])
  assert.equal(t.input,110)
  assert.equal(t.output,12)
  assert.equal(t.estimated,800)
  assert.equal(t.reported,1)
  assert.equal(Array.from(heatBuckets([claude],now).values()).at(-1)[13],112)
  const usage={input_tokens:40,output_tokens:12,cached_input_tokens:50,cache_write_tokens:10}
  const run={id:'a',team:{roles:{a:{provider:'claude',usage}},usage:{input:40,output:12,cached:50}}}
  assert.match(usageBadge(run,'a'),/112 토큰/)
  assert.match(usageBadge(run,'a',{runId:'a',budget:{meters:{a:{context:200}}}}),/입력 50%/)
  const live={runId:'a',budget:{meters:{a:{...claude,context:200}}}}
  assert.match(usageBadge({id:'a',team:{roles:{a:{provider:'claude'}}}},'a',live),/입력 50%/)
  const raw={input_tokens:4,output_tokens:8}
  assert.match(usageBadge({id:'a',team:{roles:{a:{provider:'claude',usage:raw}}}},'a',live),/12 토큰/)
  assert.match(usageBadge(run,''),/52 토큰/)
  assert.match(usageBadge({id:'b',input:{provider:'anthropic-api'},usage}),/112 토큰/)
  assert.match(usageBadge({id:'b',input:{provider:'codex'},usage}),/52 토큰/)
})
test('unreported role is never substituted by team total or another run’s live meter',()=>{
  const r={id:'one',team:{roles:{a:{}},usage:{input:70,output:10}}}
  const live={runId:'other',budget:{meters:{a:{input:50,context:100}}}}
  assert.match(usageBadge(r,'a',live),/미보고/)
  assert.match(usageBadge(r,'a',{...live,runId:'one'}),/50%/)
  assert.match(usageBadge(r,'',live),/80 토큰/)
  r.team.roles.a.sourceAttempt='previous'
  assert.match(usageBadge(r,'a',live),/재사용/)
})

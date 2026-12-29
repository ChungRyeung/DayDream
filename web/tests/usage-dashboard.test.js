import test from 'node:test'
import assert from 'node:assert/strict'
import {flatten,groupBy,modelId,rowValue,stats,daysEnding,dayKey,buckets,range,within,latestLimit,byMetric,scoped,HOUR} from '../usage-math.js'
import {accountCards,summary,section,resourceView} from '../usage-views.js'
import {observeResources} from '../usage-dashboard.js'
const asOf=+new Date(2026,5,18,10,30)
test('PC resources distinguish zero from unknown, group runs and escape queue values',()=>{
  const task={kind:'agent',run:'run-1',role:'<tag>',local:true,provider:'ollama',model:'<b>model',condition:'<script>'}
  const html=resourceView({
    settings:{mode:'save',limits:{runs:1,agents:2,local:2,sessions:3,checks:1,provider:2,memory:512,cpu:90}},
    metrics:{cpu:0,appCpu:null,availableMiB:256},active:[task,task],waiting:[task]
  })
  assert.match(html,/실행<\/small><strong>1 \/ 1/)
  assert.match(html,/역할<\/small><strong>2 \/ 2/)
  assert.match(html,/0%<\/strong>/)
  assert.match(html,/—<\/strong>/)
  assert.match(html,/class="ask">256 MiB/)
  assert.match(html,/&lt;script&gt;/)
  assert.match(html,/Alt\+7/)
  assert.doesNotMatch(html,/undefined|NaN|<script>|<tag>|<b>model|<button/)
})
test('PC sampling starts only when visible and disposes in-flight reads on hide and close',async()=>{
  const doc=new EventTarget(),requests=[],seen=[]
  doc.hidden=true
  const ctx={available:()=>true,resourceSnapshot:signal=>new Promise(resolve=>requests.push({resolve,signal}))}
  const watch=observeResources(doc,ctx,data=>seen.push(data),()=>seen.push('error'))
  const visibility=hidden=>{doc.hidden=hidden;doc.dispatchEvent(new Event('visibilitychange'))}
  try{
    assert.equal(requests.length,0)
    visibility(false)
    await watch.refresh()
    assert.equal(requests.length,1)
    visibility(true)
    assert.ok(requests[0].signal.aborted)
    visibility(false)
    requests[1].resolve('current');requests[0].resolve('stale')
    await Promise.resolve()
    assert.deepEqual(seen,['current'])
    void watch.refresh()
    watch.close()
    assert.ok(requests[2].signal.aborted)
    requests[2].resolve('closed')
    visibility(false)
    await Promise.resolve()
    assert.equal(requests.length,3)
    assert.deepEqual(seen,['current'])
  }finally{watch.close()}
})
const a={provider:'codex',kind:'role',model:'editor',role:'fix',at:asOf-1000,runId:'a',number:1,input:100,output:20,cached:80,cacheBasis:'input-detail',reportedUSD:0.11,estimate:1e9}
const b={...a,runId:'b',provider:'claude',input:300,cached:150,cacheBasis:'separate-field',reportedUSD:undefined,estimate:340000000}
const c={role:'plan',provider:'ollama',model:'<u title="x">',state:'pending',number:2,at:asOf-900,runId:'b'}
const state={asOf,metric:'tokens',expense:'tokens',page:0,date:dayKey(asOf),hour:null,expand:true,sort:'tokens',up:false,fold:new Set()}

test('dashboard counts a call once, skips unsent slots and separates reports from estimates',()=>{
  const rows=flatten({asOf,runs:[{id:'a',rows:[a,a,{...a,number:2,state:'unsent'}]},{id:'b',rows:[b,c]}]})
  const t=stats(rows)
  assert.equal(t.calls,3)
  assert.equal(t.tokens,590)
  assert.equal(t.hit,0.8)
  assert.equal(t.attributed,1)
  assert.equal(t.cached,230)
  assert.equal(t.covered,2)
  assert.equal(t.reported,0.11)
  assert.equal(t.estimate,0.34)
  assert.ok(Math.abs(t.cost-0.45)<1e-9)
  assert.equal(stats([c]).cost,undefined)
  assert.equal(stats([c]).tokens,undefined)
  assert.equal(stats([{...a,reportedUSD:0}]).cost,0)
  assert.equal(stats([{...a,cached:0}]).hit,0)
})
test('Claude cache reads and writes contribute once to calls, mixed input totals, charts and weighted cache hits',()=>{
  for(const provider of ['claude','anthropic-api']){
    const row={...b,provider,input:10,output:30,cached:80,written:10}
    assert.equal(rowValue(row,'input'),100)
    assert.equal(rowValue(row,'tokens'),130)
    assert.equal(rowValue(row,'cost'),0.34)
    assert.equal(rowValue(a,'tokens'),120)
    const t=stats([a,row,row])
    assert.equal(t.input,200)
    assert.equal(t.output,50)
    assert.equal(t.tokens,250)
    assert.equal(t.cached,160)
    assert.equal(t.written,10)
    assert.equal(t.hit,160/200)
    assert.equal(t.attributed,2)
    assert.equal(t.estimate,0.34)
    assert.equal(buckets([a,row],r=>dayKey(r.at),'tokens').get(dayKey(asOf)).value,250)
    assert.match(summary([a,row]),/입력 200 · 출력 50/)
    assert.equal(row.input,10)
  }
})
test('partial or unattributed cache readings never create a hit rate or an unverified addition',()=>{
  const full={...b,input:0,cached:22,written:0,output:3}
  assert.equal(stats([full]).hit,1)
  assert.equal(stats([b]).hit,undefined)
  assert.equal(stats([b]).tokens,470)
  assert.equal(stats([b]).written,undefined)
  const writes={...b,cacheBasis:undefined,cached:undefined,written:5}
  assert.equal(stats([writes]).tokens,325)
  assert.equal(stats([writes]).cached,undefined)
  assert.equal(stats([writes]).hit,undefined)
  for(const row of [{...b,cacheBasis:'unconfirmed'},{...b,cacheBasis:undefined,old:true},
    {...writes,old:true},{...b,provider:'codex'},{...b,provider:'unknown'}]){
    assert.equal(stats([row]).tokens,320)
    assert.equal(stats([row]).hit,undefined)
  }
  assert.equal(stats([{...full,input:undefined}]).tokens,undefined)
  assert.equal(stats([{...full,output:undefined}]).tokens,undefined)
})
test('all, current folder, run and same model name across providers have distinct scopes',()=>{
  const ctx={current:()=>({id:'a'}),dir:()=> 'C:\\One',runs:()=>[{id:'a',input:{dir:'c:\\one'}},{id:'b',input:{dir:'C:\\two'}}]}
  const rows=[a,b,c]
  assert.equal(scoped(rows,{scope:'all'},ctx).length,3)
  assert.deepEqual(scoped(rows,{scope:'project'},ctx),[a])
  assert.deepEqual(scoped(rows,{scope:'run'},ctx),[a])
  assert.deepEqual(scoped(rows,{scope:'all',model:modelId(b)},ctx),[b])
  assert.equal(groupBy(rows,modelId).size,3)
})
test('local calendar periods include the selected end date, 35 days include today and a zero report stays distinct',()=>{
  const dates=daysEnding(asOf,35)
  assert.equal(dates.length,35)
  assert.equal(dates[34],dayKey(asOf))
  const span=range(asOf,'custom',dates[0],dates[33])
  const selected=within([{at:span.start-1},{at:span.start},{at:span.end-1},{at:span.end}],span)
  assert.equal(selected.length,2)
  assert.equal(range(asOf,'custom',dates[3],dates[2]),null)
  assert.equal(range(asOf,'custom','',''),null)
  assert.equal(range(asOf,3).start,asOf-3*HOUR)
  const map=buckets([{...a,cached:0},b,c],r=>r.provider,'cached')
  assert.equal(map.get('codex').value,0)
  assert.equal(map.get('ollama').value,undefined)
})
test('quota resets, missing data and sorting never fabricate zeroes or values',()=>{
  const limits=[{window:300,percent:65,reset:asOf-1}]
  assert.equal(latestLimit([{...a,limits}],300,asOf).stale,true)
  assert.equal(latestLimit([{...a,limits}],10080,asOf),undefined)
  const group=[c,b,a].map(r=>({id:r.provider,stats:stats([r])}))
  assert.deepEqual(byMetric(group,'tokens',true).map(g=>g.id),['codex','claude','ollama'])
  assert.deepEqual(byMetric(group,'tokens',false).map(g=>g.id),['claude','codex','ollama'])
})
test('plan samples never add model calls, missing windows stay distinct from 0%',()=>{
  const connections={codex:{at:asOf+100,status:'connected',provider:'codex',lifetime:1000,
    limits:[{window:10080,percent:0,reset:asOf+100000}]}}
  const s={...state,tab:'pace',connections}
  const cards=accountCards([],s)
  assert.match(cards,/계정 누적 1,000 토큰/)
  assert.match(cards,/5시간<strong>—/)
  assert.match(cards,/주간<strong>0%/)
  assert.match(section([],s,range(asOf,168)),/data-ud-curve="codex"/)
  assert.equal(stats([]).calls,0)
})
test('five dashboard views render sparse input safely, 35 by 24 hour cells and actual call links',()=>{
  const rows=[a,b,c],span=range(asOf,168)
  assert.doesNotMatch(summary(rows),/undefined|NaN/)
  for(const tab of ['pace','matrix','timeline','telemetry','heat']){
    const html=section(rows,{...state,tab},span)
    assert.doesNotMatch(html,/undefined|NaN|Infinity|<u title=/)
    if(tab==='heat')assert.equal(html.match(/data-ud-cell=/g).length,840)
    if(tab==='pace'){
      assert.match(html,/15분별 호출 수/)
      assert.match(html,/4시간별 호출 수/)
      assert.doesNotMatch(html,/data-ud-curve=/)
    }
    if(tab==='timeline'||tab==='matrix')assert.match(html,/data-ud-jump="a#1"/)
    if(tab==='telemetry')assert.match(html,/&lt;u/)
  }
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import type {Run} from '../shared/contracts.ts'
import {join} from 'node:path'
import {mkdir,mkdtempDisposable} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {Engine} from '../daemon/engine.ts'
import {createServer} from '../daemon/server.ts'
import {Store} from '../daemon/store.ts'
import {port} from '../shared/contracts.ts'
import {dashboardUsage,openUsage,projectUsage,roleMeters} from '../daemon/usage-report.ts'

function setup() {
  const slot={id:'write',attemptId:'first',provider:'codex',model:'writer'}
  const a={id:'one',input:{dir:'project',goal:'do-not-record'},state:'running',team:{
    roles:{write:slot},calls:3,costLedger:{entries:[
      {number:1,role:'write',attempt:'first',state:'reported',actual:200},
      {number:2,role:'write',attempt:'first',state:'unknown',reservation:500},
      {number:3,role:'write',attempt:'first',state:'unsent',reservation:100},
    ]}}} as unknown as Run
  const b={id:'two',input:{dir:'project'},parentId:'one',team:{calls:0,
    roles:{write:{...slot,usage:{input_tokens:12,output_tokens:1},sourceAttempt:'first'}}}} as unknown as Run
  const other={id:'foreign',input:{dir:'other-project'}}
  const records=new Map()
  const store={
    list:()=>[a,b,other],
    find:(key:string,id:string)=>structuredClone(records.get(key+id)),
    save:(key:string,id:string,value:unknown)=>records.set(key+id,structuredClone(value)),
  } as unknown as Store
  return {slot,a,b,store,records}
}

test('sidecar counts each slot once, filters project, scopes cost estimates and omits reused results',()=>{
  const {store,a,slot,records}=setup()
  const call=openUsage(store,a,1,slot,'role')
  const reset=Date.now()+30000
  call.sample({context:8000,limits:[{reset,percent:70,window:300}]})
  assert.equal(roleMeters(store,a).write.context,8000)
  call.finish({input_tokens:100,output_tokens:70,cached_input_tokens:0,content:'do-not-record'})
  call.finish({input_tokens:1,output_tokens:2})
  openUsage(store,a,1,slot,'role').finish({input_tokens:3,output_tokens:4})
  openUsage(store,a,2,slot,'consult').finish(undefined,undefined,'CODEX_RATE_LIMIT')
  openUsage(store,a,3,slot,'role').finish(undefined,undefined,undefined,true)
  const report=projectUsage(store,a)
  assert.deepEqual(report.runs.map(r=>r.id),['one','two'])
  assert.equal(report.runs[1].parent,'one')
  assert.equal(report.runs[1].rows.length,0)
  assert.equal(report.runs[0].rows.length,2)
  const [r,c]=report.runs[0].rows
  assert.equal(r.estimate,200)
  assert.equal(r.cached,0)
  assert.equal(r.cacheBasis,'unconfirmed')
  assert.equal(r.input,100)
  assert.equal(r.limits?.[0].reset,reset)
  assert.equal(c.held,500)
  assert.equal(c.limited,true)
  assert.equal(c.input,undefined)
  assert.ok(!JSON.stringify([...records.values()]).includes('do-not-record'))
  assert.ok(!JSON.stringify(report).includes('do-not-record'))
})

test('failed counters survive validation errors without replacing a successful reply',()=>{
  const {store,a,slot}=setup()
  for(const n of [1,2]){
    const m=openUsage(store,a,n,slot,'role')
    m.sample({failedUsage:{input_tokens:12,output_tokens:3}})
    m.finish(n===1?undefined:{input_tokens:18,output_tokens:2})
  }
  assert.deepEqual(projectUsage(store,a).runs[0].rows.map(r=>r.input),[12,18])
})

test('cache attribution requires an explicit connector detail and consistent counters',()=>{
  const {store,a,slot}=setup()
  for(const number of [1,2,4]){
    const m=openUsage(store,a,number,slot,'role')
    m.sample({cacheBasis:number===4?'separate-field':'input-detail'})
    m.finish({input_tokens:10,output_tokens:1,cached_input_tokens:number===1?7:11})
  }
  const rows=projectUsage(store,a).runs[0].rows
  assert.deepEqual(rows.map(r=>r.cacheBasis),['input-detail','unconfirmed','separate-field'])
})

test('restart never treats unsettled entries as completed and invalid numeric hints are dropped',()=>{
  const {store,a,slot}=setup()
  const call=openUsage(store,a,1,slot,'role')
  call.sample({context:1024,limits:[{reset:42,percent:Infinity}],reportedUSD:-12})
  a.state='unknown'
  const r=projectUsage(store,a).runs[0].rows[0]
  assert.equal(r.state,'unknown')
  assert.equal(r.reportedUSD,undefined)
  assert.equal(r.limits,undefined)
  assert.equal(projectUsage(store,a).runs[0].missing,2)
})

test('legacy role and attempt with same identifier are never added twice',()=>{
  const {a,slot,store}=setup()
  const done={...slot,usage:{input_tokens:23,output_tokens:7}}
  Object.assign(a.team!,{costLedger:undefined,roles:{write:done},attempts:[done],calls:1})
  const report=projectUsage(store,a)
  assert.equal(report.runs[0].rows.length,1)
  assert.equal(report.runs[0].rows[0].old,true)
  assert.equal(report.runs[0].rows[0].input,23)
})

test('dashboard samples retain the first and most recent changes, omit repeats and close once',()=>{
  const {store,a,slot,records}=setup()
  const call=openUsage(store,a,1,slot,'role')
  const sample=(percent:number)=>call.sample({limits:[{window:300,percent}]})
  for(let n=1;n<=48;n++){sample(n);sample(n)}
  const pending=dashboardUsage(store).runs[0].rows[0]
  assert.equal(pending.endedAt,undefined)
  call.finish({input_tokens:25,output_tokens:10})
  sample(80)
  call.finish({input_tokens:35,output_tokens:15})
  const record=records.get('measured-usage-v1one')[0]
  record.extra='do-not-record'
  record.limitHistory[0].limits[0].key='do-not-record'
  const current=dashboardUsage(store).runs[0].rows[0]
  assert.equal(current.limitHistory?.length,32)
  assert.equal(current.limitHistory?.at(0)?.limits[0].percent,1)
  assert.equal(current.limitHistory?.at(-2)?.limits[0].percent,47)
  assert.equal(current.limitHistory?.at(-1)?.limits[0].percent,48)
  assert.equal(current.limits?.[0].percent,48)
  assert.equal(current.input,25)
  assert.ok(current.endedAt&&current.endedAt>=current.at)
  assert.doesNotMatch(JSON.stringify(current),/do-not-record/)
})

test('dashboard restricts callers, filters deleted records and keeps projects private across a local read',async()=>{
  await using folder=await mkdtempDisposable(join(tmpdir(),'usage-test-'))
  const home=join(folder.path,'state'),registry=join(folder.path,'registry')
  await mkdir(home)
  await mkdir(registry)
  const store=new Store(home)
  const engine=new Engine(store,home,async()=>assert.fail('unexpected provider call'),registry)
  const app=createServer(engine,'test',()=>assert.fail())
  try{
    const {a,b,slot}=setup()
    const other={...a,id:'other',parentId:a.id,input:{dir:'private-dir'},sessionId:'private-session'}
    for(const r of [a,b,other,{...a,id:'deleted',sessionState:'deleted'},{...a,id:'gone',collected:true}])
      store.db.prepare('INSERT INTO runs VALUES (?,?)').run(r.id,JSON.stringify(r))
    openUsage(store,a,1,slot,'role').finish({input_tokens:14,output_tokens:2})
    const url='/api/usage/dashboard',host='127.0.0.1:'+port
    assert.equal((await app.inject({method:'GET',url,headers:{host}})).statusCode,401)
    const headers={host,'x-canvas':'test'}
    const local='/api/usage/connections/claude'
    const browser={...headers,origin:'http://'+host,'sec-fetch-site':'same-origin'}
    assert.equal((await app.inject({method:'POST',url:local,headers,payload:{}})).statusCode,403)
    assert.equal((await app.inject({method:'POST',url:local,headers:browser,payload:{dir:'untrusted'}})).statusCode,400)
    assert.equal((await app.inject({method:'POST',url:local+'2',headers:browser,payload:{}})).statusCode,400)
    assert.equal((await app.inject({method:'GET',url,headers:{...headers,'sec-fetch-site':'cross-site'}})).statusCode,403)
    const response=await app.inject({method:'GET',url,headers})
    assert.equal(response.statusCode,200)
    assert.doesNotMatch(response.body,/private-dir|private-session|do-not-record|deleted|gone|sessionId|prompt"/)
    const result=response.json()
    assert.equal(result.truncated,false)
    assert.deepEqual(result.runs.map((r:Run)=>r.id),['other','two','one'])
    assert.equal(result.runs[0].parent,undefined)
    assert.equal(result.runs[1].parent,'one')
    assert.equal(result.runs[2].rows[0].input,14)
  }finally{
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
  }
})

test('only the final role call of a terminal attempt contributes a classified result',()=>{
  const {store,a,slot}=setup()
  Object.assign(slot,{state:'completed'})
  for(const n of [1,4])openUsage(store,a,n,slot,'role').finish({input_tokens:3,output_tokens:1})
  openUsage(store,a,5,slot,'consult').finish(undefined)
  openUsage(store,a,6,slot,'role').finish(undefined,undefined,undefined,true)
  const first=()=>dashboardUsage(store).runs[0].rows.map(r=>r.outcome)
  assert.deepEqual(first(),[undefined,'completed',undefined])
  Object.assign(slot,{state:'timed_out'})
  assert.deepEqual(first(),[undefined,'failed',undefined])
  Object.assign(slot,{state:'running'})
  assert.deepEqual(first(),[undefined,undefined,undefined])
})

test('large dashboards stop on a complete run and mark the result as truncated',()=>{
  const {store}=setup()
  store.list=()=>Array.from({length:4100},(_,i)=>({id:'r'+i,input:{dir:'project'}} as Run))
  const report=dashboardUsage(store)
  assert.equal(report.runs.length,4096)
  assert.equal(report.truncated,true)
})

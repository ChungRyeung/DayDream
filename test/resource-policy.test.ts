import {test} from 'node:test'
import {existsSync} from 'node:fs'
import assert from 'node:assert/strict'
import {legacySchedule,presets,ResourcePolicy,type Task,type Sample} from '../daemon/resource-policy.ts'
import {rustRule,closeRules,compareRule,ruleStats} from '../daemon/rust-rules.ts'
import {decodeRule,encodeRule} from '../daemon/rust-wire.ts'
import {mobileFixture} from './fixtures/mobile.ts'
import type {Store} from '../daemon/store.ts'
import {port} from '../shared/contracts.ts'
import {m6} from '../daemon/rust-host.ts'
const offline=process.env.DAYDREAM_RUST_RULES==='off'||process.platform!=='win32'||
  !existsSync(new URL('../dist/DayDream-Rules-windows-x64.exe',import.meta.url))
const zero:Sample={cpu:null,appCpu:null,appMiB:null,cliMiB:null,availableMiB:null,gpu:null,vramMiB:null,vramFreeMiB:null}
const agent:Task={kind:'agent',provider:'codex',run:'a',role:'fix',local:false}
const signal=()=>new AbortController().signal
function memory(){
  let value:unknown
  return {find:()=>value,save:(_k:string,_id:string,v:unknown)=>{value=structuredClone(v)}} as unknown as Store
}
test('resource scheduler agrees on 300 bounded queues, local/remote, missing samples and simultaneous claims',{skip:offline},async t=>{
  t.after(closeRules)
  let state=17
  const int=(max:number)=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state%max}
  const task=():Task=>{
    const provider=['codex','claude','ollama'][int(3)]
    return {...agent,provider,run:String(int(7)),kind:(['session','check','agent'] as const)[int(3)],local:provider==='ollama'}
  }
  for(let i=0;i<300;i++){
    const limits={...presets.save,cpu:int(101),gpu:int(101),memory:int(8192),vram:int(1024),private:int(1000),
      agents:1+int(6),runs:1+int(5),sessions:1+int(8),local:1+int(4),provider:1+int(5),checks:1+int(4)}
    const metrics=i%4===0?zero:{...zero,cpu:int(101),availableMiB:int(12800),appMiB:int(1050),gpu:int(101),vramFreeMiB:int(2048)}
    const active=Array.from({length:int(8)},task),waiting=Array.from({length:int(22)},task)
    assert.deepEqual(await rustRule('resource.schedule',{limits,metrics,active,waiting}),legacySchedule(limits,metrics,active,waiting),'seed '+i)
  }
})
test('a rejected rule does not consume another large reply on the same pipe',{skip:offline},async t=>{
  t.after(closeRules)
  const queue=Array.from({length:1024},()=>agent)
  const request={limits:presets.balanced,metrics:zero,active:[],waiting:queue}
  const [bad,large,small]=await Promise.allSettled([rustRule('bad.operation',{}),
    rustRule('resource.schedule',request),rustRule('resource.schedule',{...request,waiting:[agent]})])
  assert.equal(bad.status,'rejected')
  assert.equal(large.status,'fulfilled')
  assert.equal((large.value as string[]).length,queue.length)
  assert.deepEqual(small,{status:'fulfilled',value:['ready']})
})
test('resource admission is cancelable, releases once, wakes on changed policy and protects live sessions',async t=>{
  const store=memory()
  const p=new ResourcePolicy(store)
  p.configure(0,'custom',{...presets.balanced,runs:1,agents:1,sessions:1})
  const first=await p.acquire(agent,signal())
  const ctrl=new AbortController()
  const cancel=p.acquire({...agent,run:'later'},ctrl.signal)
  const second=p.acquire({...agent,run:'b'},signal())
  const check=await p.acquire({...agent,kind:'check'},signal())
  const session=await p.acquire({...agent,kind:'session'},signal())
  await assert.rejects(p.acquire({...agent,kind:'session'},signal()),/RESOURCE_SESSION_LIMIT/)
  assert.equal(p.reasons('b').get('fix'),'동시 실행 < 1')
  ctrl.abort(Error('stop'))
  await assert.rejects(cancel,/stop/)
  assert.equal(p.reasons('later').size,0)
  check();check()
  assert.equal(p.snapshot().active.length,2)
  p.configure(1,'fast',presets.fast)
  const done=await second
  p.configure(2,'custom',{...presets.save,runs:1,agents:1})
  assert.equal(p.snapshot().active.length,3)
  assert.equal(new ResourcePolicy(store).settings().limits.agents,1)
  assert.throws(()=>p.configure(1,'balanced',presets.balanced),/STALE_RESOURCE_POLICY/)
  assert.throws(()=>p.configure(3,'custom',{...presets.save,cpu:101}),/INVALID_INPUT/)
  first();done();session()
  assert.equal(p.snapshot().active.length,0)
  t.after(closeRules)
})
test('an exclusive provider lock is visible on the node without taking a role slot',async()=>{
  const p=new ResourcePolicy(memory())
  const ready=Promise.withResolvers<void>()
  const waiting=p.observeLock({...agent,provider:'ollama',local:true},()=>ready.promise)
  assert.equal(p.snapshot().active.length,0)
  assert.equal(p.snapshot().waiting[0].why,'lock')
  assert.match(p.reasons('a').get('fix')!,/제공자/)
  ready.reject(Error('cancel'))
  await assert.rejects(waiting,/cancel/)
  assert.equal(p.snapshot().waiting.length,0)
})
test('telemetry backpressure gates only fresh work and a vanished worker cannot replay it',async t=>{
  let dispatched=0,requests=0
  const p=new ResourcePolicy(memory(),async op=>{
    if(op==='resource.sample')return {...zero,cpu:99}
    requests++
    throw Error('worker missing')
  })
  p.configure(0,'save',presets.save)
  const done=p.acquire(agent,signal()).then(release=>{dispatched++;release()})
  await t.waitFor(()=>assert.equal(p.snapshot().waiting[0]?.why,'cpu'))
  assert.equal(dispatched,0)
  p.configure(1,'balanced',presets.balanced)
  await done
  assert.equal(dispatched,1)
  // In M6+ the rules worker supplies sensors only. Even if its scheduling
  // method is missing, the real execution engine must perform admission.
  assert.equal(requests,m6?0:2)
  assert.equal(p.snapshot().native,m6)
})
test('a cold GPU probe upgrades a light probe and checks the second sample before admission',async t=>{
  const probes:boolean[]=[]
  const p=new ResourcePolicy(memory(),async (op,input)=>{
    if(op!=='resource.sample')throw Error('offline')
    probes.push((input as {detail:boolean}).detail)
    return {...zero,cpu:20,gpu:probes.length>=3?93:null}
  })
  p.configure(0,'save',presets.save)
  const first=p.measure(false)
  await Promise.all([first,p.measure(true)])
  assert.deepEqual(probes,[false,true])
  const ctrl=new AbortController()
  const done=p.acquire({...agent,local:true,provider:'ollama'},ctrl.signal)
  await t.waitFor(()=>assert.equal(p.snapshot().waiting[0]?.why,'gpu'))
  assert.equal(probes.length,3)
  ctrl.abort(Error('stop'))
  await assert.rejects(done,/stop/)
})
test('a newer policy and an abort supersede an in-flight admission answer',async t=>{
  const gate=Promise.withResolvers<void>()
  let seen=false
  const p=new ResourcePolicy(memory(),async op=>{
    seen=true;await gate.promise
    return op==='resource.sample'?{...zero,cpu:10}:['ready','ready']
  })
  // Suspend the probe before the real Rust admission. M5 instead suspends
  // the injected scheduling decision itself.
  if(m6)p.configure(0,'custom',{...presets.balanced,cpu:80})
  const ctrl=new AbortController()
  const canceled=p.acquire(agent,ctrl.signal)
  const good=p.acquire({...agent,run:'b'},signal())
  await t.waitFor(()=>assert.ok(seen))
  p.configure(m6?1:0,'custom',{...presets.fast,agents:1})
  ctrl.abort(Error('stale'))
  gate.resolve()
  await assert.rejects(canceled,/stale/)
  const release=await good
  assert.equal(p.snapshot().active[0].run,'b')
  assert.equal(p.snapshot().active.length,1)
  release()
})
test('wire preserves Unicode, null and order, rejects malformed values and falls back without side effects',async()=>{
  const value={a:'한글😀',b:[true,null,-5],c:undefined}
  const bytes=encodeRule('sample',value).subarray(4)
  assert.deepEqual(decodeRule(bytes),['sample',{a:value.a,b:value.b}])
  assert.throws(()=>encodeRule('sample',NaN))
  assert.throws(()=>encodeRule('x','\ud800'))
  for(let i=0;i<bytes.length;i++)assert.throws(()=>decodeRule(bytes.subarray(0,i)))
  const old={success:false}
  assert.equal(await compareRule('bad.operation',{},old),old)
  assert.equal(ruleStats().find(x=>x.name==='bad.operation')?.fallback,1)
  closeRules()
})
test('read-only system snapshot requires an authenticated same-origin PC',async t=>{
  const f=await mobileFixture()
  t.after(f.close)
  const call=(h:Record<string,string>)=>f.pc.inject({method:'GET',url:'/api/ui/resources',headers:{host:'127.0.0.1:'+port,...h}})
  const auth={'x-canvas':'local-test'}
  assert.equal((await call({})).statusCode,401)
  assert.equal((await call(auth)).statusCode,403)
  assert.equal((await call({...auth,'sec-fetch-site':'cross-site'})).statusCode,403)
  const r=await call({...auth,'sec-fetch-site':'same-origin'})
  assert.equal(r.statusCode,200)
  assert.equal(r.json().settings.mode,'balanced')
  assert.ok(Object.hasOwn(r.json().metrics,'gpu'))
  assert.ok(!r.body.includes(f.dir))
})

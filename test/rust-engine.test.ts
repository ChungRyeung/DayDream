// Run against the packaged controller in a separate test process. No model calls.
import {existsSync} from 'node:fs'
import {once} from 'node:events'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {inEngine,execution,driveGraph,deadline,takeSlot,registerProcess,m6,quarantined,quarantineExecution,
  isolateProject,originalWrites,type Step} from '../daemon/rust-host.ts'
const enabled=m6&&process.platform==='win32'&&existsSync(new URL('../dist/DayDream-Engine-windows-x64.exe',import.meta.url))
const options={skip:!enabled,timeout:20000}
const run=(fn:()=>Promise<void>)=>inEngine('fixture',new AbortController(),fn)

test('Rust schedules each dependency exactly once in 160 deterministic DAGs',options,async()=>{
  let seed=5
  const random=(size:number)=>{seed=(Math.imul(1664525,seed)+1013904223)>>>0;return seed%size}
  await run(async()=>{
    for(let n=0;n<160;n++){
      const tasks:Step[]=[]
      const size=1+random(12)
      for(let k=0;k<size;k++)tasks.push({id:'역할'+k,after:tasks.filter(()=>random(3)===1).map(t=>t.id)})
      const observed:string[]=[]
      const pending=new Set(tasks.map(t=>t.id)),finished=new Set<string>()
      const reference:string[]=[]
      // FIFO settlement with the same immediate adapters as driveGraph.
      while(pending.size){
        const next=tasks.filter(t=>pending.has(t.id)&&t.after.every(p=>finished.has(p)))
        for(const t of next){pending.delete(t.id);reference.push(t.id)}
        const done=reference[finished.size]
        assert.ok(done);finished.add(done)
      }
      await driveGraph(tasks,async id=>{observed.push(id)})
      assert.deepEqual(observed,reference,'DAG '+n)
    }
    let sent=0
    await assert.rejects(driveGraph([{id:'prefix',after:[]},{id:'loop',after:['loop']}],async()=>{sent++}),/INVALID_GRAPH/)
    const fragment={id:'fragment',version:1,depth:1,digest:'a'.repeat(64),children:[]}
    await assert.rejects(driveGraph([{id:'task',after:[]}],async()=>{sent++},[fragment,fragment]),/DUPLICATE_SUBFLOW/)
    await assert.rejects(driveGraph([],async()=>{},[{...fragment,depth:2}]),/SUBFLOW_DEPTH/)
    assert.equal(sent,0)
    await driveGraph([{id:'test',after:['code']},{id:'code',after:[]}],async()=>{sent++},[fragment])
    assert.equal(sent,2)
  })
})
test('slots yield to another role, skip cancelled waiter and expire by the Rust clock',options,()=>run(async()=>{
  const good=new AbortController(),stop=new AbortController()
  const release=await takeSlot('plan',1,good.signal)
  const old=takeSlot('test',1,stop.signal)
  const next=takeSlot('review',1,good.signal)
  stop.abort(Error('cancelled'))
  await assert.rejects(old,/cancelled/)
  release();release()
  const leave=await next
  const alarm=await deadline(25)
  await Promise.race([once(alarm.signal,'abort'),delay(500).then(()=>assert.ok(alarm.signal.aborted))])
  assert.equal(alarm.signal.reason.message,'TIMEOUT')
  alarm.release();leave()
  const cancelled=await deadline(40)
  cancelled.release()
  await delay(70)
  assert.equal(cancelled.signal.aborted,false)
}))
test('call holds, stale turn IDs, repeated errors, retry and provider restrictions',options,()=>run(async()=>{
  const call=(turn:string,held=0)=>execution('reserve',{turn,limit:2,spent:0,held})
  assert.equal(await call('a'),1)
  await assert.rejects(call('a'),/STALE_ATTEMPT/)
  await assert.rejects(call('b',1),/BUDGET_EXHAUSTED/)
  assert.equal(await call('b'),2)
  await assert.rejects(call('c'),/BUDGET_EXHAUSTED/)
  const retry=(reason:string,round:number,failure:string,elapsed=5)=>execution('retry',{
    reason,round,limit:2,group:'group',elapsed,timeout:100,failure,blocked:false,role:'auto'})
  assert.equal(await retry('PERMISSION_DENIED',1,'never'),'RETRY_NOT_ALLOWED')
  assert.equal(await retry('MISSING_TEST',1,'a'),'test')
  assert.equal(await retry('MISSING_TEST',2,'a'),'REPEATED_FAILURE')
  assert.equal(await retry('REGRESSION',2,'b',200),'TIMEOUT')
  assert.equal(await retry('REGRESSION',2,'b'),'code')
  assert.equal(await retry('REGRESSION',3,'c'),'RETRY_LIMIT')
  const info={available:true,localOnly:false,verified:true,authorized:false,unattended:false,direct:false,auth:'dedicated_key_unverified'}
  for(const [provider,auth] of Object.entries({codex:'chatgpt',claude:'claude.ai',gemini:'google',ollama:'none',lmstudio:'none'})){
    assert.equal(await execution('provider',{...info,provider,auth}),provider)
    await assert.rejects(execution('provider',{...info,provider,auth:'unknown'}),/PROFILE_CHANGED/)
    await assert.rejects(execution('provider',{...info,provider,available:false}),/PROVIDER_UNAVAILABLE/)
  }
  await assert.rejects(execution('provider',{...info,provider:'codex',auth:'chatgpt',unattended:true}),/LOCAL_ONLY_REQUIRED/)
  await assert.rejects(execution('provider',{...info,provider:'ollama',auth:'none',verified:false}),/LOCAL_ONLY_REQUIRED/)
  await assert.rejects(execution('provider',{...info,provider:'openai-api'}),/DIRECT_SCOPE_DENIED/)
  assert.equal(await execution('provider',{...info,provider:'openai-api',authorized:true}),'openai-api')
}))
test('cancellation blocks late registration but permits releasing the previous child',options,async()=>{
  const c=new AbortController()
  await inEngine('cancel',c,async()=>{
    const done=await registerProcess(23455)
    c.abort()
    await assert.rejects(registerProcess(23456),/CANCELLED/)
    done()
    await assert.rejects(execution('reserve',{turn:'c',limit:1,spent:0,held:0}),/CANCELLED/)
  })
  assert.equal(quarantined(),false)
  const release=await registerProcess(23455);release()
  assert.throws(originalWrites,/M6_ORIGINAL_DISABLED/)
  assert.throws(()=>isolateProject('..'),/M6_PROJECT_REQUIRED/)
})
test('unknown exit freezes host and refuses all new launches instead of replaying',options,async()=>{
  quarantineExecution()
  await assert.rejects(registerProcess(1),/JOB_UNKNOWN/)
  await assert.rejects(run(async()=>assert.fail('no dispatch')),/JOB_UNKNOWN/)
})

import {test,after} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {setTimeout as pause} from 'node:timers/promises'
import {createRequire} from 'node:module'
import {registerAdvice} from '../daemon/owner-advice.ts'
import {presets,resources} from '../daemon/resource-policy.ts'
import {closeRules} from '../daemon/rust-rules.ts'
import type {Engine} from '../daemon/engine.ts'
import {Problem,port} from '../shared/contracts.ts'
const Fastify=createRequire(new URL('../daemon/package.json',import.meta.url))('fastify') as
  () => Parameters<typeof registerAdvice>[0]
after(closeRules)

// Exercise only the connected CLI's PC dispatch gate. Never start a CLI.
test('each PC advice turn holds a slot, rechecks intent after waiting and releases exactly once',async t=>{
  const app=Fastify()
  t.after(()=>app.close())
  const run=randomUUID(),questionId=randomUUID(),controller=new AbortController()
  const state={id:run,state:'running',attemptId:randomUUID(),
    input:{dir:process.cwd(),recipe:'canvas',graph:{nodes:[{id:'ask',kind:'Human',
      config:{duringRun:true,advisor:'gemini',question:'What should I review?'}}]}},
    team:{human:{ask:{questionId,expiresAt:new Date(Date.now()+90000).toISOString()}}}}
  let budget=true,claims=0,calls=0
  const team={canRequestAdvice:()=>budget,live:{controllable:()=>true,view:()=>({})},
    ownerAdvice:()=>Object.assign(()=>{},{sent:()=>{calls++}})}
  const engine={slots:new Map([[run,{controller,team}]]),
    store:{find:()=>undefined,get:()=>state,save:()=>{},claim:()=>{claims++;return {fresh:true}}}} as unknown as Engine
  app.setErrorHandler((error,_,reply)=>reply.code(error instanceof Problem?error.status:500).send({}))
  registerAdvice(app,engine,()=>randomUUID(),()=>run)
  const policy=resources(engine.store)
  policy.configure(0,'custom',{...presets.balanced,agents:1})
  const url='/api/runs/'+run+'/advice/native'
  const start=async()=>app.inject({method:'POST',url,payload:{advisor:'gemini',questionId,node:'ask',agree:true}})
  const end=(lease:string)=>app.inject({method:'POST',url:url+'/release',payload:{lease}})
  const first=await start()
  assert.equal(first.statusCode,200)
  assert.equal(policy.snapshot().active[0].role,'ask')
  const untilQueued=async()=>{
    for(let i=0;i<100&&!policy.snapshot().waiting.length;i++)await pause(10)
    assert.equal(policy.snapshot().waiting.length,1)
  }
  const queued=start()
  await untilQueued()
  budget=false
  assert.equal((await end(first.json().lease)).statusCode,200)
  assert.equal((await queued).statusCode,409)
  assert.deepEqual([claims,calls,policy.snapshot().active.length],[1,1,0])
  budget=true
  const second=await start()
  assert.equal(second.statusCode,200)
  await end(first.json().lease)
  assert.deepEqual([claims,calls,policy.snapshot().active.length],[2,2,1])
  // A cancelled browser consultation waiting behind the CLI cannot be
  // dispatched later when space becomes available.
  const ref=randomUUID()
  const browser=async(action:'ask'|'end')=>app.inject({
    method:'POST',url:'/api/runs/'+run+'/advice/conversation',
    headers:{origin:'http://127.0.0.1:'+port,'sec-fetch-site':'same-origin'},
    payload:{action,node:'ask',question:questionId,ref,...(action==='ask'?
      {turn:0,agree:true,model:'gemini-fixture',input:'What should I review?'}:{})}
  })
  const pending=browser('ask')
  await untilQueued()
  assert.equal((await browser('end')).statusCode,200)
  assert.equal((await pending).statusCode,409)
  assert.deepEqual([claims,calls,policy.snapshot().waiting.length],[2,2,0])
  controller.abort()
  assert.equal(policy.snapshot().active.length,0)
})

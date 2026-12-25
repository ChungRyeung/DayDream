import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Engine, inspectInput } from '../daemon/engine.ts'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { botKind, itemKind, projectPin } from '../daemon/bot-state.ts'
import { linkTicket, validateTicket } from '../daemon/project-board.ts'
import { port, type RunInput } from '../shared/contracts.ts'
import { template } from '../web/graph.js'

async function setup(t: TestContext) {
  const root=await mkdtemp(join(import.meta.dirname, 'board-'))
  const [home,dir,other,registry]=['state','project','other','registry'].map(n=>join(root,n))
  for(const path of [home,dir,other,registry])await mkdir(path)
  await writeFile(join(dir,'a.mjs'),'export const price=1\n')
  const store=new Store(home)
  const engine=new Engine(store,home,async()=>({summary:'Done',edits:[]}),registry)
  const app=createServer(engine,'test',()=>assert.fail())
  t.after(async()=>{
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(root,{recursive:true,force:true})
  })
  async function post(action:string,body:object={},status=200,key=randomUUID()) {
    const res=await app.inject({
      method:'POST', url:action.startsWith('/')?'/api'+action:'/api/project-board/'+action,
      payload:action.startsWith('/')?body:{dir,...body},
      headers:{host:'127.0.0.1:'+port,'x-canvas':'test','idempotency-key':key},
    })
    assert.equal(res.statusCode,status,action+' '+res.body.slice(0,240))
    return res.json()
  }
  const input:RunInput={
    recipe:'single',scope:'applicable',base:'current',dir,goal:'Set a price',files:['a.mjs'],
    tests:[],expectedHash:'a'.repeat(64),allowSend:true,
  }
  return {dir,other,store,post,input}
}

test('project decisions preserve evidence, reject cycles and distinguish notes from questions', async t=>{
  const {post,other}=await setup(t)
  const key=randomUUID()
  const first={revision:0,card:{kind:'topic',title:'Storage',stage:'done',
    decision:'On device',reason:'Private',answer:'Memo only'}}
  const decision=(await post('save',first,200,key)).changed.cardId
  assert.equal((await post('save',first,200,key)).revision,1)
  assert.equal((await post('view',{dir:other})).cards.length,0)
  assert.equal((await post('save',first,409)).error,'BOARD_STALE')
  const ticket={title:'Create settings',kind:'ticket',depends:[{id:decision,gate:'decision'}],
    question:'Which format?',criteria:'Load on startup',reason:'Private rationale'}
  const a=await post('save',{revision:1,card:ticket})
  assert.equal(a.cards[0].ready,false)
  const cardId=a.changed.cardId
  assert.equal((await post('draft',{cardId,stamp:a.cards[0].stamp},409)).error,'BOARD_BLOCKED')
  const b=await post('save',{revision:2,card:{...ticket,id:cardId,answer:'JSON'}})
  const target={cardId,stamp:b.cards[0].stamp}
  const draft=await post('draft',target)
  assert.match(draft.goal,/Load on startup/)
  assert.doesNotMatch(draft.goal,/JSON|Private|On device/)
  assert.equal((await post('remove',{revision:3,cardId:decision},409)).error,'BOARD_REFERENCE')
  assert.equal((await post('save',{revision:3,card:{...first.card,id:decision,
    depends:[{id:cardId,gate:'decision'}]}},409)).error,'BOARD_CYCLE')
  const c=await post('save',{revision:3,card:{...first.card,id:decision,title:'Scope',stage:'open'}})
  assert.equal(c.cards[0].history[0].title,'Storage')
  assert.equal(c.cards[1].ready,false)
  assert.equal((await post('draft',target,409)).error,'BOARD_STALE')
  await post('save',{revision:4,card:{...ticket,body:'password='+'x'.repeat(18)}},400)
})

test('board links are local, scoped to one project, and never persist model identity or grants',async t=>{
  const {post,dir,other,store,input}=await setup(t)
  const blocked=store.create(randomUUID(),{...input,dir:other})
  const card={kind:'ticket',title:'Pricing'}
  assert.equal((await post('save',{revision:0,card:{...card,links:[{runId:blocked.id}]}},409)).error,'BOARD_LINK_INVALID')
  const r=store.create(randomUUID(),{...input,localOnly:true})
  store.step(r.id,{state:'running',questionId:randomUUID(),question:'What price?',sessionId:'PRIVATE_SESSION'})
  const a=await post('save',{revision:0,card:{...card,links:[{runId:r.id}]}})
  assert.equal(a.questions.length,1)
  assert.equal(a.cards[0].ready,false)
  assert.equal(a.cards[0].localOnly,true)
  assert.doesNotMatch(JSON.stringify(a),/PRIVATE_SESSION|requestKey|approvalGeneration/)
  store.step(r.id,{state:'report_ready',questionId:undefined,question:undefined})
  const b=await post('view')
  const check={cardId:b.cards[0].id,stamp:b.cards[0].stamp,dir}
  assert.equal((await post('draft',check)).localOnly,true)
  assert.throws(()=>validateTicket(store,check,false),/LOCAL_ONLY/)
  const newRun=store.tx(()=>{
    validateTicket(store,check,true)
    const r2=store.create(randomUUID(),{...input,localOnly:true})
    linkTicket(store,{...check,runId:r2.id})
    return r2
  })
  const linked=await post('view')
  assert.equal(linked.cards[0].links[1].runId,newRun.id)
  assert.throws(()=>validateTicket(store,check,true),/BOARD_STALE/)
})

test('board prerequisites distinguish checked, applied and undone runs and reject changed source files',async t=>{
  const {post,store,dir,input}=await setup(t)
  input.expectedHash=(await inspectInput(store.dir,input)).baseHash
  const r=store.create(randomUUID(),input)
  const runId=r.id
  const parent=(await post('save',{revision:0,card:{kind:'ticket',title:'Price',links:[{runId}]}})).changed.cardId
  await post('save',{revision:1,card:{kind:'ticket',title:'Test',depends:[{id:parent,runId,gate:'checked'}]}})
  await post('save',{revision:2,card:{kind:'ticket',title:'UI',depends:[{id:parent,runId,gate:'applied'}]}})
  store.step(runId,{state:'proposal_ready',check:{status:'passed'}})
  const [ui,test]=(await post('view')).cards
  assert.equal(ui.ready,false)
  assert.equal(test.ready,true)
  const target={cardId:test.id,stamp:test.stamp}
  await post('draft',target)
  await writeFile(join(dir,'a.mjs'),'export const price=2\n')
  assert.equal((await post('draft',target,409)).error,'BOARD_EVIDENCE_CHANGED')
  const graph=template('local-to-review',{dir,files:['a.mjs'],tests:[],goal:'Check price'})
  assert.equal((await post('/flows/plan',{graph,workTicket:target},409)).error,'BOARD_EVIDENCE_CHANGED')
  store.revise(runId,{state:'applied',receiptState:'applied',receiptId:randomUUID()})
  const current=(await post('view')).cards[0]
  assert.equal(current.ready,true)
  store.revise(runId,{state:'undone',receiptState:'undone'})
  const after=await post('view')
  assert.equal(after.cards[0].ready,false)
  assert.equal(after.cards[1].ready,false)
  assert.equal((await post('draft',{cardId:current.id,stamp:current.stamp},409)).error,'BOARD_STALE')
})

test('bot tasks from the current project and generation may be linked without forwarding replies',async t=>{
  const {post,store,dir}=await setup(t)
  const botId=randomUUID(),taskId=randomUUID()
  store.save(botKind,botId,{id:botId,project:projectPin(dir),generation:1,name:'Agent',dir})
  const task={id:taskId,type:'task',botId,generation:1,title:'Plan',criteria:'Validate',
    status:'needs_response',version:1,response:'PRIVATE_REPLY'}
  store.save(itemKind,taskId,task)
  const result=await post('save',{revision:0,card:{kind:'ticket',title:'Ticket',taskId}})
  assert.equal(result.tasks[0].id,taskId)
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE_REPLY/)
  assert.equal(result.cards[0].ready,false)
  assert.equal(result.cards[0].localOnly,true)
  store.save(itemKind,taskId,{...task,status:'done',version:2})
  assert.equal((await post('view')).cards[0].ready,true)
  store.save(itemKind,taskId,{...task,generation:2})
  const view=await post('view')
  assert.equal(view.tasks.length,0)
  assert.equal(view.cards[0].ready,false)
})

test('canvas plans bind ticket revision and launch links the new run exactly once',async t=>{
  const {post,dir}=await setup(t)
  const a=await post('save',{revision:0,card:{kind:'ticket',title:'Review code'}})
  const workTicket={cardId:a.cards[0].id,stamp:a.cards[0].stamp}
  const graph=template('local-to-review',{dir,files:['a.mjs'],tests:[],goal:'Review code'})
  const plan=await post('/flows/plan',{graph,workTicket})
  const key=randomUUID()
  const launch={graph,workTicket,planHash:plan.planHash,allowSend:true}
  const r=await post('/flows/run',launch,200,key)
  assert.equal((await post('/flows/run',launch,200,key)).id,r.id)
  const b=await post('view')
  assert.deepEqual(b.cards[0].links,[{runId:r.id}])
  assert.equal((await post('/flows/plan',{graph,workTicket},409)).error,'BOARD_STALE')
})

test('same-project writer overlaps are advisory and disappear after completion',async t=>{
  const {post,store,input,other}=await setup(t)
  const r1=store.create(randomUUID(),input)
  const r2=store.create(randomUUID(),{...input,files:['A.mjs']})
  store.create(randomUUID(),{...input,dir:other})
  store.create(randomUUID(),{...input,scope:'read_only'})
  const {overlaps}=await post('view')
  assert.equal(overlaps.length,1)
  assert.deepEqual(new Set(overlaps[0].runIds),new Set([r1.id,r2.id]))
  store.step(r2.id,{state:'cancelled'})
  assert.equal((await post('view')).overlaps.length,0)
})

import {mobileVersion} from '../daemon/rust-mobile-shell.ts'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {readFile} from 'node:fs/promises'
import {active} from '../shared/contracts.ts'
import {m8} from '../daemon/rust-host.ts'
import {mobile,mobileNow} from '../daemon/rust-remote.ts'
import {mobileFixture,original,fixed} from './fixtures/mobile.ts'

const options={skip:!m8,timeout:90000}
test('M8 · route capabilities, single-use replanning and delayed cursor protection',options,async()=>{
  const common={method:'POST',route:'/api/runs/:id/:action',active:true,host:true,https:true,
    origin:true,sameSite:true,pcToken:false,source:true,json:true,query:true,static:false}
  const gate=(action:string,change:object={})=>mobile('route',{...common,action,...change})
  assert.equal(await gate('approve'),'device')
  for(const action of ['terminal','input','apply','release','hook_decision','resume','confirm-kept','pairing'])
    await assert.rejects(gate(action),/REMOTE_DENIED/)
  for(const change of [{source:false},{sameSite:false},{https:false},{host:false},{pcToken:true},
    {json:false},{query:false},{route:'/api/remote/flow'},{route:'/api/pairing/:id/approve'}])
    await assert.rejects(gate('approve',change),/REMOTE_DENIED/)
  await assert.rejects(mobile('listen',{port:8768,canonical:true,https:true}),/REMOTE_PORT_INVALID/)
  const facts={scope:randomUUID(),device:randomUUID(),ticket:randomUUID(),digest:'stable',now:Date.now()}
  const command=(action:string,update:object={})=>mobile('retry',{...facts,action,...update})
  assert.equal(await command('issue'),facts.now+120000)
  await assert.rejects(command('check',{device:randomUUID()}),/RETRY_PREVIEW_EXPIRED/)
  await assert.rejects(command('consume',{digest:'different'}),/PLAN_CHANGED/)
  const sent=await Promise.allSettled([command('consume'),command('consume')])
  assert.equal(sent.filter(x=>x.status==='fulfilled').length,1)
  await command('issue')
  await command('disconnect')
  await assert.rejects(command('check'),/RETRY_PREVIEW_EXPIRED/)
  const mark={sameDevice:true,sameEpoch:true,live:true,current:[{id:'r',version:7}],prior:[{id:'r',version:8}]}
  assert.equal(mobileNow('bookmark',mark),false)
  assert.equal(mobileNow('bookmark',{...mark,current:[{id:'r',version:9}]}),true)
  const now=Date.now()
  assert.deepEqual(mobileNow('pending',{now,items:[{key:'old',at:now-7*86400000},
    {key:'a',at:now},{key:'a',at:now-50},{key:'b',at:now-60}]}),[1,3])
})

test('M8 U9 · a lost approval response resolves once, without leaking the receipt or repeating writes',options,async t=>{
  const f=await mobileFixture(true)
  t.after(f.close)
  const {remote}=f.pc
  const origin='https://mobile.example.test'
  await remote.enable(origin,0)
  const request=async(path:string,headers:Record<string,string>,payload?:object,status=200)=>{
    const r=await remote.app.inject({url:'/api/'+path,method:payload?'POST':'GET',payload,headers:{
      host:'mobile.example.test',origin,'x-forwarded-proto':'https', 'x-daydream-mobile':mobileVersion,'sec-fetch-site':'same-origin',...headers}})
    assert.equal(r.statusCode,status,path+' '+(r.json().error??''))
    return r
  }
  async function pair(){
    const p=remote.auth.createPair()
    const c=(await request('pairing/claim',{},{name:'fixture',token:new URL(p.url).hash.slice(6)})).json()
    await f.api('pairing/'+p.id+'/approve',{code:c.code})
    const completed=await request('pairing/'+p.id+'/complete',{'x-pair-claim':c.claimToken},{})
    const headers={cookie:String(completed.headers['set-cookie']).split(';')[0],
      'x-csrf-token':completed.json().csrfToken}
    return {device:completed.json().device.id,
      send:async(path:string,body?:object,status=200,key:string=randomUUID(),track=false)=>
        (await request(path,{...headers,'idempotency-key':key,'x-daydream-receipt':track?'1':'0'},body,status)).json()}
  }
  const a=await pair(),b=await pair()
  await f.publish()
  const {runId}=await a.send('flows/run',{id:f.saved.id,version:f.saved.version,answers:{},allowSend:true})
  const path='runs/'+runId
  const state=(d:{cursor:string;stateVersion:number})=>({cursor:d.cursor,stateVersion:d.stateVersion})
  for(let i=0;i<1200;i++){
    const run=f.store.get(runId)
    if(run.state==='waiting_tool_approval'){
      const d=await a.send(path)
      await a.send(path+'/decide',{...state(d),fingerprint:d.tool.fingerprint,decision:'allow_once'})
    }
    if(!active.includes(run.state)&&!f.engine.slots.has(runId))break
    await new Promise(resolve=>setTimeout(resolve,25))
  }
  const d=await a.send(path),key=randomUUID()
  assert.equal(d.state,'waiting_approval')
  const approve={...state(d),generation:d.generation,reviewHash:d.review.reviewHash,postTest:false}
  // Ignore this response completely. The original device must be able to find
  // its receipt again without placing credentials or patch text in its inbox.
  await a.send(path+'/approve',approve,200,key,true)
  assert.equal(f.store.keys('receipt').length,1)
  const inbox=await a.send('snapshot')
  assert.deepEqual(Object.keys(inbox.unconfirmed[0]).sort(),['action','at','key','runId'])
  assert.equal(inbox.unconfirmed[0].key,key)
  assert.equal((await b.send('snapshot')).unconfirmed,undefined)
  await b.send('requests/'+key,undefined,404)
  assert.deepEqual(await a.send('requests/'+key),{runId})
  assert.deepEqual(await a.send(path+'/approve',approve,200,key,true),{runId})
  await a.send(path+'/approve',{...approve,postTest:true},409,key)
  await a.send('requests/seen',{key})
  assert.equal((await a.send('snapshot')).unconfirmed,undefined)
  assert.equal(f.store.keys('receipt').length,1)
  const after=await a.send(path)
  const selected=after.receipt.actual.find((x:{path:string})=>x.path==='total.mjs').group
  await a.send(path+'/undo',{...state(after),observation:after.receipt.observation,
    version:after.receipt.version,groups:[selected]})
  assert.equal((await a.send(path)).state,'partially_undone')
  assert.equal(await readFile(join(f.dir,'total.mjs'),'utf8'),original)
  assert.equal(await readFile(join(f.dir,'cost.mjs'),'utf8'),fixed)
  await f.api('remote/run',{id:runId,shared:false})
  await a.send('requests/'+key,undefined,404)
  await f.api('devices/'+a.device+'/revoke',{})
  await a.send('snapshot',undefined,401)
  assert.equal(f.store.keys('receipt').length,1)
})

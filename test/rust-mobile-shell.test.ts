import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {mobileFixture} from './fixtures/mobile.ts'
import {NativeConnections} from '../daemon/native-connections.ts'
import {nativeApi} from '../daemon/native-api.ts'
import {formFrame} from '../daemon/native-panel.ts'
import {mobileVersion,mobileAssets} from '../daemon/rust-mobile-shell.ts'
import {m8} from '../daemon/rust-host.ts'
import {sha} from '../shared/local.ts'

const origin='https://daydream.example'
const host=new URL(origin).host
const options={skip:!m8||process.platform!=='win32'}

test('M8 phone listener serves only the manifest, blocks a stale approval shell before pairing',options,async t=>{
  const f=await mobileFixture()
  t.after(f.close)
  const {remote}=f.pc
  await remote.enable(origin,0)
  const get=(url:string)=>remote.app.inject({method:'GET',url,headers:{host}})
  for(const name of mobileAssets){
    const response=await get('/'+name)
    assert.equal(response.statusCode,200,name)
    assert.equal(response.headers['x-daydream-mobile'],mobileVersion)
    assert.deepEqual(response.rawPayload,readFileSync(new URL('../web/mobile/'+name,import.meta.url)))
  }
  for(const denied of ['/xterm-vendor.js','/state.d.ts','/api/ui/outbox','/api/native','/api/automations','/api/remote','/api/devices']){
    assert.notEqual((await get(denied)).statusCode,200)
  }
  const q=remote.auth.createPair()
  const claim=(client?:string,metadata=true)=>remote.app.inject({method:'POST',url:'/api/pairing/claim',headers:{
    host,origin,'x-forwarded-proto':'https','sec-fetch-site':'same-origin',...(metadata?{'sec-fetch-dest':'empty'}:{}),
    ...(client?{'x-daydream-mobile':client}:{})
  },payload:{token:new URL(q.url).hash.slice(6),name:'fixture'}})
  for(const version of [undefined,'old']){
    const stale=await claim(version)
    assert.equal(stale.statusCode,412)
    assert.equal(stale.json().error,'MOBILE_UPDATE_REQUIRED')
  }
  assert.equal((await claim(undefined,false)).statusCode,412)
  assert.equal((await claim(mobileVersion,false)).statusCode,200)
})

test('M8 desktop follows the current run, rejects stale sharing and links the active CLI and automation',options,async t=>{
  const f=await mobileFixture()
  t.after(f.close)
  const run=f.store.create(randomUUID(),{dir:f.dir,files:['total.mjs'],tests:[],base:'current',
    goal:'Example',expectedHash:sha('base'),recipe:'single',scope:'proposal_only',allowSend:true})
  const desk=new NativeConnections(nativeApi(f.pc,'local-test'))
  const panel=async(action='desk.connect')=>{
    const page=await desk.panel(action,run,'test')
    formFrame(1,page)
    return page
  }
  const disabled=await panel()
  assert.ok(!disabled.actions.some(x=>x.id==='desk.share'))
  await f.pc.remote.enable(origin,0)
  const current=await panel()
  assert.ok(current.text.includes(run.id))
  for(const id of ['desk.share','manage.remote','manage.automation','cli','files.out'])
    assert.ok(current.actions.some(x=>x.id===id),id)
  assert.ok(current.actions.find(x=>x.id==='desk.share')?.confirm)
  await f.api('remote/run',{id:run.id,shared:false})
  await assert.rejects(panel('desk.share'),/STALE_DECISION/)
  await panel()
  const shown=await panel('desk.share')
  assert.match(shown.text,/공유 중/)
  assert.equal(f.pc.remote.scope.visible(run.id).id,run.id)
  desk.reset('run')
  await assert.rejects(panel('desk.share'),/NATIVE_FORM_EXPIRED/)
  await panel()
  await panel('desk.share')
  assert.throws(()=>f.pc.remote.scope.visible(run.id))
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import {NativeUsage} from '../daemon/native-usage.ts'
import {Engine} from '../daemon/engine.ts'
import type {NativeApi} from '../daemon/native-api.ts'
import {formFrame,pack,unpack} from '../daemon/native-panel.ts'
import {randomUUID} from 'node:crypto'
import {mkdtempDisposable,mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Store} from '../daemon/store.ts'
import {openUsage} from '../daemon/usage-report.ts'
import {createServer} from '../daemon/server.ts'
import {nativeApi} from '../daemon/native-api.ts'
import {NativeTerminal} from '../daemon/native-terminal.ts'
import {Workbench} from '../daemon/native-workbench.ts'

function fixture(){
  const asOf=Date.now()
  const actor={id:'code',attemptId:'a'}
  const run={id:'run',input:{dir:'folder'},team:{roles:{code:actor},attempts:[]}}
  const row={at:asOf,number:1,kind:'role',state:'completed',role:'code',attempt:'a',model:'fixture',
    provider:'ollama',input:52,output:71,endedAt:asOf,reportedUSD:1.2}
  const engine={store:{list:()=>[run],get:()=>run}} as unknown as Engine
  const calls:string[]=[]
  const api:NativeApi=async<T>(path:string)=>{
    calls.push(path)
    if(path==='/usage/dashboard')return {asOf,runs:[{id:'run',rows:[row]}]} as T
    assert.equal(path,'/usage/connections/codex')
    return {at:asOf,status:'connected',limits:[{window:300,percent:14,reset:asOf+60000}]} as T
  }
  const usage=new NativeUsage(engine,api)
  async function show(id:string,v:Record<string,string>={}){
    const p=await usage.panel('usage.'+id,v)
    formFrame(1,p)
    return p
  }
  return {show,calls}
}
test('usage tabs and heatmap drill into a real run/role pair, account probes require explicit action',async()=>{
  const {show,calls}=fixture()
  for(const name of ['home','timeline','matrix','telemetry','planning'])assert.match((await show(name)).text,/123/)
  const heat=await show('heat')
  assert.equal(heat.chart?.labels.length,35)
  assert.equal(heat.chart?.rows.length,24)
  await show('slice',{date:heat.fields![0].value,hour:''})
  assert.match((await show('detail',{slot:'0'})).text,/fixture/)
  const target=await show('open')
  assert.equal(target.openRun,'run')
  assert.equal(target.selectRole,'code')
  assert.ok(calls.every(p=>p==='/usage/dashboard'))
  await show('home')
  await assert.rejects(show('probe',{account:'../runs'}))
  await show('home')
  assert.match((await show('probe',{account:'codex'})).text,/14/)
  assert.equal(calls.filter(p=>p.includes('connections')).length,1)
})

test('workbench IPC opens focus and reads an isolated usage ledger via the authenticated desktop API',async()=>{
  await using temp=await mkdtempDisposable(join(tmpdir(),'daydream-native-usage-'))
  const [home,registry,dir]=['home','registry','work'].map(s=>join(temp.path,s))
  for(const path of [home,registry,dir])await mkdir(path)
  const never=():never=>assert.fail('No provider, shell or PTY should launch')
  const store=new Store(home)
  const engine=new Engine(store,home,never,registry)
  const token=randomUUID(),app=createServer(engine,token,never)
  app.addHook('onRequest',async req=>assert.equal(req.url,'/api/usage/dashboard'))
  const terminal=new NativeTerminal(engine,{closing:()=>false,entries:()=>[],current:()=>undefined,
    attach:never,resume:never,park:never,preview:never,place:never,adopt:never,input:never,page:never,release:never})
  const packets=new Map<string,string[]>()
  const work=new Workbench(engine,terminal,{busy:()=>false,send:s=>{
    const [key,...parts]=s.trimEnd().split('\t')
    packets.set(key,parts)
  }},nativeApi(app,token))
  try{
    const r=store.create(randomUUID(),{dir,files:['f.ts'],tests:[],scope:'proposal_only',goal:'native focus',
      recipe:'single',provider:'ollama',base:'current',expectedHash:'a'.repeat(64),allowSend:true})
    openUsage(store,r,1,{id:'single',attemptId:r.attemptId,provider:'ollama',model:'fixture'},'role')
      .finish({input_tokens:100,output_tokens:31})
    work.start()
    const form=()=>packets.get('FORM')!
    const act=(button:string,...args:string[])=>work.receive(['ACT',form()[0],button,...args.map(pack)].join('\t'))
    await act('1',r.id)
    await act('n8')
    assert.match(unpack(form()[1]),/집중/)
    assert.match(unpack(form()[2]),/native focus/)
    await act('n10')
    assert.match(unpack(form()[1]),/사용량/)
    assert.match(unpack(form()[2]),/131/)
    const buttons=8+2*Number(form()[7])
    const heat=Array.from({length:Number(form()[buttons])},(_,i)=>unpack(form()[buttons+1+2*i])).indexOf('35일 히트맵')
    assert.ok(heat>=0)
    await act(String(heat),unpack(form()[6]))
    assert.match(unpack(form()[1]),/히트맵/)
    assert.deepEqual(packets.get('VIS')!.slice(0,2),[form()[0],'heat'])
    await act('0',unpack(form()[6]),'')
    assert.match(unpack(form()[2]),/fixture/)
    await act('0','0')
    assert.match(unpack(form()[2]),new RegExp(r.attemptId))
    await act('0')
    assert.match(unpack(form()[2]),/native focus/)
  }finally{
    work.dispose()
    await app.close()
    await engine.stop()
    engine.close()
    store.close()
  }
})

import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {Store} from '../daemon/store.ts'
import {Engine} from '../daemon/engine.ts'
import {NativePlan} from '../daemon/native-plan.ts'
import {nativeApi,type NativeApi} from '../daemon/native-api.ts'
import {createServer} from '../daemon/server.ts'
import {actionOf,formFrame,pack,unpack,type Panel} from '../daemon/native-panel.ts'
import {NativeTerminal} from '../daemon/native-terminal.ts'
import {Workbench} from '../daemon/native-workbench.ts'
import {planCanvas} from '../daemon/flow-plan.ts'
import {withLocalInference} from '../daemon/provider-policy.ts'
import {withPcCanvasRoles} from '../daemon/workflow-tty.ts'
import {semantic,template} from '../web/graph.js'
import {hashBody} from '../shared/local.ts'

async function fixture(t:TestContext) {
  const root=await mkdtemp(join(import.meta.dirname,'native-plan-'))
  const [dir,home,registry]=['work','home','registry'].map(d=>join(root,d))
  for(const path of [dir,home,registry])await mkdir(path)
  const write=(name:string,data:string)=>writeFile(join(dir,name),data)
  await write('sum.mjs','export const sum=(a,b)=>a-b\n')
  await write('sum.test.mjs',"import {sum} from './sum.mjs'\nimport assert from 'node:assert/strict'\nassert.equal(sum(1,2),3)\n")
  await write('tokens.txt','excluded')
  const store=new Store(home)
  let calls=0
  const engine=new Engine(store,home,async()=>{calls++;throw Error('UNEXPECTED_DISPATCH')},registry)
  t.after(async()=>{await engine.stop();engine.close();store.close();await rm(root,{recursive:true,force:true})})
  const fields={dir,files:'sum.mjs',tests:'sum.test.mjs',goal:'두 숫자를 더합니다.'}
  const plan=new NativePlan(engine)
  let panel=await plan.panel('plan',{})
  async function step(action:string,values:Record<string,string>={}) {
    const index=panel.actions.findIndex(a=>a.id==='plan.'+action)
    assert.notEqual(index,-1,panel.title+' → '+action+' / '+panel.text.slice(0,300))
    const f=panel.fields??[]
    for(const key of Object.keys(values))assert.ok(f.some(row=>row.key===key))
    const event=actionOf(panel,[String(index),...f.map(row=>pack(values[row.key]??row.value))])
    panel=await plan.panel(event.action,event.values)
    assert.ok(formFrame(1,panel).startsWith('FORM\t1\t'))
    return panel
  }
  const save=(version:number,id=randomUUID())=>{
    const graph=template('plan-and-code',{...fields,files:[fields.files],tests:[fields.tests]})
    const meta={id,version,name:graph.name,updatedAt:new Date().toISOString(),graphHash:hashBody(semantic(graph))}
    store.save('flow-head',id,meta)
    store.save('flow-version',id+'/'+version,{...meta,graph})
    return id
  }
  return {engine,plan,store,step,write,save,fields,calls:()=>calls}
}
const data=(panel:Panel,key:string)=>panel.fields!.find(f=>f.key===key)!

test('M3 workbench starts a native draft from FORM actions and selects its live interactive turn',async t=>{
  const f=await fixture(t)
  const unused=():never=>assert.fail('No terminal action was requested')
  const terminal=new NativeTerminal(f.engine,{
    closing:()=>false,entries:()=>[],current:unused,attach:unused,resume:unused,park:unused,
    preview:unused,place:unused,adopt:unused,input:unused,page:unused,release:unused,
  })
  const latest:Record<string,string[]>=Object.create(null)
  const work=new Workbench(f.engine,terminal,{busy:()=>false,send(line){
    const row=line.trimEnd().split('\t')
    latest[row[0]]=row
  }})
  t.after(()=>work.dispose())
  // Like the desktop client, use only displayed labels, field defaults and the current revision.
  async function submit(label:string,changes:Record<string,string>={},confirm=false){
    const [,rev,title,body,count,...row]=latest.FORM
    let pos=0
    const values=Array.from({length:Number(count)},()=>{
      const key=unpack(row[pos]),value=changes[key]??unpack(row[pos+2])
      pos+=4+2*Number(row[pos+3])
      return pack(value)
    })
    const labels=Array.from({length:Number(row[pos])},(_,i)=>unpack(row[pos+1+i*2]))
    const index=labels.indexOf(label)
    assert.ok(index>=0,unpack(title)+' → '+label+' / '+unpack(body).slice(0,200))
    assert.equal(!!unpack(row[pos+2+index*2]),confirm)
    await work.receive(['ACT',rev,index,...values].join('\t'))
  }
  work.start()
  await submit('새 작업')
  await submit('역할과 모델',{'작업 폴더':f.fields.dir,'요청':f.fields.goal,'허용 파일':f.fields.files,'기존 테스트':f.fields.tests})
  await submit('역할 설정',{'역할 선택':'plan'})
  await submit('역할에 반영',{'참여 방식':'direct','모델 ID':'test-local'})
  await submit('전송 계획 확인')
  const consent=unpack(latest.FORM[3])
  assert.match(consent,/직접 CLI  plan/)
  assert.equal(f.store.list().length,0)
  await submit('전송 동의 후 실행',{},true)
  const [run]=f.store.list()
  assert.ok(run,unpack(latest.FORM[3]))
  assert.ok(consent.includes(run.input.planHash!))
  await t.waitFor(()=>assert.equal(f.engine.slots.get(run.id)?.team?.live.tty.snapshot(true).turns.length,1),{timeout:10000})
  work.tick()
  const [turn]=f.engine.slots.get(run.id)!.team!.live.tty.snapshot(true).turns
  const node=5+9*Number(latest.S[1])
  assert.equal(unpack(latest.G[1]),run.id)
  assert.equal(unpack(latest.G[node]),'plan')
  assert.equal(turn.role,'plan')
  assert.equal(unpack(latest.G[node+2]),turn.provider)
  assert.equal(unpack(latest.G[node+6]),turn.attempt)
  assert.equal(unpack(latest.G[node+8]),'test-local')
  assert.equal(turn.interactive,true)
  assert.equal(turn.attached,false)
  await submit('참여 CLI')
  assert.ok(unpack(latest.FORM[3]).includes(turn.call.slice(0,8)))
  assert.ok(latest.FORM.includes(pack('CLI 연결')))
  assert.equal(f.calls(),0)
})

test('native launch discloses each recipient and arms exactly the chosen role without dispatching or spawning a PTY',async t=>{
  const f=await fixture(t)
  await assert.rejects(f.plan.panel('plan.start',{}),/NATIVE_FORM_EXPIRED/)
  const roles=await f.step('roles',f.fields)
  assert.equal(data(roles,'role').choices?.length,4)
  await f.step('edit',{role:'plan'})
  await f.step('assign',{mode:'direct',model:'test-local',context:'범위 1\r\n범위 2'})
  const approval=await f.step('preview')
  assert.match(approval.text,/직접 CLI  plan/)
  assert.match(approval.text,/범위 1\n범위 2/)
  for(const provider of ['codex','claude','ollama'])assert.ok(approval.text.includes(provider))
  assert.ok(approval.actions.find(b=>b.id==='plan.start')?.confirm)
  assert.equal(f.calls(),0)
  assert.equal(f.store.list().length,0)
  const sent=f.step('start')
  await assert.rejects(f.plan.panel('plan.start',{}),/NATIVE_BUSY|NATIVE_FORM_EXPIRED/)
  const result=await sent
  assert.ok(result.runId,result.text)
  await assert.rejects(f.plan.panel('plan.start',{}),/NATIVE_FORM_EXPIRED/)
  const run=f.store.get(result.runId)
  assert.equal(run.input.graph!.nodes.find(n=>n.id==='plan')!.config.model,'test-local')
  assert.ok(approval.text.includes(run.input.planHash!))
  assert.equal(f.store.list().length,1)
  await t.waitFor(()=>{
    const turns=f.engine.slots.get(run.id)?.team?.live.tty.snapshot(true).turns??[]
    assert.equal(turns.length,1,f.store.get(run.id).phase)
    assert.equal(turns[0].role,'plan')
    assert.equal(turns[0].interactive,true)
    assert.equal(turns[0].attached,false)
  },{timeout:10000})
  assert.equal(f.calls(),0)
})

test('native preflight fails closed on changed source, cancel, stale confirmation or extra fields',async t=>{
  const f=await fixture(t)
  const preview=await f.step('preview',f.fields)
  assert.match(preview.text,/승인할 계획/)
  await assert.rejects(f.plan.panel('plan.start',{planHash:'f'.repeat(64)}),/INVALID_INPUT/)
  await f.write('sum.mjs','export const sum=(a,b)=>a+b\n')
  const response=await f.step('start')
  assert.match(response.text,/PLAN_CHANGED/)
  await assert.rejects(f.plan.panel('plan.start',{}),/NATIVE_FORM_EXPIRED/)
  await f.step('preview')
  const started=f.plan.panel('plan.start',{})
  f.plan.cancel()
  await assert.rejects(started,/NATIVE_FORM_EXPIRED/)
  assert.equal(f.store.list().length,0)
  assert.equal(f.calls(),0)
})

test('indexed paths require explicit selection and local-only limits both provider choice and planned transfers',async t=>{
  const f=await fixture(t)
  let files=await f.step('files',{dir:f.fields.dir,goal:f.fields.goal,local:'yes'})
  assert.equal(data(files,'files').value,'')
  assert.equal(data(files,'file').choices!.some(c=>c.label==='tokens.txt'),false)
  for(const path of ['sum.mjs','sum.test.mjs']){
    const file=data(files,'file').choices!.find(c=>c.label===path)!.value
    files=await f.step('add',{file})
  }
  const home=await f.step('back')
  assert.equal(data(home,'files').value,'sum.mjs')
  assert.equal(data(home,'tests').value,'sum.test.mjs')
  await f.step('roles')
  const role=await f.step('edit',{role:'fix'})
  assert.deepEqual(data(role,'provider').choices!.map(c=>c.value),['ollama','lmstudio'])
  await assert.rejects(f.plan.panel('plan.assign',{provider:'codex'}),/INVALID_SELECTION/)
  await f.step('assign',{mode:'direct',model:'local-only'})
  const preview=await f.step('preview')
  assert.match(preview.text,/로컬 전용/)
  assert.match(preview.text,/local-only/)
  assert.doesNotMatch(preview.text,/외부 전송/)
  assert.equal(f.calls(),0)
})

test('saved graph must remain the current version and a detached reconfiguration cannot edit the saved graph',async t=>{
  const f=await fixture(t),id=f.save(1)
  await f.step('saved')
  await f.step('load',{flow:id})
  const original=await f.step('edit',{role:'fix'})
  assert.deepEqual(original.fields?.map(x=>x.key),['mode'])
  await f.step('assign',{mode:'direct'})
  await f.step('preview')
  f.save(2,id)
  const changed=await f.step('start')
  assert.match(changed.text,/FLOW_VERSION_CHANGED/)
  await f.step('fork')
  await f.step('edit',{role:'fix'})
  await f.step('assign',{provider:'ollama',model:'local-other'})
  assert.match((await f.step('preview')).text,/local-other/)
  assert.ok(!JSON.stringify(f.store.read('flow-version',id+'/1')).includes('local-other'))
  assert.equal(f.store.list().length,0)
})

test('invalid provider participation, missing tests and too little review budget cannot reach confirmation',async t=>{
  const f=await fixture(t)
  const bad=await f.step('preview',{...f.fields,tests:''})
  assert.ok(!bad.actions.some(x=>x.id==='plan.start'))
  await f.step('back')
  await f.step('roles',{tests:f.fields.tests,calls:'4'})
  await f.step('edit',{role:'review'})
  assert.match((await f.step('assign',{mode:'direct',provider:'lmstudio',model:'test'})).text,/TTY_SELECTION_INVALID/)
  await f.step('assign',{provider:'codex',model:'',mode:'direct'})
  assert.match((await f.step('preview')).text,/BUDGET_EXHAUSTED/)
  assert.equal(f.calls(),0)
})

test('scoped PC participation cannot arm unknown, duplicate or automation targets',async t=>{
  const f=await fixture(t)
  const graph=template('plan-and-code',{...f.fields,files:[f.fields.files],tests:[f.fields.tests]})
  const plan=await planCanvas(f.engine,{graph})
  const never=()=>assert.fail('unexpected launch')
  assert.throws(()=>withPcCanvasRoles(plan,['missing'],never),/TTY_SELECTION_INVALID/)
  assert.throws(()=>withPcCanvasRoles(plan,['fix','fix'],never),/TTY_SELECTION_INVALID/)
  assert.throws(()=>withLocalInference(()=>withPcCanvasRoles(plan,['plan'],never)),/STUDIO_PC_ONLY/)
  assert.equal(f.calls(),0)
})

test('large consent text must be traversed before a native start can be submitted',async t=>{
  const f=await fixture(t)
  await f.step('roles',f.fields)
  for(const role of ['plan','fix','spec','review']){
    await f.step('edit',{role})
    await f.step('assign',{context:'사용자 '.repeat(980),instruction:'단위 시험을 추가합니다. '.repeat(545)})
  }
  const p=await f.step('preview')
  assert.ok(p.actions.some(x=>x.id==='plan.next'),p.text.slice(0,120))
  assert.ok(!p.actions.some(x=>x.id==='plan.start'))
  await assert.rejects(f.plan.panel('plan.start',{}),/NATIVE_FORM_EXPIRED/)
  const last=await f.step('next')
  assert.match(last.text,/승인할 계획/)
  assert.ok(last.actions.some(x=>x.id==='plan.start'&&x.confirm))
  const first=await f.step('prev')
  assert.equal(first.text,p.text)
  await f.step('return')
  await assert.rejects(f.plan.panel('plan.start',{}),/NATIVE_FORM_EXPIRED/)
  assert.equal(f.store.list().length,0)
})

test('M4 paid owner workflow binds each exact payload to independent rights and fee confirmation',async t=>{
  // Both network transport and API credential are synthetic. Exercise the
  // actual planner, budget reservation, tool approval, and Fastify handlers.
  const config:Record<string,string>={AC_DIRECT_API:'1',DAYDREAM_CANVAS_API:'1',
    AC_OPENAI_API_MODEL:'fixture-model',AC_OPENAI_API_KEY:'fixture-for-offline-test-00001',
    AC_OPENAI_API_KEYREFS:'',AC_OPENAI_API_MODELS:'fixture-model'}
  const old=Object.keys(config).map(k=>[k,process.env[k]] as const)
  const fetchBefore=globalThis.fetch
  const sent:string[]=[]
  const root=await mkdtemp(join(import.meta.dirname,'paid-native-'))
  const [dir,home,registry]=['work','home','registry'].map(d=>join(root,d))
  for(const path of [dir,home,registry])await mkdir(path)
  const store=new Store(home)
  const engine=new Engine(store,home,undefined,registry)
  const app=createServer(engine,'test',()=>assert.fail())
  t.after(async()=>{
    try{
      await engine.stop();await app.close();engine.close();store.close()
      await rm(root,{recursive:true,force:true})
    }finally{
      globalThis.fetch=fetchBefore
      for(const [k,v] of old)if(v===undefined)delete process.env[k];else process.env[k]=v
    }
  })
  Object.assign(process.env,config)
  delete process.env.AC_OPENAI_API_KEYREFS
  globalThis.fetch=async(_url,init)=>{
    sent.push(String(init?.body))
    return new Response(JSON.stringify({
      status:'completed',model:'fixture-model',usage:{input_tokens:40,output_tokens:12},
      output:[{type:'message',role:'assistant',status:'completed',content:[{
        type:'output_text',text:JSON.stringify({summary:'Inspect x.mjs independently.'}),
      }]}],
    }))
  }
  await writeFile(join(dir,'x.mjs'),'export const x = 1\n')
  const graph=template('local-to-review',{dir,goal:'Inspect the constant.',files:['x.mjs'],tests:[]})
  graph.localOnly=false
  graph.maxParallel=1
  graph.costPlan={limit:5e9,rates:graph.nodes.filter(n=>n.kind==='Agent').map(n=>{
    const settings={provider:'openai-api',model:'fixture-model'}
    Object.assign(n.config,settings)
    return {id:n.id,...settings,input:1024,output:1024,inputRate:1000,outputRate:2000}
  })}
  const api=nativeApi(app,'test')
  let changed=false,approvals=0
  const guarded:NativeApi=async<T>(path:string,body?:object,method?:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',scope?:'studio')=>{
    assert.equal(scope,'studio')
    if(path.endsWith('/decision'))approvals++
    const result=await api<T>(path,body,method,scope)
    if(path.endsWith('/paid-preview')&&changed)Object.assign(result as object,{recipients:['changed']})
    return result
  }
  const plan=new NativePlan(engine,guarded)
  plan.fromGraph(graph)
  process.env.DAYDREAM_CANVAS_API='0'
  assert.match((await plan.panel('plan.preview',{})).text,/DIRECT_SCOPE_DENIED/)
  process.env.DAYDREAM_CANVAS_API='1'
  const consent=await plan.panel('plan.preview',{})
  assert.match(consent.text,/\$5\.000000000/,consent.text.slice(0,200))
  assert.ok(consent.actions.some(a=>a.id==='plan.start'))
  assert.equal(sent.length,0)
  const started=await plan.panel('plan.start',{})
  const {runId}=started
  assert.ok(runId,started.text.slice(0,200))
  const current=()=>store.get(runId)
  const wait=async(previous='')=>{
    await t.waitFor(()=>{const r=current();assert.ok(r.state==='waiting_tool_approval'&&r.tool?.id!==previous||
      !engine.slots.has(runId))},{timeout:12_000,interval:25})
    const r=current()
    assert.equal(r.tool?.command[0],'paid.node',r.state+' '+r.reason)
    return r
  }
  const run=await wait()
  assert.equal(sent.length,0)
  const ask=await plan.payment(run)
  assert.match(ask.text,/api\.openai\.com/)
  assert.match(ask.text,/fixture-model/)
  assert.match(ask.text,/x\.mjs/)
  assert.match(ask.text,/\$0\.003072000/)
  assert.ok(!ask.text.includes(config.AC_OPENAI_API_KEY))
  assert.ok(ask.fields?.every(f=>f.value==='no'))
  assert.ok(!formFrame(1,ask).includes(pack(config.AC_OPENAI_API_KEY)))
  const both={rights:'yes',billing:'yes'}
  assert.match((await plan.panel('plan.payConfirm',{rights:'yes'})).text,/DIRECT_CONSENT_REQUIRED/)
  await assert.rejects(plan.panel('plan.payConfirm',both),/NATIVE_FORM_EXPIRED/)
  await plan.payment(run)
  plan.cancel()
  await assert.rejects(plan.panel('plan.payConfirm',both),/NATIVE_FORM_EXPIRED/)
  await plan.payment(run)
  changed=true
  assert.match((await plan.panel('plan.payConfirm',both)).text,/STALE_DECISION/)
  changed=false
  assert.equal(approvals,0)
  assert.equal(sent.length,0)
  await plan.payment(run)
  const accepted=await plan.panel('plan.payConfirm',both)
  assert.equal(accepted.runId,runId,accepted.text)
  await assert.rejects(plan.panel('plan.payConfirm',both),/NATIVE_FORM_EXPIRED/)
  const next=await wait(run.tool!.id)
  assert.equal(sent.length,1)
  assert.equal(approvals,1)
  await assert.rejects(plan.payment(run),/STALE_DECISION/)
  const again=await plan.payment(next)
  assert.ok(again.fields?.every(f=>f.value==='no'))
  assert.equal((await plan.panel('plan.payDeny',{})).runId,runId)
  assert.equal(approvals,2)
  // A sibling reviewer may independently request consent. The fixture
  // teardown cancels the run without authorizing any further turn.
  assert.equal(sent.length,1)
})

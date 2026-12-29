import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {copyFile,mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {NativeCanvas} from '../daemon/native-canvas.ts'
import {NativePlan} from '../daemon/native-plan.ts'
import {nativeApi} from '../daemon/native-api.ts'
import {actionOf,pack,formFrame,type Panel,type Values} from '../daemon/native-panel.ts'
import {createServer} from '../daemon/server.ts'
import {Store} from '../daemon/store.ts'
import {Engine} from '../daemon/engine.ts'
import {type Run} from '../shared/contracts.ts'

test('M4 Windows transition loader accepts path casing and rejects changed images or malformed pins',
  {skip:process.platform!=='win32'||process.arch!=='x64'},async t=>{
  const root=await mkdtemp(join(import.meta.dirname,'m4-native-case-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  for(const folder of ['daemon','shared','dist'])await mkdir(join(root,folder))
  await copyFile(join(import.meta.dirname,'../daemon/native-pipe.ts'),join(root,'daemon/native-pipe.ts'))
  await writeFile(join(root,'shared/contracts.ts'),'export class Problem extends Error {constructor(status,text){super(text)}}')
  const path=join(root,'dist','DayDream-Native-windows-x64.exe')
  const content='non-executable fixture'
  await writeFile(path,content)
  await writeFile(path+'.sha256',createHash('sha256').update(content).digest('hex'))
  const {localBinary}=await import(pathToFileURL(join(root.toUpperCase(),'daemon/native-pipe.ts')).href)
  assert.equal(localBinary().toLowerCase(),path.toLowerCase())
  await writeFile(path,'wrong')
  assert.throws(localBinary,/NATIVE_VIEW_UNAVAILABLE/)
  await writeFile(path,content)
  await writeFile(path+'.sha256','not a digest')
  assert.throws(localBinary,/NATIVE_VIEW_UNAVAILABLE/)
})

async function fixture(t:TestContext){
  const root=await mkdtemp(join(import.meta.dirname,'m4-canvas-'))
  const [dir,home,registry]=['work','home','registry'].map(d=>join(root,d))
  for(const path of [dir,home,registry])await mkdir(path)
  await writeFile(join(dir,'x.mjs'),'export const x = 1\n')
  await writeFile(join(dir,'x.test.mjs'),"import test from 'node:test'\ntest('example',()=>{})\n")
  const store=new Store(home)
  const calls:string[]=[]
  const engine=new Engine(store,home,async r=>{
    calls.push(r.task??'unknown')
    if(r.task==='plan')return {summary:'Check x.mjs.',edits:[]}
    if(r.task==='review')return {summary:'Reviewed the selected file.',edits:[],verdict:'approved',findings:[],
      reviewedPaths:r.files.map(f=>f.path),targetHash:r.targetHash}
    throw Error('UNEXPECTED_DISPATCH')
  },registry)
  const app=createServer(engine,'test',()=>assert.fail())
  t.after(async()=>{await engine.stop();await app.close();engine.close();store.close();await rm(root,{recursive:true,force:true})})
  const c=new NativeCanvas(engine,nativeApi(app,'test'))
  let p=await c.panel('canvas.home',{})
  const graph=()=>c.view()!.graph
  const index=(id:string)=>graph().nodes.findIndex(n=>n.id===id)
  function update(panel:Panel){
    p=panel
    assert.notEqual(p.title,'캔버스 작업 확인',p.text)
    assert.ok(formFrame(1,p).startsWith('FORM\t1\t'))
    return p
  }
  async function step(a:string,v:Values={},r?:Run){
    const i=p.actions.findIndex(b=>b.id==='canvas.'+a)
    assert.ok(i!==-1,p.title+' → '+a+' / '+p.text.slice(0,300))
    for(const k of Object.keys(v))assert.ok(p.fields?.some(f=>f.key===k),k)
    const event=actionOf(p,[String(i),...(p.fields??[]).map(f=>pack(v[f.key]??f.value))])
    return update(await c.panel(event.action,event.values,r))
  }
  const gesture=async(kind:string,id='',x=0,y=0,other='')=>
    update(await c.gesture({kind,index:id?index(id):0,x,y,other:other?index(other):0}))
  async function create(template:string,files='x.mjs'){
    update(await c.panel('canvas.home',{}))
    await step('options')
    await step('new')
    return step('create',{template,dir,goal:'Review this function.',files,tests:'x.test.mjs'})
  }
  return {dir,c,step,gesture,create,graph,engine,store,calls}
}

test('M4 native editor pairs typed ports, moves groups and undoes clone/delete changes',async t=>{
  const {c,step,gesture,create,graph}=await fixture(t)
  await create('plan-and-code')
  const original=structuredClone(graph())
  await step('wire')
  await step('unlink',{edge:'0'})
  const pair=await gesture('connect','input',0,0,'plan')
  assert.equal(pair.fields![0].value,'input.request>plan.request')
  await step('connect')
  assert.deepEqual(graph().edges.at(-1),original.edges[0])
  await gesture('toggle','fix')
  assert.deepEqual(c.view()?.selected,['plan','fix'])
  await gesture('move','plan',15,5)
  for(const id of ['plan','fix'])assert.equal(graph().nodes.find(n=>n.id===id)!.x,original.nodes.find(n=>n.id===id)!.x+15)
  await step('select')
  assert.match((await step('diff')).text,/plan\.request/)
  await gesture('clone')
  assert.equal(graph().nodes.length,original.nodes.length+2)
  assert.equal(graph().edges.length,original.edges.length+1)
  await gesture('delete')
  assert.equal(graph().nodes.length,original.nodes.length)
  await gesture('undo')
  assert.equal(graph().nodes.length,original.nodes.length+2)
  await gesture('redo')
  assert.equal(graph().nodes.length,original.nodes.length)
  await gesture('align')
  await gesture('pick','plan')
  await step('run')
  const subset=await step('output')
  assert.equal(subset.planGraph?.stopAt,'plan',subset.text)
  assert.equal(subset.planGraph?.scope,'read_only')
  assert.equal(graph().scope,original.scope)
  const add=await gesture('add')
  for(const kind of add.fields![0].choices!.map(o=>o.value)){
    await gesture('add')
    const p=await step('insertNode',{kind})
    assert.equal(graph().nodes.at(-1)?.kind,kind)
    await step('update',{label:'changed '+kind})
    assert.equal(graph().nodes.at(-1)?.label,'changed '+kind,p.title)
    await gesture('undo')
    await gesture('undo')
  }
})

test('M4 branch and retry settings, swarm insertion and workload distribution',async t=>{
  const {c,step,gesture,create,graph}=await fixture(t)
  await create('branch')
  await gesture('edit','route')
  await step('update',{value:'production'})
  assert.equal(graph().nodes.find(n=>n.id==='route')?.config.value,'production')
  await create('retry')
  await gesture('edit','repair')
  await step('update',{limit:'2'})
  assert.equal(graph().nodes.find(n=>n.id==='repair')?.config.limit,2)
  await create('swarm','x.mjs\ny.mjs')
  await step('team')
  await step('team.child')
  await step('team.attach',{role:'plan',provider:'ollama',model:'gemma4:12b'})
  assert.equal(graph().nodes.find(n=>n.id===c.view()!.selected[0])?.config.role,'plan')
  await create('plan-and-code','x.mjs\ny.mjs')
  await step('team')
  await step('team.split')
  await step('team.distribute',{groups:'1,2'})
  assert.equal(c.view()?.selected.length,2)
  await create('group-race')
  await gesture('pick','blueCode')
  await gesture('toggle','blueTests')
  await step('team')
  await step('team.group')
  await step('team.bind',{group:'north',attempts:'2'})
  assert.equal(graph().nodes.filter(n=>n.config.groupId==='north'&&n.config.groupAttempts===2).length,2)
})

test('M4 saves and compares versions, pins fragments and imports portable recipes without grants',async t=>{
  const {dir,step,gesture,create,graph}=await fixture(t)
  await create('local-to-review')
  await gesture('save')
  await step('storeCopy',{name:'First'})
  await gesture('save')
  await step('store',{name:'Second'})
  await step('library')
  await step('saved')
  await step('versions')
  assert.match((await step('versionDiff')).title,/First.*Second/)
  await step('home')
  await gesture('pick','plan')
  await gesture('toggle','review')
  await step('library')
  await step('subflows')
  await step('group',{name:'Plan and review'})
  assert.equal(graph().fragments?.length,1)
  await step('library')
  await step('subflows')
  await step('detach')
  await step('unpin')
  assert.equal(graph().fragments?.length,0)
  await gesture('delete')
  await step('library')
  await step('subflows')
  await step('insert')
  assert.equal(graph().fragments?.length,1)
  await create('plan-and-code')
  await step('library')
  await step('portable')
  const {text:json}=await step('export')
  assert.ok(!json.includes(JSON.stringify(dir).slice(1,-1)))
  await step('library')
  await step('portable')
  await step('import',{json})
  assert.ok(!graph().nodes.some(n=>n.kind==='Apply'||n.kind==='Approval'))
})

test('M4 editor passes consent, comparison and reset to NativePlan with mocked dispatch',async t=>{
  const {dir,step,gesture,create,graph,engine,store,calls}=await fixture(t)
  await create('local-to-review')
  await step('run')
  const p=await step('full')
  const plan=new NativePlan(engine)
  plan.fromGraph(p.planGraph!)
  p.planGraph!.name='Detached'
  assert.notEqual(graph().name,p.planGraph!.name)
  const consent=await plan.panel('plan.preview',{})
  assert.ok(consent.actions.find(a=>a.id==='plan.start')?.confirm,consent.text)
  assert.equal(calls.length,0)
  const {runId}=await plan.panel('plan.start',{})
  assert.ok(runId)
  await engine.slots.get(runId)?.done
  const original=store.get(runId)!
  assert.equal(original.state,'report_ready',original.reason)
  assert.equal(calls.length,3)
  await step('home')
  await step('library',{},original)
  await step('current',{},original)
  await gesture('pick','review')
  await step('run')
  const fork=await step('compare')
  assert.equal(fork.planRerun?.parentId,original.id)
  plan.fromGraph(fork.planGraph!,fork.planRerun)
  const compare=await plan.panel('plan.preview',{})
  assert.match(compare.text,/독립 비교/)
  assert.match(compare.text,/재사용/)
  const project=plan.fromProject(dir,['x.mjs','x.test.mjs','x.mjs'])
  assert.equal(project.fields?.find(f=>f.key==='files')?.value,'x.mjs')
  assert.equal(project.fields?.find(f=>f.key==='tests')?.value,'x.test.mjs')
  await assert.rejects(plan.panel('plan.start',{}),/NATIVE_FORM_EXPIRED/)
  assert.equal(store.list().length,1)
})

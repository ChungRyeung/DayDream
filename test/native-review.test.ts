// Isolated review panels against the production team engine, checker, journal,
// backups and recovery. The provider returns deterministic, local edits only.
import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {randomUUID} from 'node:crypto'
import {createRequire} from 'node:module'
import {basename,dirname,join} from 'node:path'
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {active} from '../shared/contracts.ts'
import {flowInput} from '../shared/flow.ts'
import {template} from '../web/graph.js'
import {Engine} from '../daemon/engine.ts'
import {Store} from '../daemon/store.ts'
import {planCanvas,launchCanvas} from '../daemon/flow-plan.ts'
import {registerPc} from '../daemon/pc-controls.ts'
import {NativeReview,reviewPages} from '../daemon/native-review.ts'
import {actionOf,formFrame,pack} from '../daemon/native-panel.ts'
import {reviewActions} from '../daemon/review-actions.ts'
import {registerStudio} from '../daemon/studio.ts'
import {launchWorkbench} from '../daemon/native-launch.ts'

const Fastify=createRequire(new URL('../daemon/package.json',import.meta.url))('fastify') as
  () => Parameters<typeof registerPc>[0]
const original='export const sum = (x,y) => x - y\n'
const fixed='export const sum = (x,y) => x + y\n'
const tests="import {sum} from './sum.mjs'\nimport test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('sum',()=>assert.equal(sum(1,2),3))\n"
const extra=tests+"test('zero',()=>assert.equal(sum(0,4),4))\n"

async function fixture(t:TestContext,blocked=false) {
  const root=await mkdtemp(join(import.meta.dirname,'m3-review-'))
  const [dir,home,registry]=['work','state','locks'].map(s=>join(root,s))
  for(const folder of [dir,home,registry]) await mkdir(folder)
  const names=['sum.mjs','sum.test.mjs']
  const disk=()=>Promise.all(names.map(name=>readFile(join(dir,name),'utf8')))
  await writeFile(join(dir,names[0]),original)
  await writeFile(join(dir,names[1]),tests)
  const store=new Store(home)
  const engine=new Engine(store,home,async req=>{
    if(req.task==='plan')return {summary:'Use addition.',edits:[]}
    if(req.task==='review')return {summary:'Checked the sum implementation and both tests.',edits:[],verdict:blocked?'changes_requested':'approved',
      targetHash:req.targetHash,reviewedPaths:req.files.map(x=>x.path),findings:[]}
    const spec=req.readOnly?.includes('sum.mjs')
    return {summary:'sum',edits:[spec ? {path:names[1],content:extra}:{path:names[0],content:fixed}]}
  },registry)
  const app=Fastify()
  registerPc(app,engine,randomUUID(),()=>assert.fail(),()=>assert.fail())
  t.after(async()=>{
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    assert.equal(dirname(root),import.meta.dirname)
    await rm(root,{recursive:true,force:true})
  })
  const graph=template('fix-and-test',{dir,files:[names[0]],tests:[names[1]],goal:'Use addition.'})
  graph.nodes.find(n=>n.id==='input')!.config.targets=['sum']
  const body=flowInput.parse({graph})
  const plan=await planCanvas(engine,body)
  const {id}=launchCanvas(engine,randomUUID(),{...body,planHash:plan.summary.planHash,allowSend:true},plan)
  const current=()=>store.get(id)
  async function finish() {
    await t.waitFor(()=>{
      const r=current()
      if(r.state==='waiting_tool_approval' && r.tool && !r.tool.outcome) {
        assert.notEqual(r.tool.command[0],'paid.node')
        store.claim(randomUUID(),'decide',r.tool.id,{fingerprint:r.tool.fingerprint},()=>
          engine.decide(r.tool!.id,r.stateVersion,r.tool!.fingerprint,'allow_once'))
        engine.signalDecision(id,'allow_once')
      }
      assert.ok(!active.includes(r.state) && !engine.slots.has(id), r.phase)
    },{timeout:35000,interval:35})
    const r=current()
    assert.equal(r.state,blocked?'review_blocked':'waiting_approval',r.phase+' '+r.reason)
    return r
  }
  await finish()
  const view=new NativeReview(engine)
  const send=async(name='review',values:Record<string,string>={})=>{
    const p=await view.panel(id,name==='review'?name:'review.'+name,values)
    assert.ok(formFrame(1,p).startsWith('FORM\t'))
    return p
  }
  return {engine,store,view,send,finish,current,disk,id,dir,app,home}
}

if(process.platform==='win32'&&process.env.DD_NATIVE_M3==='1'){
  test('M3 real Win32 review, approval, apply and Undo restore both isolated files',async t=>{
    const f=await fixture(t)
    const root=dirname(f.dir)
    assert.equal(dirname(root),import.meta.dirname)
    assert.match(basename(root),/^m3-review-[A-Za-z0-9]{6}$/)
    const run=f.current(),hash=run.review!.reviewHash
    assert.equal(run.input.dir,f.dir)
    assert.deepEqual(await f.disk(),[original,tests])
    const never=async()=>assert.fail('Unexpected terminal launch')
    const factory=registerStudio(f.app,f.home,{spec:never,open:never},f.engine)
    const native=await launchWorkbench(f.engine,factory())
    const click=async(phase:'review'|'undo')=>{
      assert.ok(!native.closed&&native.processId)
      await promisify(execFile)('pwsh.exe',['-NoProfile','-NonInteractive','-File',
        join(import.meta.dirname,'../migration/m3/smoke.ps1'),'-ChildId',String(native.processId),'-Mode',phase,
        '-Fixture',basename(root),'-Run',f.id,'-ReviewHash',hash],{windowsHide:true,timeout:28000})
        .catch(e=>{
          const state=f.current()
          t.diagnostic([phase,state.state,state.phase,state.reason,'closed='+native.closed,
            state.receiptId&&f.engine.writer.receipt(state.receiptId).state].filter(Boolean).join(' '))
          throw e
        })
    }
    try {
      await click('review')
      assert.deepEqual(await f.disk(),[fixed,extra])
      const receipt=f.engine.writer.receipt(f.current().receiptId!)
      assert.equal(receipt.state,'applied')
      assert.equal(receipt.reviewHash,hash)
      assert.ok(receipt.backupHash)
      await click('undo')
      assert.deepEqual(await f.disk(),[original,tests])
      assert.equal(f.engine.writer.receipt(receipt.id).state,'undone')
      assert.equal(f.store.keys('receipt').length,1)
    }finally{native.close()}
  })
}

test('one explicit final approval, two real files, one receipt, post-check and complete Undo', async t=>{
  const f=await fixture(t)
  const p=await f.send()
  assert.match(p.text,/최종 검사  ·  passed/)
  assert.match(p.text,/필수  review  approved/)
  assert.ok(p.text.includes(f.store.patch(f.id)))
  assert.ok(p.text.includes(f.current().review!.reviewHash))
  const idx=p.actions.findIndex(a=>a.id==='review.approve')
  assert.ok(idx>=0)
  const request=actionOf(p,[String(idx),...(p.fields??[]).map(x=>pack(x.key==='postTest'?'yes':x.value))])
  const confirm=await f.view.panel(f.id,request.action,request.values)
  assert.ok(confirm.actions.find(a=>a.id==='review.apply')?.confirm)
  assert.deepEqual(await f.disk(),[original,tests])
  const other=new NativeReview(f.engine)
  await other.panel(f.id,'review',{})
  await other.panel(f.id,'review.approve',{})
  const ready=f.current(), rev=ready.review!
  const result=await f.send('apply')
  assert.match(result.text,/applied/)
  const receipt=f.engine.writer.receipt(f.current().receiptId!)
  assert.equal(receipt.postTest,'passed')
  assert.ok(receipt.backupHash)
  assert.equal(receipt.approvalGeneration,rev.generation)
  assert.deepEqual(await f.disk(),[fixed,extra])
  await assert.rejects(other.panel(f.id,'review.apply',{}),/STALE_APPROVAL/)
  const history=await f.send('history')
  assert.ok(history.text.includes(rev.reviewHash))
  assert.ok(!history.actions.some(a=>a.id==='review.apply'))
  await f.send()
  const linked=await reviewActions(f.engine).apply(f.id,{
    reviewHash:rev.reviewHash,generation:rev.generation,stateVersion:ready.stateVersion,postTest:true},randomUUID())
  assert.equal(linked.id,receipt.id)
  assert.equal(f.store.keys('receipt').length,1)
  assert.ok((await f.send('undoPreview')).actions.find(a=>a.id==='review.undo')?.confirm)
  assert.deepEqual(await f.disk(),[fixed,extra])
  assert.match((await f.send('undo')).text,/undone/)
  assert.deepEqual(await f.disk(),[original,tests])
  await assert.rejects(f.send('undo'),/STALE_APPROVAL/)
})

test('a different selection, navigation, withdrawn rejection and re-preparation invalidate old grants',async t=>{
  const f=await fixture(t)
  await assert.rejects(f.send('apply'),/STALE_APPROVAL/)
  await f.send()
  await assert.rejects(f.send('approve',{candidate:'other'}),/INVALID_INPUT/)
  await f.send()
  await f.send('approve')
  f.view.reset()
  await assert.rejects(f.send('apply'),/STALE_APPROVAL/)
  const first=f.current().review!
  await f.send()
  const rejected=await f.send('reject')
  assert.match(rejected.text,/반려 철회 기한/)
  assert.equal(f.current().state,'reject_pending')
  await f.send('withdraw')
  assert.equal(f.current().state,'waiting_approval')
  await f.send('candidate')
  const selection=await f.send('preview')
  assert.ok(selection.actions.find(a=>a.id==='review.prepare')?.confirm)
  assert.match(selection.text,/sum\.test\.mjs/)
  await f.send('prepare')
  const next=await f.finish()
  assert.ok(next.review!.generation>first.generation)
  assert.notEqual(next.review!.reviewHash,first.reviewHash)
  await f.send()
  await f.send('approve')
  await writeFile(join(f.dir,'sum.mjs'),original+'// changed elsewhere\n')
  await assert.rejects(f.send('apply'),/STALE_INPUT|STALE_APPROVAL|DISK_CHANGED|REPOSITORY_CHANGED|ORIGIN_CHANGED/)
  assert.equal((await f.disk())[1],tests)
  assert.equal((await f.send()).actions.some(a=>a.id==='review.approve'),false)
})

test('required review veto is visible and never offers apply',async t=>{
  const f=await fixture(t,true)
  const panel=await f.send()
  assert.match(panel.text,/changes_requested/)
  assert.ok(!panel.actions.some(a=>a.id==='review.approve'))
  await assert.rejects(f.send('apply'),/STALE_APPROVAL/)
  assert.deepEqual(await f.disk(),[original,tests])
})

test('interrupted write keeps the observation-bound recovery and verifies rollback from real backup',async t=>{
  const f=await fixture(t)
  f.engine.writer.boundary=phase=>{
    if(phase==='effect_confirmed'){
      f.engine.writer.boundary=undefined
      throw Error('EFFECT_UNCONFIRMED')
    }
  }
  await f.send()
  await f.send('approve',{postTest:'no'})
  const failed=await f.send('apply')
  assert.match(failed.text,/partial/)
  const inspect=await f.send('inspect')
  assert.ok(inspect.actions.find(a=>a.id==='review.recover')?.confirm)
  await f.send('keepPreview')
  await assert.rejects(f.send('keep',{token:'wrong'}),/STALE_OBSERVATION/)
  await f.send()
  await f.send('inspect')
  assert.match((await f.send('recover')).text,/failed_rolled_back/)
  assert.deepEqual(await f.disk(),[original,tests])
})

test('paginated final text retains Unicode, empty lines and one unusually long line',()=>{
  const text='가'.repeat(29_999)+'😀'+'한'.repeat(140_000)+'\n\nlast line\n'
  const parts=reviewPages(text)
  assert.ok(parts.length>2)
  assert.ok(parts.every(x=>Buffer.byteLength(x)<96*1024 && x.isWellFormed()))
  assert.equal(parts.join(''),text)
  assert.deepEqual(reviewPages('A\r\nB\r\n'),['A\nB\n'])
})

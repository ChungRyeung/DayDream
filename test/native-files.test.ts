import assert from 'node:assert/strict'
import {test,type TestContext} from 'node:test'
import {join} from 'node:path'
import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises'
import {mobileFixture,original} from './fixtures/mobile.ts'
import {NativeFiles} from '../daemon/native-files.ts'
import {nativeApi} from '../daemon/native-api.ts'
import {formFrame,type Values} from '../daemon/native-panel.ts'

async function desk(t:TestContext){
  const f=await mobileFixture()
  t.after(f.close)
  const d=new NativeFiles(nativeApi(f.pc,'local-test'))
  const panel=async(action:string,v:Values={})=>{
    const p=await d.panel('files.'+action,v)
    formFrame(1,p)
    return p
  }
  // PC file operations intentionally refuse the program directory and profile.
  const parent=await mkdtemp(join(import.meta.dirname,'..','..','dd-m4-files-'))
  t.after(()=>rm(parent,{recursive:true,force:true}))
  const root=join(parent,'project')
  await mkdir(root)
  if(process.env.DAYDREAM_M7==='1')process.env.DAYDREAM_M6_ROOT=parent
  await writeFile(join(root,'total.mjs'),original)
  return {panel,root,read:(name:string)=>readFile(join(root,name))}
}

test('M4 PC file changes need a fresh preview, never repeat, and support receipt Undo',async t=>{
  const {panel,root,read}=await desk(t)
  for(const act of ['home','records','groups','backups','writes','out','lifecycle','new'])await panel(act)
  const input={root,kind:'move',from:'total.mjs',to:'moved.mjs'}
  const p=await panel('one',input)
  assert.ok(p.actions.find(b=>b.id==='files.accept')?.confirm)
  assert.equal((await read(input.from)).toString(),original)
  await panel('home')
  await assert.rejects(panel('accept'),/NATIVE_FORM_EXPIRED/)
  await panel('one',input)
  await panel('accept')
  await assert.rejects(panel('accept'),/NATIVE_FORM_EXPIRED/)
  assert.equal((await read(input.to)).toString(),original)
  const files=await panel('records')
  const id=files.fields![0].value
  const detail=await panel('detail',{id})
  assert.ok(detail.actions.some(b=>b.id==='files.file.undo'))
  await panel('file.undo')
  await panel('accept')
  assert.equal((await read(input.from)).toString(),original)
  await assert.rejects(read(input.to),{code:'ENOENT'})
})
test('M4 PC applies and reverses a scoped move and binary replacement together',async t=>{
  const {panel,root,read}=await desk(t)
  const bytes=await readFile(join(import.meta.dirname,'..','web','mobile','icon-192.png'))
  await writeFile(join(root,'src.png'),bytes)
  await panel('new')
  await panel('add',{root,kind:'move',from:'total.mjs',to:'after.mjs'})
  await panel('add',{root,kind:'binary',from:'src.png',to:'dst.png'})
  await panel('batch',{root})
  await panel('accept')
  assert.deepEqual(await read('dst.png'),bytes)
  assert.equal((await read('after.mjs')).toString(),original)
  const g=await panel('groups')
  await panel('gdetail',{id:g.fields![0].value})
  await panel('group.undo')
  await panel('accept')
  await assert.rejects(read('dst.png'),{code:'ENOENT'})
  assert.equal((await read('total.mjs')).toString(),original)
})

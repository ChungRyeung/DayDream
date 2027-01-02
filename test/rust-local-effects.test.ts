import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { preflight,probeRestoration,readDisk,readAsset,relocate,replaceAsset,replaceDisk,replaceHandoff } from '../daemon/effects.ts'
import { m6, m7 } from '../daemon/rust-host.ts'
import type { Store } from '../daemon/store.ts'

const built=['Owner','Job','Engine'].every(k=>existsSync(new URL('../dist/DayDream-'+k+'-windows-x64.exe',import.meta.url)))
const disabled=!m6||process.platform!=='win32'||!built
test('M6 rejects public writes, restore and move before guard or target access',{skip:!m6||m7},async()=>{
  const file={path:'a.js',content:'same',identity:'arbitrary'}
  const guard=async()=>assert.fail('no write guard')
  const intent=()=>assert.fail('no publication')
  const denied=/M6_ORIGINAL_DISABLED/
  await assert.rejects(replaceDisk('handoff',file,'different',guard,intent),denied)
  await assert.rejects(replaceDisk('handoff',file,null,guard,intent),denied)
  await assert.rejects(replaceAsset('handoff',file,'AA==',guard,intent),denied)
  await assert.rejects(probeRestoration('handoff',[file]),denied)
  await assert.rejects(relocate('handoff','a','b',{},[],guard),denied)
})
test('M6 NTFS preflight captures metadata without writes and rejects stale evidence',{skip:disabled},async t=>{
  const temp=await mkdtemp(join(import.meta.dirname,'m6-preflight-'))
  t.after(()=>rm(temp,{recursive:true,force:true}))
  const file='입력 값.js',target=join(temp,file)
  await writeFile(target,'const v=1\n')
  const text=await readDisk(temp,file),missing=await readDisk(temp,'missing.ts')
  const [observed,absent]=await preflight(temp,[text,missing])
  assert.equal(absent.attributes,null)
  assert.equal(existsSync(join(temp,missing.path)),false)
  assert.match(observed.attributes!.securityHash,/^[a-f0-9]{64}$/)
  assert.deepEqual(await preflight(temp,[observed]),[observed])
  await assert.rejects(preflight(temp,[{...observed,attributes:{...observed.attributes!,flags:0}}]),{code:'DISK_CHANGED'})
  await writeFile(target,'const v=2\n')
  await assert.rejects(preflight(temp,[observed]),{code:'DISK_CHANGED'})
  await writeFile(target,Buffer.alloc(140000,0xA5))
  const asset=await readAsset(temp,file)
  assert.equal((await preflight(temp,[asset],true))[0].identity,asset.identity)
  await assert.rejects(preflight(temp,[asset]),{code:'UNSAFE_FILE_ATTRIBUTES'})
})
test('M6 permits only an existing file in a live private manual handoff',{skip:disabled},async t=>{
  const dir=await mkdtemp(join(import.meta.dirname,'m6-handoff-')),attemptId=randomUUID(),name='demo.ts'
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const root=join(dir,'project'),copy=join(dir,'attempts',attemptId,'handoff')
  await mkdir(root)
  await mkdir(copy,{recursive:true})
  for(const base of [root,copy])await writeFile(join(base,name),'one\n')
  let project=root
  const store={dir,find:()=>undefined,get:()=>({attemptId,state:'waiting_handoff',
    input:{dir:project,provider:'manual',files:[name]}})} as unknown as Store
  const guard=async()=>{}
  const before=await readDisk(copy,name)
  project=copy
  await assert.rejects(replaceHandoff(store,'a',before,'two\n',guard),{code:'UNSAFE_PATH'})
  project=root
  await replaceHandoff(store,'a',before,'two\n',guard)
  assert.equal(await readFile(join(copy,name),'utf8'),'two\n')
  assert.equal(await readFile(join(root,name),'utf8'),'one\n')
})

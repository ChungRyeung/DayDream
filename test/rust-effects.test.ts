import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  preflight, probeRestoration, readAsset, readDisk, relocate, replaceAsset, replaceDisk, type MoveItem,
} from '../daemon/effects.ts'
import { executionBinary, m7 } from '../daemon/rust-host.ts'
import { runManaged } from '../daemon/runner.ts'

const built=['Owner','Job','Engine','Effects'].every(k=>existsSync(new URL('../dist/DayDream-'+k+'-windows-x64.exe',import.meta.url)))
const windows={skip:process.platform!=='win32'||!m7||!built}
const noop=async()=>{}
async function id(path:string){
  const s=await lstat(path,{bigint:true})
  return s.dev+':'+s.ino
}
async function fixture(t:TestContext){
  const temp=await mkdtemp(join(import.meta.dirname,'m7-effects-'))
  const root=join(temp,'work'),prev=process.env.DAYDREAM_M6_ROOT
  process.env.DAYDREAM_M6_ROOT=temp
  t.after(async()=>{
    if(prev===undefined)delete process.env.DAYDREAM_M6_ROOT
    else process.env.DAYDREAM_M6_ROOT=prev
    await rm(temp,{recursive:true,force:true})
  })
  await mkdir(root)
  return {temp,root}
}
test('M7 NTFS asset transaction and undo preserve bytes, timestamps and security',{...windows},async t=>{
  const {root}=await fixture(t)
  const name='이전 영상.dat',path=join(root,name)
  const original=Buffer.from([0,1,0x9a,0xff]),updated=Buffer.alloc(180000,0x84)
  await writeFile(path,original)
  await utimes(path,946684800,946684800)
  const [before]=await preflight(root,[await readAsset(root,name)],true)
  await probeRestoration(root,[before])
  await assert.rejects(replaceAsset(root,before,updated.toString('base64'),noop,()=>{throw Error('intent')}),/intent/)
  assert.deepEqual(await readFile(path),original)
  const written=await replaceAsset(root,before,updated.toString('base64'),noop,()=>{})
  assert.deepEqual(await readFile(path),updated)
  const restored=await replaceAsset(root,written,before.content,noop,()=>{},before.attributes)
  assert.deepEqual(restored.attributes,before.attributes)
  assert.deepEqual(await readFile(path),original)
  assert.deepEqual(await readdir(root),[name])
})
test('M7 exact directory moves reject added members and occupied targets, then reverse',windows,async t=>{
  const {root}=await fixture(t)
  const from='시작 폴더',to='도착 폴더',file='코드.ts',extra=join(root,from,'extra.ts')
  await mkdir(join(root,from))
  await writeFile(join(root,from,file),'const answer=42\n')
  const [member]=await preflight(root,[await readAsset(root,from+'/'+file)],true)
  const pid=await id(root)
  const parents={[from]:pid,[to]:pid}
  const items:MoveItem[]=[
    {suffix:'',type:'D',identity:await id(join(root,from)),bytes:0},
    {suffix:'/'+file,type:'F',identity:member.identity.split(':').slice(2).join(':'),attributes:member.attributes,bytes:16},
  ]
  await relocate(root,from,to,parents,items)
  assert.ok(items[0].directoryMetadata)
  await writeFile(extra,'unapproved')
  await assert.rejects(relocate(root,from,to,parents,items,noop),/DISK_CHANGED/)
  await unlink(extra)
  await writeFile(join(root,to),'existing')
  await assert.rejects(relocate(root,from,to,parents,items,noop),/DISK_CHANGED/)
  assert.equal(await readFile(join(root,to),'utf8'),'existing')
  await unlink(join(root,to))
  await relocate(root,from,to,parents,items,noop)
  assert.equal(await id(join(root,to)),items[0].identity)
  await relocate(root,to,from,parents,items,noop)
  assert.equal(await readFile(join(root,from,file),'utf8'),'const answer=42\n')
})
test('M7 rejects an out-of-scope project, malformed command and prequeued COMMIT',windows,async t=>{
  const {root,temp}=await fixture(t)
  const name='safe.ts'
  const source=await readDisk(root,name)
  await assert.rejects(replaceDisk(temp,source,'bad',noop,()=>{}),/M6_PROJECT_REQUIRED|M7_PROJECT_REQUIRED/)
  const helper=executionBinary('Effects')!
  const send=(path:string,mode:string)=>runManaged(helper,[mode],{
    cwd:dirname(helper),env:{SystemRoot:process.env.SystemRoot,DAYDREAM_M7:'1',DAYDREAM_EFFECT_ROOT:root},
    input:[path,source.identity,'YQ==','-','-','COMMIT',''].join('\n'),timeoutMs:5000,
  })
  assert.equal((await send(join(temp,name),'--text')).code,34)
  assert.equal((await send(join(root,name),'--unknown')).code,34)
  const transcript=await send(join(root,name),'--text')
  assert.equal(transcript.code,37)
  assert.match(transcript.stdout,/\|[a-f0-9]{32}\s*$/)
  assert.deepEqual(await readdir(root),[])
})

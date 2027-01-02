import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execution, inEngine, m6 } from '../daemon/rust-host.ts'
import { gitPlumbing, writeCopy } from '../daemon/workspace.ts'

const options = {skip: !m6 || process.platform !== 'win32'}
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(import.meta.dirname,'dd-private-copy-'))
  t.after(async()=>rm(root,{recursive:true,force:true}))
  return root
}

test('M6 independent, private and borrowed policies agree on 48 eligibility combinations', options, async()=>{
  for (const preference of ['auto','independent','private']) for (let mask = 0; mask < 16; mask++) {
    const request = {preference, private:!!(mask&1), head:!!(mask&2), attributes:!!(mask&4), borrow:!!(mask&8)}
    const linked = request.private && request.head && !request.attributes && preference !== 'independent'
    const result = execution('workspace',request)
    if (preference === 'private' && !linked) await assert.rejects(result, /UNSUPPORTED_WORKTREE/)
    else assert.equal(await result, !linked ? 'independent' : request.borrow ? 'borrow' : 'private')
  }
})

test('M6 staged selection checks aliases, private files, controls and namespace before allocation', options, async t=>{
  const parent = await fixture(t)
  const dir = join(parent,'a')
  for (const path of ['../outside','.env','.git/hooks/init','code/a.txt:alternate','NUL']) {
    await assert.rejects(writeCopy(dir,[{path,content:'safe'}]),/UNSAFE_PATH|SECRET_DETECTED/)
  }
  await assert.rejects(writeCopy(dir,[{path:'가',content:'one'},{path:'가',content:'two'}]),/DUPLICATE_PATH/)
  await assert.rejects(writeCopy(dir,[{path:'bad',content:'\0'}]),/INVALID_TEXT/)
  await assert.rejects(execution('copy',{parent,allocation:randomUUID(),files:[{path:'../other',content:''}]}),/UNSAFE_PATH/)
  await assert.rejects(execution('copy',{parent,allocation:'../outside',files:[]}),/UNSAFE_PATH/)
  assert.deepEqual(await readdir(parent),[])
  const files = Array.from({length:16},(_,i)=>({path:'한글 폴더/'+i+'.txt',content:'x'.repeat(131072)}))
  await writeCopy(dir,files)
  assert.deepEqual(await readdir(parent),['a'])
  assert.equal((await readFile(join(dir,files[15].path))).length,131072)
  await assert.rejects(writeCopy(dir,[]),/EEXIST/)
  assert.deepEqual(await readdir(parent),['a'])
})

test('M6 cancelled run cannot publish a new slot or reuse another staging directory',options,async t=>{
  const parent=await fixture(t)
  const target=join(parent,'slot')
  const ctrl=new AbortController()
  await inEngine('copy',ctrl,async()=>{
    ctrl.abort()
    await assert.rejects(writeCopy(target,[{path:'text.txt',content:'safe'}]),/CANCELLED/)
  })
  assert.deepEqual(await readdir(parent),[])
  const allocation=randomUUID()
  const staging=join(parent,'.dd-copy-'+allocation)
  await mkdir(staging)
  await writeFile(join(staging,'held'),'preserve')
  await assert.rejects(execution('copy',{parent,allocation,files:[]}),/COPY_CHANGED/)
  assert.deepEqual(await readdir(staging),['held'])
  assert.equal(await readFile(join(staging,'held'),'utf8'),'preserve')
})

test('M6 managed Git plumbing preserves invalid UTF-8 and zero bytes for downstream validation',options,async t=>{
  const dir=await fixture(t)
  const bytes=Buffer.from([255,254,10,13,0,1])
  await writeFile(join(dir,'opaque'),bytes)
  await gitPlumbing(dir,['init','--quiet','--template='])
  const id=(await gitPlumbing(dir,['hash-object','-w','--no-filters','opaque'])).toString().trim()
  assert.deepEqual(await gitPlumbing(dir,['cat-file','blob',id]),bytes)
})

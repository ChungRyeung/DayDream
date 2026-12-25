import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Engine } from '../daemon/engine.ts'
import { composeSeries } from '../daemon/review-series.ts'
import type { Prepared } from '../daemon/review.ts'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { port, type RunInput } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'

const file = 'a.mjs'
const original = 'export const x = 99\n'
const change = (before: string | null, after: string | null, path = file) => ({ path, before, after })

test('series compose tracks contiguous changes, creation, deletion and cancellation without mutating input', () => {
  const first = [change('1', '2'), change(null, 'created', 'new.txt'), change('gone', null, 'old.txt')]
  const second = [change('2', '3'), change(null, 'tmp', 'transient.txt')]
  const result = composeSeries([first, second, [change('tmp', null, 'transient.txt')]])
  assert.deepEqual(result.before, [{path:file, content:'1'}, {path:'old.txt', content:'gone'}])
  assert.deepEqual(result.after, [{path:file, content:'3'}, {path:'new.txt', content:'created'}])
  assert.deepEqual(result.repeated, [file,'transient.txt'])
  assert.deepEqual(result.conflicts, [])
  assert.equal(first[0].after, '2')
  assert.deepEqual(composeSeries([[change('1', null)], [change(null, '1')]]).after, [])
})

test('series rejects unsafe paths and flags discontinuous history and case aliases', () => {
  assert.throws(() => composeSeries([[change(null, 'x', '../escape.txt')]]), /UNSAFE_PATH/)
  assert.deepEqual(composeSeries([[change('1','2')], [change('9','3')]]).conflicts, [file])
  assert.deepEqual(composeSeries([[change('1','2')], [change('2','3','A.mjs')]]).conflicts, ['A.mjs'])
})

async function fixture(t:TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'daydream-review-'))
  const [home,dir,other,registry] = ['state','project','other','registry'].map(n=>join(root,n))
  for (const path of [home,dir,other,registry]) await mkdir(path)
  await writeFile(join(dir,file), original)
  const store = new Store(home)
  const engine = new Engine(store,home,async()=>assert.fail('Unexpected provider call'),registry)
  const app = createServer(engine,'test',()=>assert.fail())
  t.after(async()=>{
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(root,{recursive:true,force:true})
  })
  async function request(path:string, payload:object, status=200, pc=true) {
    const host = '127.0.0.1:'+port
    const res = await app.inject({
      method:'POST',url:'/api/review-series/'+path,payload,
      headers:{host,'x-canvas':'test','idempotency-key':randomUUID(),
        ...(pc?{origin:'http://'+host,'sec-fetch-site':'same-origin'}:{})},
    })
    assert.equal(res.statusCode,status,res.body.slice(0,200))
    return res.json()
  }
  const input:RunInput = {
    dir,files:[file],tests:[],goal:'Check a change',scope:'applicable',recipe:'single',base:'current',
    expectedHash:sha('source'),allowSend:true,
  }
  function proposal(folder=dir, patch='-before\n+after\n') {
    const r = store.create(randomUUID(),{...input,dir:folder})
    return store.advance(r.id,{state:'proposal_ready',patchHash:sha(patch),changed:[file]},patch)
  }
  function applied(before:string, after:string) {
    const run = store.create(randomUUID(),input)
    const ours = [{path:file,content:before,identity:randomUUID()}]
    const final = [{path:file,content:after}]
    const saved:Prepared = {
      root:dir,ours,final,patch:'-'+before+'+'+after,tests:[],targets:[],repository:sha(dir),
      review:{
        reviewHash:hashBody([run.id,ours,final]),oursHash:hashBody(ours),finalHash:hashBody(final),
        generation:1,oursDiffersFromBase:false,changed:[file],check:{status:'passed'},sources:[],existing:[],
        expiresAt:new Date(Date.now()+60_000).toISOString(),evidenceHash:sha('checks'),
        policyHash:sha('policy'),selectionHash:sha('selected'),
      },
    }
    store.save('final', saved.review.reviewHash, saved)
    return store.advance(run.id,{state:'applied',receiptId:randomUUID(),receiptState:'applied',review:saved.review})
  }
  return {store,home,dir,other,input,request,proposal,applied}
}

test('series endpoints accept only PC requests and same-project, available, secret-free runs', async t => {
  const {request,other,proposal,store} = await fixture(t)
  const r = proposal()
  const body = {runIds:[r.id]}
  for (const route of ['view','note'])
    assert.equal((await request(route,body,403,false)).error,'STUDIO_PC_ONLY')
  await request('view',{runIds:[r.id,r.id]},400)
  assert.equal((await request('view',{runIds:[r.id,proposal(other).id]},403)).error,'SERIES_SCOPE')
  for (const update of [{collected:true},{sessionState:'deleted' as const}]) {
    const hidden = proposal()
    store.revise(hidden.id,update)
    assert.equal((await request('view',{runIds:[hidden.id]},403)).error,'SERIES_SCOPE')
  }
  const secret = proposal(undefined,'+password='+'x'.repeat(18))
  assert.equal((await request('view',{runIds:[secret.id]},403)).error,'SECRET_DETECTED')
})

test('series notes bind to the ordered evidence and current revision and cannot approve changes', async t => {
  const {request,proposal,store,input} = await fixture(t)
  const a=proposal(), b=proposal()
  const runIds=[a.id,b.id]
  const before=await request('view',{runIds})
  assert.equal(before.delta,'')
  assert.equal(before.continuous,false)
  assert.equal(before.entries[0].basis,'proposal')
  const body={runIds,revision:before.revision,fingerprint:before.fingerprint,note:'Inspect both',verdict:'checked'}
  await request('note',{...body,note:'authorization=fixture'},400)
  await request('note',{...body,verdict:'approved'},400)
  assert.equal((await request('note',{...body,runIds:[b.id,a.id]},409)).error,'STALE_SERIES')
  assert.equal((await request('note',body)).revision,1)
  assert.equal((await request('note',body,409)).error,'STALE_SERIES')
  const reversed=await request('view',{runIds:[b.id,a.id]})
  assert.notEqual(reversed.fingerprint,before.fingerprint)
  assert.equal(reversed.previous[0].fingerprint,before.fingerprint)
  assert.equal(reversed.previous[0].note,body.note)
  assert.deepEqual(store.get(a.id),a)
  assert.deepEqual(store.get(b.id),b)
  store.revise(a.id,{state:'rejected'})
  assert.equal((await request('note',{...body,revision:1},409)).error,'STALE_SERIES')
  const none=store.create(randomUUID(),input)
  const empty=await request('view',{runIds:[none.id]})
  assert.equal((await request('note',{...body,runIds:[none.id],fingerprint:empty.fingerprint},409)).error,'NO_PATCH')
})

test('series computes the net final diff in scratch space, then stops on conflicts or Undo', async t => {
  const {request,applied,dir,home,store}=await fixture(t)
  const first=applied('one\n','two\n'), second=applied('two\n','three\n')
  const runIds=[first.id,second.id]
  const view=await request('view',{runIds})
  assert.equal(view.continuous,true)
  assert.deepEqual(view.repeated,[file])
  assert.match(view.delta,/^-one$/m)
  assert.match(view.delta,/^\+three$/m)
  assert.doesNotMatch(view.delta,/two/)
  assert.equal(await readFile(join(dir,file),'utf8'),original)
  assert.deepEqual((await readdir(home)).filter(s=>s.startsWith('review-series-')),[])
  const reversed=await request('view',{runIds:[second.id,first.id]})
  assert.equal(reversed.delta,'')
  assert.deepEqual(reversed.conflicts,[file])
  store.revise(second.id,{state:'undone',receiptState:'undone'})
  const after=await request('view',{runIds})
  assert.equal(after.continuous,false)
  assert.equal(after.delta,'')
  assert.notEqual(after.fingerprint,view.fingerprint)
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,readFile,writeFile,rm,readdir} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {createRequire} from 'node:module'

// The PC origin guard excludes the app, profile and LocalAppData trees.
// Use disposable siblings in the writable development workspace.
test('M7 independent receipts and group ownership', {skip:process.env.DAYDREAM_M7!=='1'},async t=>{
  const base=dirname(dirname(import.meta.dirname))
  const scratch=await mkdtemp(join(base,'dd-m7-groups-'))
  const [home,registry,root,local]=['private','owners','작업','isolated'].map(k=>join(scratch,k))
  const prior={LOCALAPPDATA:process.env.LOCALAPPDATA,DAYDREAM_M6_ROOT:process.env.DAYDREAM_M6_ROOT}
  process.env.LOCALAPPDATA=local
  process.env.DAYDREAM_M6_ROOT=scratch
  t.after(async()=>{
    for(const [k,v] of Object.entries(prior))if(v===undefined)delete process.env[k];else process.env[k]=v
    assert.equal(dirname(scratch),base)
    await rm(scratch,{recursive:true,force:true,maxRetries:3})
  })
  for(const path of [home,registry,root,local])await mkdir(path)
  const {Store}=await import('../daemon/store.ts')
  const {Engine}=await import('../daemon/engine.ts')
  const {Ownership,preflightOwnership}=await import('../daemon/ownership.ts')
  const {registerFileOperations}=await import('../daemon/file-operations.ts')
  const Fastify=createRequire(new URL('../daemon/package.json',import.meta.url))('fastify') as
    ()=>Parameters<typeof registerFileOperations>[0]
  const store=new Store(home)
  const engine=new Engine(store,home,undefined,registry)
  const app=Fastify()
  try{
    registerFileOperations(app,engine,req=>String(req.headers['idempotency-key']))
    const owners=engine.writer.registry
    const call=async(url:string,payload:object,key:string=randomUUID())=>{
      const r=await app.inject({method:'POST',url:'/api/'+url,headers:{'idempotency-key':key},payload})
      if(r.statusCode!==200)throw Error(r.json().message)
      return r.json()
    }
    await t.test('registry enforces batch epoch, scope and children',async()=>{
      const parent='batch-'+randomUUID(),child='file-'+randomUUID()
      const epoch=owners.reserve(root,parent)
      const other=new Ownership(store,registry)
      try{
        assert.throws(()=>other.reserve(root,child),/WORKSPACE_LOCKED/)
        assert.throws(()=>owners.reserve(root,child,{id:parent,epoch:'wrong'}),/OWNERSHIP_UNCONFIRMED/)
        const lease=owners.reserve(root,child,{id:parent,epoch})
        assert.throws(()=>owners.release(parent,epoch),/WORKSPACE_LOCKED/)
        assert.throws(()=>owners.assert(child,epoch,root),/OWNERSHIP_UNCONFIRMED/)
        owners.assert(child,lease,root)
        owners.release(child,lease)
        owners.release(parent,epoch)
        assert.equal(other.markers().length,0)
        assert.throws(()=>other.check(base),/M6_PROJECT_REQUIRED/)
      }finally{other.close()}
    })
    const old=Buffer.from([0,1,2]),next=Buffer.from([0,2,3])
    const path=(name:string)=>join(root,name)
    const input={root,files:[
      {kind:'binary',from:'new.bin',to:'current.bin'},
      {kind:'remove',from:'temp.bin'},
      {kind:'move',from:'before.txt',to:'after.txt'},
    ]}
    await writeFile(path('new.bin'),next)
    await writeFile(path('current.bin'),old)
    await writeFile(path('temp.bin'),old)
    await writeFile(path('before.txt'),'hello')
    await t.test('reject overlap and stale approvals without writes',async()=>{
      await assert.rejects(call('file-groups/preview',{root,files:[input.files[0],input.files[0]]}),/OVERLAPPING_WORKSPACE/)
      await assert.rejects(call('file-groups/apply',{input,confirm:'0'.repeat(64)}),/STALE_CONFIRMATION/)
      assert.deepEqual(await readFile(path('current.bin')),old)
      assert.equal(owners.markers().length,0)
    })
    await t.test('mixed batch, replay, reverse Undo and checkpoint mismatch',async()=>{
      const {fingerprint}=await call('file-groups/preview',input)
      const body={input,confirm:fingerprint},id=randomUUID()
      const view=await call('file-groups/apply',body,id)
      assert.equal(view.state,'complete',view.reason)
      assert.deepEqual(await call('file-groups/apply',body,id),view)
      assert.deepEqual(await readFile(path('current.bin')),next)
      await assert.rejects(readFile(path('temp.bin')),/ENOENT/)
      assert.equal(await readFile(path('after.txt'),'utf8'),'hello')
      const plan=await call('file-groups/undo-preview',{id})
      assert.deepEqual(plan.steps.map((x:{id:string})=>x.id),view.files.map((x:{receipt:{id:string}})=>x.receipt.id).reverse())
      const restored=await call('file-groups/undo',{id,confirm:plan.fingerprint})
      assert.equal(restored.undo.state,'complete',restored.undo.reason)
      assert.deepEqual(await readFile(path('current.bin')),old)
      assert.deepEqual(await readFile(path('temp.bin')),old)
      assert.equal(await readFile(path('before.txt'),'utf8'),'hello')
      assert.equal(owners.markers().length,0)
      preflightOwnership(store.profileId,home,(k,id)=>store.read(k,id),registry)
      assert.throws(()=>preflightOwnership(store.profileId,home,()=>({version:0}),registry),/UNSAFE_DOWNGRADE/)
      assert.throws(()=>preflightOwnership(store.profileId,home,(k,id)=>({...store.read<{version:number}>(k,id),other:true}),registry),/UNSAFE_DOWNGRADE/)
      const empty=join(scratch,'empty')
      await mkdir(empty)
      assert.throws(()=>new Ownership(store,empty),/REGISTRY_MISSING/)
      assert.deepEqual(await readdir(empty),[])
    })
    await t.test('confirmed deletion interrupted before settlement requires explicit recovery',async()=>{
      const input={kind:'remove',root,from:'temp.bin'}
      const {fingerprint}=await call('files/preview',input)
      const writes=engine.writer.writes,progress=writes.progress
      const key=randomUUID()
      try{
        writes.progress=()=>{throw Error('TEST_INTERRUPTION')}
        await assert.rejects(call('files/apply',{input,confirm:fingerprint},key),/TEST_INTERRUPTION/)
      }finally{writes.progress=progress}
      const [marker]=owners.markers()
      const recover={kind:'recover',id:marker.receipt}
      await assert.rejects(readFile(path('temp.bin')),/ENOENT/)
      await assert.rejects(call('files/preview',{kind:'undo',id:marker.receipt}),/INVALID_RECEIPT_STATE/)
      const plan=await call('files/preview',recover)
      const restored=await call('files/apply',{input:recover,confirm:plan.fingerprint})
      assert.equal(restored.state,'undone')
      assert.deepEqual(await readFile(path('temp.bin')),old)
      assert.equal(owners.markers().length,0)
    })
    await t.test('resume only unclaimed children and do not repeat completed writes',async()=>{
      const partial={root,files:input.files.slice(0,2)}
      const {fingerprint}=await call('file-groups/preview',partial)
      const reserve=owners.reserve,id=randomUUID()
      let children=0
      try{
        owners.reserve=(...args)=>{
          if(args[2]&&++children===2)throw Error('TEST_INTERRUPTION')
          return reserve.apply(owners,args)
        }
        const stopped=await call('file-groups/apply',{input:partial,confirm:fingerprint},id)
        assert.equal(stopped.state,'stopped')
        assert.equal(stopped.reason,'TEST_INTERRUPTION')
      }finally{owners.reserve=reserve}
      assert.deepEqual(await readFile(path('current.bin')),next)
      assert.deepEqual(await readFile(path('temp.bin')),old)
      const plan=await call('file-groups/resume-preview',{id})
      assert.deepEqual(plan.remaining,[1])
      const completed=await call('file-groups/resume',{id,confirm:plan.fingerprint})
      assert.equal(completed.state,'complete',completed.reason)
      assert.equal(completed.files[0].receipt.id,plan.completed[0].receipt)
      await assert.rejects(readFile(path('temp.bin')),/ENOENT/)
      assert.equal(owners.markers().length,0)
    })
    await t.test('restart closes the committed gap without reapplying the terminal move',async()=>{
      const input={kind:'move',root,from:'before.txt',to:'Before.txt'}
      const {fingerprint}=await call('files/preview',input)
      const key=randomUUID(),release=owners.release
      try{
        owners.release=()=>{throw Error('TEST_RESTART')}
        await assert.rejects(call('files/apply',{input,confirm:fingerprint},key),/TEST_RESTART/)
      }finally{owners.release=release}
      const [marker]=owners.markers()
      assert.equal(store.read<{state:string}>('file-receipt',marker.receipt).state,'applied')
      assert.ok((await readdir(root)).includes('Before.txt'))
    })
  }finally{
    await app.close()
    engine.close()
    store.close()
  }
  await t.test('new writer reconciles only the marker on reopen',async()=>{
    const reopened=new Store(home),next=new Engine(reopened,home,undefined,registry)
    try{
      assert.equal(next.writer.registry.markers().length,0)
      assert.ok((await readdir(root)).includes('Before.txt'))
      assert.equal(await readFile(join(root,'Before.txt'),'utf8'),'hello')
    }finally{next.close();reopened.close()}
  })
})

import {test, type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {dirname,join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {sha} from '../shared/local.ts'
import type {RunInput} from '../shared/contracts.ts'

const options={skip:process.env.DAYDREAM_M7!=='1'||process.platform!=='win32'||
  !existsSync(new URL('../dist/DayDream-Storage-windows-x64.exe',import.meta.url)),timeout:45000}
async function fixture(t:TestContext){
  const root=mkdtempSync(join(import.meta.dirname,'m7-저장소 #%-'))
  const dir=join(root,'profile')
  mkdirSync(dir)
  const previous=process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA=root
  t.after(()=>{
    if(previous===undefined)delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA=previous
    rmSync(root,{recursive:true,force:true,maxRetries:5})
  })
  const {Store}=await import('../daemon/store.ts')
  return {Store,dir,file:join(dir,'canvas.sqlite')}
}
const input:RunInput={recipe:'single',scope:'proposal_only',goal:'한국어 req',files:['test.ts'],tests:[],
  dir:import.meta.dirname,base:'current',expectedHash:sha('small'),allowSend:true}
function child(dir:string,code:string,m7=true){
  const file=new URL('../daemon/store.ts',import.meta.url).href
  return spawnSync(process.execPath,['--input-type=module','-e',
    "import {Store} from '"+file+"'; const s=new Store(process.argv[1]);"+code, dir],{
    timeout:15000,windowsHide:true,encoding:'utf8',
    env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,LOCALAPPDATA:process.env.LOCALAPPDATA,
      DAYDREAM_M6:m7?'1':'0',DAYDREAM_M7:m7?'1':'0',AC_V43_LIVE:'off'},
  })
}

test('M7 SQLite owns the durable request, object and event transaction; restart never repeats an effect',options,async t=>{
  const {Store,dir,file}=await fixture(t)
  const {storagePids}=await import('../daemon/rust-host.ts')
  assert.deepEqual(storagePids(),[])
  const key=randomUUID()
  const s=new Store(dir)
  let id:string
  const log:string[]=[]
  try{
    assert.equal(new Set(storagePids()).size,2)
    assert.ok(storagePids().every(pid=>pid>0&&pid!==process.pid))
    const {ResourcePolicy}=await import('../daemon/resource-policy.ts')
    let sample:number[]=[]
    const meter=new ResourcePolicy(s,async(_,input)=>{
      sample=(input as {app:number[]}).app
      return {}
    })
    await meter.measure(false,true)
    assert.ok(storagePids().every(pid=>sample.includes(pid)))
    assert.equal(s.db.prepare('PRAGMA synchronous').get()?.synchronous,2)
    assert.throws(()=>new Store(dir),/SQLITE_5/)
    const run=s.claim(key,'run',dir,input,()=>{
      assert.ok(s.db.isTransaction)
      s.save('data','key',{n:'한글🔑'})
      s.onCommit(()=>log.push('committed'))
      return s.create(key,input)
    })
    id=run.receipt.runId
    s.advance(id,{state:'running',delivery:'accepted',phase:'model'})
    const cursor=s.eventHighWater()
    assert.throws(()=>s.tx(()=>{
      s.onRollback(()=>log.push('last'))
      s.onRollback(()=>log.push('first'))
      s.save('data','key',{n:'lost'})
      s.step(id,{state:'cancelled'})
      throw Error('cancel')
    }),/cancel/)
    assert.equal(s.eventHighWater(),cursor)
    assert.deepEqual(log,['committed','first','last'])
    assert.deepEqual(s.read('data','key'),{n:'한글🔑'})
    assert.equal(s.get(id).state,'running')
    assert.throws(()=>s.tx(()=>Promise.resolve()),/SYNC_TRANSACTION_REQUIRED/)
    assert.equal(s.db.isTransaction,false)
  }finally{s.close()}
  const previous=new DatabaseSync(file,{readOnly:true})
  try{
    assert.equal(previous.prepare('PRAGMA user_version').get()?.user_version,2)
    assert.equal(previous.prepare('SELECT count(*) n FROM requests').get()?.n,1)
  }finally{previous.close()}
  const again=new Store(dir)
  try{
    assert.equal(again.inventory?.events,2)
    assert.equal(again.inventory?.requests,1)
    assert.equal(again.get(id).state,'unknown')
    assert.equal(again.get(id).delivery,'unknown')
    assert.equal(again.claim(key,'run',dir,input,()=>assert.fail('replayed')).fresh,false)
    assert.throws(()=>again.claim(key,'run',dir,{},()=>assert.fail()),/REQUEST_KEY_CONFLICT/)
  }finally{again.close()}
})

test('M7 existing Node SQLite v2 profile can be read and round-tripped through the Rust host',options,async t=>{
  const {Store,dir}=await fixture(t)
  const old=child(dir,"s.save('interop','legacy',{ok:true});s.close()",false)
  assert.equal(old.status,0,old.stderr)
  const active=new Store(dir)
  try{
    assert.deepEqual(active.read('interop','legacy'),{ok:true})
    active.save('interop','current',{ok:true})
  }finally{active.close()}
  const verify=child(dir,"if(!s.read('interop','current').ok)throw Error();s.close()",false)
  assert.equal(verify.status,0,verify.stderr)
})

for (const [name,mutate] of [
  ['future schema version',(db:DatabaseSync)=>db.exec('PRAGMA user_version=98')],
  ['altered schema',(db:DatabaseSync)=>db.exec('ALTER TABLE requests ADD COLUMN extra TEXT')],
  ['newer reader',(db:DatabaseSync)=>{
    const raw=JSON.stringify({protection:98})
    db.prepare("UPDATE objects SET data=?,digest=? WHERE kind='profile-compatibility'").run(raw,sha(raw))
  }],
  ['corrupt digest',(db:DatabaseSync)=>db.exec("UPDATE objects SET digest=lower(hex(randomblob(32)))")],
  ['malformed request',(db:DatabaseSync)=>db.exec("INSERT INTO requests VALUES('pc','key','{}')")],
  ['dangling audit',(db:DatabaseSync)=>db.exec("INSERT INTO runs VALUES('missing','{\"id\":\"missing\",\"stateVersion\":1}')")],
] as const){
  test('M7 preserves the entire incompatible profile without writes on '+name,options,async t=>{
    const {Store,dir,file}=await fixture(t)
    new Store(dir).close()
    const external=new DatabaseSync(file)
    try{mutate(external)}finally{external.close()}
    const snapshot=()=>readdirSync(dir).sort().map(p=>[p,readFileSync(join(dir,p))])
    const before=snapshot()
    assert.throws(()=>new Store(dir),/M7_PROFILE_PRESERVE/)
    assert.deepEqual(snapshot(),before)
  })
}

test('M7 does not resume a mismatched profile or hide an uncommitted process death',options,async t=>{
  const {Store,dir}=await fixture(t)
  const abrupt=child(dir,"s.save('boot','kept',{n:1});s.tx(()=>{s.save('boot','torn',{n:2});process.exit(27)})")
  assert.equal(abrupt.status,27,abrupt.stderr)
  const s=new Store(dir)
  try{
    assert.deepEqual(s.read('boot','kept'),{n:1})
    assert.equal(s.find('boot','torn'),undefined)
  }finally{s.close()}
  const marker=join(dir,'profile.v2')
  writeFileSync(marker,'bad')
  assert.throws(()=>new Store(dir),/M7_PROFILE_PRESERVE/)
  assert.equal(readFileSync(marker,'utf8'),'bad')
})

test('M7 SQLite FULL rolls back a large payload and executes compensation exactly once',options,async t=>{
  const {Store,dir}=await fixture(t)
  const s=new Store(dir)
  try{
    const pages=Number(s.db.prepare('PRAGMA page_count').get()?.page_count)
    s.db.exec('PRAGMA max_page_count='+pages)
    let undo=0
    assert.throws(()=>s.tx(()=>{
      s.onRollback(()=>{undo++})
      s.save('full','x',{data:'X'.repeat(2*1024*1024)})
    }),/PROFILE_NO_SPACE/)
    assert.equal(undo,1)
    assert.equal(s.db.isTransaction,false)
    assert.equal(s.find('full','x'),undefined)
  }finally{s.close()}
})

test('M7 streaming iteration keeps row order and bindings across pages of protected objects',options,async t=>{
  const {Store,dir,file}=await fixture(t)
  const s=new Store(dir)
  try{
    s.tx(()=>{
      for(let i=0;i<259;i++)s.save('batch',String(i),{message:'한국어 '+i})
    })
    const sql='SELECT key,data FROM objects WHERE kind=? ORDER BY rowid DESC LIMIT ?'
    const result=[...s.db.prepare(sql).iterate('batch',210)]
    const js=new DatabaseSync(file,{readOnly:true})
    try{assert.deepEqual(result,js.prepare(sql).all('batch',210))}finally{js.close()}
  }finally{s.close()}
  const bad=new DatabaseSync(file)
  try{bad.exec("UPDATE objects SET digest=lower(hex(randomblob(32))) WHERE kind='batch' AND key='258'")}
  finally{bad.close()}
  assert.throws(()=>new Store(dir),/M7_PROFILE_PRESERVE/)
})

test('M7 rejects a later profile marker and unowned receipts before startup writes',options,async t=>{
  const {Store,dir}=await fixture(t)
  const s=new Store(dir)
  try{
    const id=randomUUID()
    s.save('receipt',id,{id,runId:randomUUID(),version:2,state:'pending',applyRequest:randomUUID()})
  }finally{s.close()}
  assert.throws(()=>new Store(dir),/M7_PROFILE_PRESERVE/)
  writeFileSync(join(dir,'profile.v3'),'retained')
  assert.throws(()=>new Store(dir),/M7_PROFILE_PRESERVE/)
  assert.equal(readFileSync(join(dir,'profile.v3'),'utf8'),'retained')
})

test('M7 private profiles with saved receipts require their ownership registry at preflight',options,async t=>{
  const {dir}=await fixture(t)
  const home=join(dirname(dir),'DayDream-M7'),profile=join(home,'profile')
  mkdirSync(profile,{recursive:true})
  const id=randomUUID()
  const seed=child(profile,"s.save('receipt','"+id+"',{id:'"+id+"',version:1,state:'applied'});s.close()")
  assert.equal(seed.status,0,seed.stderr)
  const reopened=child(profile,'s.close()')
  assert.notEqual(reopened.status,0)
  assert.match(reopened.stderr,/REGISTRY_MISSING/)
  assert.equal(existsSync(join(home,'ownership')),false)
})

test('M7 losing the database bridge does not reopen the writer or grant the next claim',options,async t=>{
  const {dir}=await fixture(t)
  const file=new URL('../daemon/store.ts',import.meta.url).href
  const result=spawnSync(process.execPath,['--input-type=module','-e',[
    "import {Store} from '"+file+"'",
    "let worker;process.on('worker',w=>{worker=w})",
    "const s=new Store(process.argv[1]);s.save('fixture','first',{n:1})",
    "await new Promise(resolve=>setImmediate(resolve));await worker.terminate();await new Promise(resolve=>setImmediate(resolve))",
    "try{s.save('fixture','forbidden',{n:2});process.exitCode=4}catch(e){if(e.message!=='M7_STORAGE_UNKNOWN')throw e}finally{s.close()}",
  ].join(';'),dir],{timeout:15000,windowsHide:true,encoding:'utf8',env:{
    SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,LOCALAPPDATA:process.env.LOCALAPPDATA,
    DAYDREAM_M6:'1',DAYDREAM_M7:'1',AC_V43_LIVE:'off',
  }})
  assert.equal(result.status,0,result.stderr)
  const db=new DatabaseSync(join(dir,'canvas.sqlite'),{readOnly:true})
  try{
    assert.equal(db.prepare("SELECT count(*) n FROM objects WHERE kind='fixture' AND key='first'").get()?.n,1)
    assert.equal(db.prepare("SELECT count(*) n FROM objects WHERE kind='fixture' AND key='forbidden'").get()?.n,0)
  }finally{db.close()}
})

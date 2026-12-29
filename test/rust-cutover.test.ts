// Opt in with DAYDREAM_TEST_M9=1 after the portable host build. All state,
// including the common ownership registry, is in a new disposable directory.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {spawnSync} from 'node:child_process'

test('M9 · user v2 data and v0 registry to one generation, draft and approval cycle',
  {skip:process.env.DAYDREAM_TEST_M9!=='1'},async t=>{
  const root=mkdtempSync(join(import.meta.dirname,'cutover-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const cwd=dirname(import.meta.dirname)
  const home=join(root,'legacy')
  const env={...process.env,AC_HOME:home,LOCALAPPDATA:root,AC_EDITION:'full',AC_V43_LIVE:'off'} as NodeJS.ProcessEnv
  const reset=['DAYDREAM_M6','DAYDREAM_M7','DAYDREAM_M8','DAYDREAM_M9','DAYDREAM_M6_ROOT','DAYDREAM_M9_GENERATION',
    'DAYDREAM_M9_AUTOMATION','DAYDREAM_M9_PROJECT','DAYDREAM_M9_DRAFT','DAYDREAM_M8_LAUNCH','AC_STUDIO_PREVIEW','AC_BOT_WEBHOOK','AC_REMOTE_ORIGIN']
  for(const name of [...reset,'NODE_TEST_CONTEXT'])delete env[name]
  const run=(file:string,args:string[],e=env)=>{
    const child=spawnSync(file,args,{cwd,env:e,windowsHide:true,encoding:'utf8',timeout:100_000})
    assert.equal(child.status,0,child.stderr+'\n'+child.stdout+String(child.error??''))
    return child.stdout
  }
  const storage=join(cwd,'dist','DayDream-Storage-windows-x64.exe')
  const cut=(...args:string[])=>JSON.parse(run(storage,['--cutover',...args]))
  run(process.execPath,['--input-type=module','-e',`
    import {secureHome} from './daemon/profile.ts'
    import {Store} from './daemon/store.ts'
    import {Ownership} from './daemon/ownership.ts'
    import {home} from './shared/local.ts'
    secureHome(home)
    const store=new Store(home)
    const owner=new Ownership(store)
    store.save('remote-device','old',{id:'old',generation:0,tokenHash:'disabled-fixture'})
    store.save('remote','access',{epoch:'old',runs:{hidden:{}},flows:{}})
    store.save('bot-item','waiting',{id:'waiting',version:1,question:{text:'Review',choices:['yes'],deadline:'1999'},answer:'yes'})
    store.save('m9-fixture','kept',{v:37})
    owner.close()
    store.close()
  `])
  const legacy=cut('inspect')
  assert.equal(legacy.state,'legacy')
  const id=readFileSync(join(home,'profile.v2'),'utf8')
  const prepared=cut('prepare')
  assert.equal(prepared.state,'prepared')
  const blocked=()=>run(process.execPath,['--input-type=module','-e',[
    "import assert from 'node:assert/strict'",
    "import {Store} from './daemon/store.ts'",
    "import {transferProfile} from './daemon/transition.ts'",
    "assert.throws(()=>new Store(process.env.AC_HOME),/M9_CUTOVER_REQUIRED/)",
    "assert.throws(()=>transferProfile(process.env.AC_HOME),/M9_CUTOVER_REQUIRED/)",
  ].join(';')])
  blocked()
  const activated=cut('activate',prepared.generation)
  assert.equal(activated.state,'active')
  blocked()
  assert.equal(activated.profile,id)
  const generation=activated.generation
  Object.assign(env,{DAYDREAM_M9:'1',DAYDREAM_M9_GENERATION:generation})
  const report=JSON.parse(run(process.execPath,['cli/main.ts','database','inspect','--json']))
  assert.equal(report.version,2)
  assert.equal(report.ownershipConfirmed,true)
  assert.equal(report.reason,undefined)
  const stale=spawnSync(process.execPath,['cli/main.ts','help'],{cwd,env:{...env,DAYDREAM_M9_GENERATION:'0'.repeat(64)},encoding:'utf8',windowsHide:true})
  assert.notEqual(stale.status,0)
  assert.match(stale.stderr,/M9_CUTOVER_REQUIRED/)
  assert.match(run(process.execPath,['cli/main.ts','help']),/DayDream\.exe cli approve/)
  assert.match(run(process.execPath,['--test','test/native-lifecycle.test.ts']),/M9 migrated profile/)
  const keys=[...reset,'AC_HOME','LOCALAPPDATA','AC_EDITION','AC_V43_LIVE']
  const prior=keys.map(key=>process.env[key])
  const apply=(key:string,value?:string)=>{if(value===undefined)delete process.env[key];else process.env[key]=value}
  t.after(()=>keys.forEach((key,i)=>apply(key,prior[i])))
  for(const key of keys)apply(key,env[key])
  const {Store}=await import('../daemon/store.ts')
  const {registryPath,Ownership}=await import('../daemon/ownership.ts')
  const {automationEnabled,projectDirectory}=await import('../daemon/native-cutover.ts')
  const {starterProject}=await import('../daemon/native-launch.ts')
  const {NativeCanvas}=await import('../daemon/native-canvas.ts')
  const {template}=await import('../web/graph.js')
  const {unavailableApi}=await import('../daemon/native-api.ts')
  const {Engine}=await import('../daemon/engine.ts')
  const {createHmac}=await import('node:crypto')
  const {challenge}=await import('../shared/local.ts')
  const previous=createHmac('sha256','fixture').update('Agent Canvas PC x').digest('hex')
  assert.notEqual(challenge('fixture','x'),previous)
  assert.equal(automationEnabled,false)
  assert.equal(registryPath,join(root,'AgentCanvas-ownership'))
  assert.throws(()=>projectDirectory(root),/M9_PROJECT_REQUIRED/)
  assert.throws(()=>starterProject({dir:root,draft:'../x'}),/INVALID_INPUT/)
  const dir=join(root,'work')
  mkdirSync(dir)
  assert.equal(projectDirectory(dir),dir)
  const project=starterProject({dir,draft:'13'})!
  assert.throws(()=>starterProject({...project,run:'select'}),/INVALID_INPUT/)
  const graph=template('three-providers',{dir,goal:'Example',files:['sum.mjs'],tests:['sum.test.mjs']})
  const drafts=join(root,'DayDream-Drafts')
  mkdirSync(drafts)
  const path=join(drafts,'13.json')
  writeFileSync(path,JSON.stringify(graph))
  const store=new Store(home)
  const engine=new Engine(store,home)
  try{
    assert.equal(store.profileId,id)
    assert.deepEqual(store.read('m9-fixture','kept'),{v:37})
    assert.ok(store.read<{revokedAt?:string}>('remote-device','old').revokedAt)
    assert.deepEqual(store.read<{runs:object}>('remote','access').runs,{})
    assert.equal(store.read<{answer?:string}>('bot-item','waiting').answer,undefined)
    assert.equal(store.keys('receipt').length,1)
    const owner=new Ownership(store)
    try{assert.equal(owner.db.prepare('PRAGMA user_version').get()?.user_version,0)}finally{owner.close()}
    const canvas=new NativeCanvas(engine,unavailableApi)
    assert.ok(canvas.fromStandalone(project).text?.includes('로컬 초안'))
    assert.deepEqual(JSON.parse(JSON.stringify(canvas.view()?.graph)),graph)
    writeFileSync(path,'{}')
    assert.ok(canvas.fromStandalone(project).text?.includes('기본 구성'))
    assert.equal(store.list().length,1)
    assert.equal(store.keys('flow').length,0)
    assert.equal(cut('status').generation,generation)
    assert.equal(store.find('remote-auth','generation'),1)
  }finally{
    await engine.stop()
    engine.close()
    store.close()
  }
})

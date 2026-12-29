import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {spawnSync} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import {nextCron} from '../daemon/automations.ts'
import {m8,tzdb,advance,cronShape,decide,notify,wakeAt} from '../daemon/rust-automation.ts'
import {FileWake} from '../daemon/rust-automation-files.ts'
import type {Store} from '../daemon/store.ts'

const enabled={skip:!m8}
test('M8 U6 · Rust calendar and legacy reference agree on Sundays, OR and both discontinuities',enabled,()=>{
  const cases=[
    ['0 9 * * 0','Asia/Seoul','2026-01-02T00:00:00Z'],
    ['0 9 * * 7','Asia/Seoul','2026-01-02T00:00:00Z'],
    ['0 0 5 * 0','UTC','2026-01-04T00:00:00Z'],
    ['0 0 5 * 0','UTC','2026-01-05T00:00:00Z'],
    ['30 2 * * *','America/New_York','2026-03-08T06:59:00Z'],
    ['30 1 * * *','America/New_York','2026-11-01T05:29:59Z'],
    ['30 1 * * *','America/New_York','2026-11-01T05:30:00Z'],
    ['15 2 * * *','Australia/Lord_Howe','2026-10-03T14:45:00Z'],
    ['0 0 29 2 *','UTC','2096-02-29T00:00:00Z'],
    ['*/15 6-14/2 * * 1-5','Asia/Kathmandu','2026-11-01T15:16:17Z'],
  ]
  const now=cases.map(([expression,zone,after])=>nextCron(expression,zone,Date.parse(after)))
  const reference=spawnSync(process.execPath,['--input-type=module','-e',
    "import {nextCron} from './daemon/automations.ts';console.log(JSON.stringify("+JSON.stringify(cases)+
    ".map(([expression,zone,after])=>nextCron(expression,zone,Date.parse(after)))))"],
    {cwd:join(import.meta.dirname,'..'),windowsHide:true,timeout:15000,encoding:'utf8',
      env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,AC_V43_LIVE:'off'}})
  assert.equal(reference.status,0,reference.stderr)
  assert.deepEqual(now,JSON.parse(reference.stdout))
  assert.equal(now[0],now[1])
  assert.equal(now[2],Date.parse('2026-01-05T00:00:00Z'))
  assert.equal(now[3],Date.parse('2026-01-11T00:00:00Z'))
  assert.equal(now[4],Date.parse('2026-03-09T06:30:00Z'))
  assert.equal(now[6]-now[5],3600000)
  assert.deepEqual(cronShape(cases[0][0]),cronShape(cases[1][0]))
  assert.ok(tzdb)
})
test('M8 · user edits and delayed timer cannot replay a slot, quota or unknown delivery',enabled,()=>{
  const request={enabled:true,revision:2,requested:2,pending:false,now:150000,due:40000,cursor:40000}
  assert.equal(decide('claim',request),true)
  const cursor=advance(request.now,request.cursor,60000)[0]
  assert.equal(cursor,160000)
  assert.throws(()=>decide('claim',{...request,cursor}),/STALE_OCCURRENCE/)
  assert.throws(()=>decide('claim',{...request,revision:3}),/AUTOMATION_PAUSED/)
  assert.equal(decide('recover',{linked:false,action:''}),'unknown')
  assert.equal(decide('recover',{linked:true,action:'flow-run'}),'launched')
  assert.throws(()=>decide('quota',{day:'2026-02-03',today:'2026-02-02'}),/CLOCK_MOVED_BACK/)
  assert.throws(()=>decide('manual',{bot:'a',ruleBot:'a',expected:1,version:1,replay:true,
    event:true,copy:true,sameDefinition:true,status:'success'}),/BOT_EVENT_NOT_REPLAYABLE/)
})
test('M8 · hook identities and local bot context stay bound to approved rules',enabled,()=>{
  const origin={kind:'bitbucket_pr',repo:'owner/project',bitbucket:true,repository:'repo',actor:'actor'}
  const request={source:{...origin,start:50},event:{...origin,at:60},paused:false,enabled:true,private:false,seen:false}
  assert.equal(decide('event',request),true)
  for(const patch of [{seen:true},{private:true},{paused:true},{enabled:false},{event:{...request.event,actor:'foreign'}},
    {event:{...request.event,at:49}},{event:{...request.event,kind:'pull_opened'}}])
    assert.equal(decide('event',{...request,...patch}),false)
  assert.deepEqual(decide('context',{role:true,memory:false,skills:[true,false,true]}),{enabled:[0,2],memory:false})
  assert.throws(()=>decide('profile',{project:false}),/BOT_WORKSPACE_MISMATCH/)
  assert.throws(()=>decide('access',{paused:true}),/BOT_PAUSED/)
  const logs=[{id:'answer',item:'waiting',event:true},{id:'hook',item:'',event:true}]
  assert.equal(decide('take',{last:'waiting_approval',waiting:'waiting',busy:true,logs}),'answer')
  assert.equal(decide('take',{last:'waiting_approval',waiting:'',busy:true,logs}),null)
})
test('M8 · directory events coalesce; inactive subscriptions stop and timers serialize wakeups',enabled,async t=>{
  const dir=await mkdtemp(join(import.meta.dirname,'m8-watch-'))
  const prior=process.env.DAYDREAM_M6_ROOT
  process.env.DAYDREAM_M6_ROOT=dir
  const root=join(dir,'project'),path=join(root,'watch.txt')
  let bursts=0
  const files=new FileWake(()=>{bursts++})
  const store={} as Store
  let starts=0
  const gate=Promise.withResolvers<void>()
  const stop=wakeAt(store,'bot',async()=>{starts++;await gate.promise},()=>undefined,e=>assert.fail(String(e)))
  t.after(async()=>{
    stop()
    gate.resolve()
    files.close()
    if(prior===undefined)delete process.env.DAYDREAM_M6_ROOT
    else process.env.DAYDREAM_M6_ROOT=prior
    await rm(dir,{recursive:true,force:true})
  })
  await mkdir(root)
  await writeFile(path,'initial')
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  let attempts=0
  const source=()=>{
    if(++attempts===1)throw Error('temporarily missing')
    return {dir:root,files:['watch.txt']}
  }
  files.subscribe('bot',source)
  files.subscribe('bot',source)
  assert.equal(attempts,1)
  t.mock.timers.tick(10001)
  files.subscribe('bot',source)
  assert.equal(attempts,2)
  assert.ok(files.take('bot'))
  t.mock.timers.reset()
  await t.waitFor(()=>assert.equal(starts,1))
  for(let i=0;i<4;i++){await writeFile(path,String(i));notify(store,'bot')}
  await t.waitFor(()=>assert.equal(bursts,1),{timeout:4000})
  assert.ok(files.take('bot'))
  assert.equal(starts,1)
  gate.resolve()
  await t.waitFor(()=>assert.equal(starts,2))
  stop()
  files.reset([])
  notify(store,'bot')
  await writeFile(path,'ignored')
  await delay(480)
  assert.equal(bursts,1)
  assert.equal(starts,2)
})

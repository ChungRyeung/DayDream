// Native workbench shares the PC console pool and workflow capability checks.
// No model, user credential, real project file or shell is used.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test,type TestContext } from 'node:test'
import type { Engine } from '../daemon/engine.ts'
import { openPty,type PtyOptions } from '../daemon/conpty.ts'
import type { Profile,ProviderRequest } from '../daemon/provider-types.ts'
import { withLocalInference } from '../daemon/provider-policy.ts'
import { registerStudio } from '../daemon/studio.ts'
import { WorkflowTTY, Reissue } from '../daemon/workflow-tty.ts'
import { Problem, port, type AgentRole } from '../shared/contracts.ts'

const Fastify = createRequire(new URL('../daemon/package.json', import.meta.url))(
  'fastify',
) as () => Parameters<typeof registerStudio>[0]
const pc={origin:'http://127.0.0.1:'+port,'sec-fetch-site':'same-origin'}
const profile:Profile={provider:'codex',auth:'chatgpt',available:true,local:false,
  profileId:'fixture',version:'1',models:['fixture'],reasons:[]}
const proposed={summary:'Updated',question:'',edits:[{path:'file.ts',content:'export const n=2\n'}]}

async function fixture(t:TestContext,extra:Partial<ProviderRequest>={},real=false){
  const home=await mkdtemp(join(import.meta.dirname,'native-terminal-'))
  const runId=randomUUID(),owner=randomUUID(),tty=new WorkflowTTY(),app=Fastify()
  const role={id:'code',attemptId:randomUUID(),provider:'codex',state:'running'} as AgentRole
  const input:{localInference?:true;automation?:object}={}
  const run={id:runId,team:{roles:{code:role}},input,collected:false}
  const log=new Map<string,unknown>()
  const guard={control:true,profile:true,submits:0,checks:0,closed:0}
  const live={tty,controllable:()=>guard.control}
  const engine={slots:new Map([[runId,{controller:new AbortController(),team:{live}}]]),
    store:{get:()=>run,find:(topic:string)=>log.get(topic),save:(topic:string,_:string,v:unknown)=>log.set(topic,v)}} as unknown as Engine

  const writes:Buffer[]=[], procs:PtyOptions[]=[]
  const factory=registerStudio(app,home,{
    spec:async()=>{
      if(!guard.profile)throw new Problem(409,'PROFILE_CHANGED')
      return {executable:'fixture',args:[],env:{}}
    },
    open:async o=>{
      procs.push(o)
      if(real){
        const root=process.env.SystemRoot||'C:\\Windows'
        return openPty({...o,executable:process.execPath,env:{SystemRoot:root,WINDIR:root,PATH:join(root,'System32')},
          args:['-e',[
            'if (!process.stdin.isTTY || !process.stdout.isTTY)process.exit(55)',
            'process.stdin.setRawMode(true)',
            'process.stdin.on("data",b=>process.stdout.write("input-"+b.toString("hex")+"\\n"))',
            'process.stdout.write("fixture-ready\\n")',
            'setTimeout(()=>process.exit(0),15000)'
          ].join(';')]})
      }
      return {pid:procs.length,write:b=>writes.push(b),resize(){},close(){guard.closed++;o.onExit(0)}}
    },
  },engine)
  app.setErrorHandler((error,_,res)=>res.code(error instanceof Problem?error.status:400)
    .send({error:error instanceof Problem?error.message:'BAD_REQUEST'}))
  t.after(async()=>{
    tty.close()
    await app.close()
    await rm(home,{recursive:true,force:true})
  })
  const post=async (cmd:string,body:object,status=200,headers:Record<string,string>=pc)=>{
    const response=await app.inject({method:'POST',url:'/api/studio/'+cmd,headers,payload:{owner,...body}})
    assert.equal(response.statusCode,status,cmd+' '+response.json().error)
    return response.json()
  }
  tty.rearm(role,true)
  const answer=tty.invoke(role,{
    cwd:home,files:[{path:'file.ts',content:'export const n=1\n'}],
    model:'fixture',instruction:'Change n to 2.',signal:new AbortController().signal,onSession(){},
    beforeSend:async()=>{guard.checks++},onTerminalSubmit:()=>{guard.submits++},...extra,
  },async()=>assert.fail('unexpected dispatch'),true,true,profile)
  void answer.catch(()=>{})
  const {attempt,call}=tty.snapshot(true).turns[0]
  const target={runId,attempt,call,role:role.id}
  return {target,grant:{target,cols:80,rows:24},post,factory,a:factory(),b:factory(),
    run,answer,guard,writes,procs,log,role}
}

test('native direct input is bound, ordered and single-line, prompt placement never sends Enter',async t=>{
  const {a,b,target,writes,procs,guard,post,grant,answer,log}=await fixture(t)
  assert.equal(a.status(target),'available')
  const h=await a.attach(target)
  assert.deepEqual(await a.attach(target),h)
  assert.equal(a.status(target),'owned')
  assert.equal(b.status(target),'busy')
  await assert.rejects(b.attach(target),/TTY_IN_USE/)
  await assert.rejects(b.input(h,1,'x'),/TERMINAL_STALE/)
  await post('attach',grant,409)
  await post('input',{id:h.session,data:'x',sequence:1},404)
  assert.equal(procs.length,1)
  assert.equal(writes.length,0)
  assert.equal(b.sessions(target.runId).length,0)
  const prompt=a.preview(h)
  await a.place(h)
  assert.equal(Buffer.concat(writes).toString(),prompt)
  assert.doesNotMatch(prompt,/[\n\r]/)
  assert.equal(guard.submits,0)
  await assert.rejects(a.adopt(h,JSON.stringify(proposed)),/TTY_TASK_REQUIRED/)
  for(const data of ['\na','b\rc','\x1b[1;2A','\u0085','\ud800','\u2028','ab\0','a'.repeat(8193)]){
    await assert.rejects(a.input(h,1,data),/TTY_INPUT_INVALID/)
  }
  await a.input(h,1,'한글')
  await assert.rejects(a.input(h,1,'한글'),/TERMINAL_STALE/)
  await assert.rejects(a.input(h,3,'다음'),/TERMINAL_STALE/)
  assert.equal(guard.submits,0)
  guard.profile=false
  await assert.rejects(a.input(h,2,'\r'),/PROFILE_CHANGED/)
  guard.profile=true
  assert.equal(guard.submits,0)
  await a.input(h,2,'\r')
  await assert.rejects(a.input(h,2,'\r'),/TERMINAL_STALE/)
  assert.equal(guard.submits,1)
  assert.equal(guard.checks,2)
  assert.equal(Buffer.concat(writes).toString(),prompt+'한글\r')
  procs[0].onData(Buffer.from('한글 출력'))
  const snap=a.sessions(target.runId)[0]
  assert.ok(snap.submitted&&snap.placed)
  assert.equal(Buffer.from(snap.read(0).data,'base64').toString(),'한글 출력')
  assert.throws(()=>snap.read(9),/TERMINAL_STALE/)
  await assert.rejects(a.adopt(h,JSON.stringify(proposed).replace('file.ts','other.ts')),/CODEX_OUT_OF_SCOPE/)
  await a.adopt(h,JSON.stringify(proposed))
  assert.deepEqual((await answer).edits,proposed.edits)
  assert.doesNotMatch(JSON.stringify([...log.values()]),/한글|Updated|file\.ts|lease|session|owner/)
})

test('explicit browser/native transfers preserve one PTY and fence stale input, parked leases and output reads',async t=>{
  const {a,b,target,writes,procs,post,grant,guard}=await fixture(t)
  const {id}=await post('attach',grant)
  await t.waitFor(async()=>assert.equal((await post('attach',grant)).state,'running'))
  await post('input',{id,sequence:1,data:'web'})
  const send={id,target,destination:'native'}
  await post('park',send,403,{...pc,'sec-fetch-site':'cross-site'})
  await post('park',{...send,target:{...target,call:randomUUID()}},409)
  const saved=await post('park',send)
  assert.deepEqual(Object.keys(saved),['expires'])
  await post('input',{id,sequence:2,data:'old tab'},404)
  assert.equal(a.status(target),'parked')
  await assert.rejects(a.resume({...target,call:randomUUID()}),/TERMINAL_GONE/)
  const h=await a.resume(target)
  assert.equal(h.session,id)
  assert.equal(h.input,1)
  await assert.rejects(b.resume(target),/TERMINAL_GONE/)
  await a.input(h,2,'native')
  const stale=a.sessions(target.runId)[0]
  const {code}=a.park(h,'web')
  assert.throws(()=>stale.read(0),/TERMINAL_STALE/)
  await assert.rejects(a.resume(target),/TERMINAL_GONE/)
  const receive={...grant,lease:code}
  await post('reattach',{...receive,target:{...target,attempt:randomUUID()}},409)
  const resumed=await post('reattach',receive)
  assert.equal(resumed.input,2)
  assert.equal(resumed.id,id)
  await post('reattach',receive,409)
  await post('input',{id,sequence:3,data:'again'})
  await post('park',send)
  const h2=await a.resume(target)
  assert.ok(h2.generation>h.generation)
  await assert.rejects(a.input(h,4,'stale'),/TERMINAL_STALE/)
  assert.throws(()=>stale.read(0),/TERMINAL_STALE/)
  await a.input(h2,4,'\x1b[A')
  assert.equal(Buffer.concat(writes).toString(),'webnativeagain\x1b[A')
  assert.equal(procs.length,1)
  assert.equal(guard.closed,0)
})

test('private browser parking does not grant native access',async t=>{
  const {a,target,post,grant}=await fixture(t)
  const {id}=await post('attach',grant)
  await t.waitFor(async()=>assert.equal((await post('attach',grant)).state,'running'))
  const {lease}=await post('park',{id})
  assert.equal(a.status(target),'busy')
  await assert.rejects(a.resume(target),/TERMINAL_GONE/)
  await assert.rejects(a.attach(target),/TTY_IN_USE/)
  assert.equal((await post('reattach',{...grant,lease})).id,id)
})

test('closing a native window cancels a delayed Enter, permits explicit reconnect, never replays pending input',async t=>{
  const hold=Promise.withResolvers<void>(),stage=Promise.withResolvers<void>()
  let n=0
  const {a,b,guard,target,writes,procs}=await fixture(t,{beforeSend:async()=>{
    if(++n===2){stage.resolve();await hold.promise}
  }})
  const h=await a.attach(target)
  await a.place(h)
  const submit=a.input(h,1,'\r')
  await stage.promise
  await assert.rejects(a.input(h,1,'\r'),/TERMINAL_BUSY/)
  a.dispose()
  assert.equal(b.status(target),'parked')
  const h2=await b.resume(target)
  hold.resolve()
  await assert.rejects(submit,/TERMINAL_GONE/)
  assert.equal(procs.length,1)
  assert.equal(guard.closed,0)
  assert.equal(guard.submits,0)
  assert.equal(h2.input,0)
  assert.notEqual(writes.at(-1)?.toString(),'\r')
  await b.input(h2,1,'\r')
  assert.equal(guard.submits,1)
  await b.close(h2)
  assert.equal(guard.closed,1)
})

test('run, role, attempt, provider and automation guards apply on every native access',async t=>{
  const {a,target,guard,run,writes,role}=await fixture(t)
  await assert.rejects(a.attach({...target,call:randomUUID()}),/TTY_CALL_CHANGED/)
  const h=await a.attach(target)
  const old=a.sessions(target.runId)[0]
  guard.control=false
  assert.deepEqual(a.sessions(target.runId),[])
  assert.throws(()=>old.read(0),/LIVE_CONTROL_DENIED/)
  guard.control=true
  run.input.automation={}
  await assert.rejects(a.input(h,1,'x'),/LIVE_CONTROL_DENIED/)
  delete run.input.automation
  withLocalInference(()=>assert.throws(()=>a.preview(h),/LIVE_CONTROL_DENIED/))
  role.attemptId=randomUUID()
  await assert.rejects(a.input(h,1,'x'),/TERMINAL_STALE/)
  assert.throws(()=>old.read(0),/TERMINAL_STALE/)
  assert.equal(writes.length,0)
})

test('review comments cannot count as independent approval',async t=>{
  const {a,target,answer}=await fixture(t,{task:'review',targetHash:'a'.repeat(64)})
  const h=await a.attach(target)
  await a.place(h)
  await a.input(h,1,'\r')
  await a.adopt(h,'{"verdict":"approved"}')
  await assert.rejects(answer,(error:unknown)=>error instanceof Reissue&&!error.interactive)
})

if(process.platform==='win32'&&process.env.DD_NATIVE_PTY==='1')
  test('Windows native lease writes into a real local ConPTY process and resumes without relaunch',async t=>{
    const {a,b,target,procs}=await fixture(t,{},true)
    const h=await a.attach(target)
    const output=()=>Buffer.from(b.sessions(target.runId)[0].read(0).data,'base64').toString()
    await t.waitFor(()=>assert.ok(Buffer.from(a.sessions(target.runId)[0].read(0).data,'base64').toString().includes('fixture-ready')))
    await a.input(h,1,'K')
    a.dispose()
    const resumed=await b.resume(target)
    await t.waitFor(()=>assert.ok(output().includes('input-4b')))
    await b.input(resumed,2,'\r')
    await t.waitFor(()=>assert.ok(output().includes('input-0d')))
    assert.equal(procs.length,1)
    await b.close(resumed)
  })

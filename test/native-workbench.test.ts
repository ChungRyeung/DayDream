// Workbench protocol and optional Win32 acceptance. A real TeamExecution owns
// the call. The only executable launched in ConPTY is the local Node fixture.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir,mkdtemp,rm,writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test,type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { openPty,type PtyOptions } from '../daemon/conpty.ts'
import { Engine } from '../daemon/engine.ts'
import { launchWorkbench,registerWorkbench } from '../daemon/native-launch.ts'
import { withLocalInference } from '../daemon/provider-policy.ts'
import { pack,unpack } from '../daemon/native-panel.ts'
import { Workbench } from '../daemon/native-workbench.ts'
import { Store } from '../daemon/store.ts'
import { registerStudio } from '../daemon/studio.ts'
import { TeamExecution } from '../daemon/team-run.ts'
import { Problem,type AgentRole,type Team } from '../shared/contracts.ts'

const Fastify=createRequire(new URL('../daemon/package.json',import.meta.url))('fastify') as
  ()=>Parameters<typeof registerStudio>[0]

async function fixture(t:TestContext,real=false) {
  const root=await mkdtemp(join(import.meta.dirname,'m3-workbench-'))
  const [home,dir,registry]=['private','work','registry'].map(key=>join(root,key))
  for(const path of [home,dir,registry])await mkdir(path)
  const original='export const n=1\n'
  await writeFile(join(dir,'f.ts'),original)
  const store=new Store(home)
  const never=async()=>assert.fail('Unexpected model dispatch')
  const engine=new Engine(store,home,never,registry)
  const role:AgentRole={id:'code',provider:'codex',model:'fixture',required:true,files:['f.ts'],
    state:'running',attemptId:randomUUID()}
  const team:Team={
    roles:{code:role,plan:{...role,id:'plan',state:'queued',attemptId:randomUUID()}},
    comments:[],reviews:[],candidates:[],attempts:[],calls:0,maxCalls:8,
    usage:{input:0,output:0,cached:0,unknown:0},minSuccess:1,waitMs:0,
    planHash:'b'.repeat(64),proceed:false,canProceed:false,timeoutSec:60,
  }
  const created=store.create(randomUUID(),{
    dir,base:'current',files:['f.ts'],tests:[],goal:'M3 local fixture',
    scope:'proposal_only',recipe:'plan-and-code',expectedHash:'a'.repeat(64),allowSend:true,
  },{team})
  const run=store.advance(created.id,{state:'running'})
  const controller=new AbortController()
  const execution=new TeamExecution(run,{store,model:never,authorize:never,signal:controller.signal,
    registry:()=>{},locks:new Set()})
  engine.slots.set(run.id,{team:execution,controller,done:Promise.resolve()})
  const app=Fastify(),procs:PtyOptions[]=[],writes:Buffer[]=[],output:Buffer[]=[]
  let exits=0
  const factory=registerStudio(app,home,{
    spec:async()=>({executable:'fixture',args:[],env:{}}),
    open:async opts=>{
      procs.push(opts)
      if(!real)return {pid:1,write:data=>writes.push(data),resize(){},close(){exits++;opts.onExit(0)}}
      const root=process.env.SystemRoot||'C:\\Windows'
      const session=await openPty({...opts,
        onData:b=>{output.push(b);opts.onData(b)},onExit:code=>{exits++;opts.onExit(code)},
        executable:process.execPath,env:{SystemRoot:root,WINDIR:root,PATH:join(root,'System32')},
        args:['-e',[
          'if(!process.stdin.isTTY || !process.stdout.isTTY) process.exit(55)',
          'process.stdin.setRawMode(true)',
          'process.stdin.on("data",b=>process.stdout.write("received-"+b.toString("hex")+"\\n"))',
          'process.stdout.write("local-cli-ready\\n")',
          'setTimeout(()=>process.exit(0),45000)'
        ].join(';')]})
      return {pid:session.pid,write:data=>{writes.push(data);session.write(data)},
        resize:session.resize.bind(session),close:session.close.bind(session)}
    },
  },engine)
  t.after(async()=>{
    controller.abort()
    execution.live.close()
    engine.slots.delete(run.id)
    await app.close()
    await engine.stop()
    engine.close()
    store.close()
    await rm(root,{recursive:true,force:true})
  })
  const tty=execution.live.tty
  tty.rearm(role,true)
  const result=tty.invoke(role,{cwd:dir,files:[{path:'f.ts',content:original}],instruction:'Update n to 2',
    signal:controller.signal,onSession(){},model:'fixture'},never,true,true,
    {provider:'codex',available:true,auth:'chatgpt',local:false,models:['fixture'],
      profileId:'fixture',version:'1',reasons:[]})
  void result.catch(()=>{})
  return {app,engine,factory,run,result,procs,writes,exits:()=>exits,output:()=>Buffer.concat(output).toString()}
}

function controller(f:Awaited<ReturnType<typeof fixture>>){
  const stream:string[][]=[]
  const terminal=f.factory()
  const work=new Workbench(f.engine,terminal,{send:line=>stream.push(line.trimEnd().split('\t')),busy:()=>false})
  work.start()
  const latest=(kind:string)=>{
    const row=stream.findLast(r=>r[0]===kind)
    assert.ok(row,'missing '+kind)
    return row
  }
  const form=()=>{
    const [,version,title,body,n,...rest]=latest('FORM')
    const values:string[]=[],labels:string[]=[]
    let pos=0
    for(let i=0;i<Number(n);i++){
      values.push(unpack(rest[pos+2]))
      pos+=4+Number(rest[pos+3])*2
    }
    const buttons=Number(rest[pos++])
    for(let i=0;i<buttons;i++)labels.push(unpack(rest[pos+i*2]))
    return {version,title:unpack(title),body:unpack(body),values,labels}
  }
  const act=async(label:string,override?:string[])=>{
    const p=form(),idx=p.labels.indexOf(label)
    const nav=/^n(?:\d|1[0-4])$/.test(label)
    assert.ok(nav||idx>=0,p.title+' missing button '+label+' ('+p.labels.join(', ')+')')
    await work.receive(['ACT',p.version,...(nav?[label]:[String(idx),...(override??p.values).map(pack)])].join('\t'))
  }
  const key=(value:string,n=1,version=form().version)=>work.receive(['KEY',version,n,pack(value)].join('\t'))
  const pick=(i:number)=>work.receive(['PICK',latest('RESET')[1],i].join('\t'))
  return {stream,work,terminal,act,key,pick,latest,form}
}

test('M4 editor, focus, inspector, independent CLI and web handoff share only the selected workflow',async t=>{
  const f=await fixture(t)
  const {work,act,key,latest,form,stream,pick}=controller(f)
  t.after(()=>work.dispose())
  assert.deepEqual(latest('LAYOUT').slice(1),['39','41','100','0','0'])
  await act('선택한 실행 열기')
  await act('n3')
  await act('CLI 연결')
  assert.equal(f.procs.length,1)
  await act('n7')
  const edit=async(kind:string,i=0,x=0,y=0,j=0)=>work.receive(['EDIT',form().version,kind,i,x,y,j].join('\t'))
  const vis=latest('VIS')
  assert.equal(vis[2],'board')
  assert.ok(Number(vis[4])>2)
  assert.equal(vis[1],form().version)
  await edit('move',0,32,19)
  assert.equal(Number(latest('VIS')[6]),Number(vis[6])+32)
  await edit('undo')
  assert.equal(latest('VIS')[6],vis[6])
  await edit('toggle',1)
  assert.equal(latest('VIS')[15],'1')
  await edit('connect',0,0,0,1)
  assert.match(form().body,/비어 있는 호환 입력이 없습니다/)
  await act('n8')
  assert.ok(form().title.includes('집중'),form().title)
  await act('n11')
  assert.ok(form().labels.includes('개인 봇'))
  await act('n9')
  assert.equal(unpack(latest('G')[1]),'standalone')
  await pick(1)
  assert.ok(form().title.includes('구현'))
  await act('n3')
  assert.equal(unpack(latest('G')[1]),f.run.id)
  assert.equal(f.procs.length,1)
  await act('직접 입력')
  const prev=form().version
  await act('n6')
  await key('never forward',1,prev)
  await act('배치 / Layout')
  await act('저장 / Save',['en','43','48','125','yes'])
  assert.deepEqual(latest('LAYOUT').slice(1),['43','48','125','1','1'])
  await act('배치 보관함')
  await act('이름으로 저장',['Pilot'])
  await act('배치 / Layout')
  await act('기본 / Reset')
  await act('배치 보관함')
  await act('불러오기')
  assert.deepEqual(latest('LAYOUT').slice(1),['43','48','125','1','1'])
  await act('n13')
  await act('검색',[f.run.id,...form().values.slice(1)])
  assert.equal(form().values.at(-1),f.run.id)
  await act('실행 열기')
  assert.equal(unpack(latest('G')[1]),f.run.id)
  await act('n6')
  await act('웹 버전으로 복귀')
  assert.ok(form().body.includes(f.run.id))
  assert.equal(f.writes.length,0)
  const n=stream.filter(r=>r[0]==='VIS').length
  await edit('delete')
  assert.match(form().body,/NATIVE_FORM_EXPIRED/)
  assert.equal(stream.filter(r=>r[0]==='VIS').length,n)
})

test('M5 resources show even before a run, require explicit confirmation and persist a custom policy',async t=>{
  const f=await fixture(t)
  const {work,act,latest,form}=controller(f)
  t.after(()=>work.dispose())
  await act('n14')
  await t.waitFor(()=>assert.equal(latest('VIS')[2],'resources'),{timeout:6000})
  assert.equal(latest('VIS')[1],form().version)
  await act('정책 설정')
  await act('한도 확인',['custom'])
  await act('다음',['3','4','2','1','2','5'])
  await act('변경 검토',['90','512','95','128','0'])
  assert.equal(f.engine.store.find('resource-policy-v1','desktop'),undefined)
  await act('저장 · 적용')
  assert.match(form().title,/저장 완료/)
  assert.equal(f.engine.store.read<{limits:{sessions:number}}>('resource-policy-v1','desktop').limits.sessions,5)
  await act('자원 현황')
  await act('역할 · 대기열')
  assert.equal(f.procs.length,0)
})

test('M4 standalone local terminal can be parked and resumed without adopting a role',async t=>{
  const f=await fixture(t)
  const {work,act,key,latest,form,terminal}=controller(f)
  t.after(()=>work.dispose())
  await act('n9')
  await act('역할 선택',['code','100','28'])
  await act('CLI 열기')
  await t.waitFor(()=>{
    work.tick(true)
    assert.ok(form().labels.includes('직접 입력'),form().body)
  })
  const first=terminal.independent()[0].link
  assert.equal(first.role,'code')
  assert.equal(terminal.sessions(f.run.id).length,0)
  assert.equal(unpack(latest('G')[1]),'standalone')
  await act('크기 변경',['code','98','29'])
  assert.equal(terminal.independent()[0].link.cols,98)
  await act('직접 입력')
  await key('local')
  assert.equal(f.writes.join(''),'local')
  await act('독립 CLI')
  await act('보관')
  assert.ok(terminal.independent()[0].parked)
  await act('이어받기')
  const resumed=terminal.independent()[0].link
  assert.equal(resumed.session,first.session)
  assert.notEqual(resumed.generation,first.generation)
  await assert.rejects(terminal.input(first,2,'x'),/TERMINAL_STALE/)
  await act('종료')
  assert.equal(f.procs.length,1)
})

test('M3 workbench binds the selected workflow, sends only explicit keys, displays output and accepts a scoped proposal',async t=>{
  const f=await fixture(t)
  const {work,act,key,latest,form,stream}=controller(f)
  try {
    await act('선택한 실행 열기')
    assert.ok(form().title.includes('실행 현황'))
    assert.equal(unpack(latest('G')[1]),f.run.id)
    await act('n4')
    assert.ok(form().labels.includes('역할 개입'))
    await act('n3')
    assert.equal(f.procs.length,0)
    await act('CLI 연결')
    assert.equal(f.procs.length,1)
    assert.ok(latest('B'))
    await act('작업 미리보기')
    assert.match(form().body,/Update n to 2/)
    assert.equal(f.writes.length,0)
    await act('CLI에 배치')
    assert.doesNotMatch(Buffer.concat(f.writes).toString(),/[\r\n]/)
    await act('직접 입력')
    await key('한')
    assert.deepEqual(latest('ACK').slice(1),[form().version,'1'])
    await key('\r',2)
    assert.equal(Buffer.concat(f.writes).toString().split('\r').length,2)
    assert.deepEqual(latest('ACK').slice(1),[form().version,'2'])
    f.procs[0].onData(Buffer.from('로컬 응답'))
    work.tick(true)
    assert.equal(unpack(latest('P').at(-1)!), '로컬 응답')
    await act('n3')
    await act('결과 채택')
    const proposed={summary:'Updated',question:'',edits:[{path:'f.ts',content:'export const n=2\n'}]}
    await act('채택',[JSON.stringify(proposed)])
    assert.deepEqual((await f.result).edits,proposed.edits)
    assert.ok(stream.some(r=>r[0]==='U'))
  }finally{work.dispose()}
})

test('M3 changes selection during direct input and rejects old panel keys. Window reopening resumes the same session',async t=>{
  const f=await fixture(t)
  const w=controller(f)
  try{
    await w.act('선택한 실행 열기')
    await w.act('n3')
    await w.act('CLI 연결')
    await w.act('직접 입력')
    const version=w.form().version
    await w.key('A')
    await w.pick(1)
    assert.equal(w.latest('S')[1],'1')
    await w.key('B',2,version)
    assert.equal(Buffer.concat(f.writes).toString(),'A')
  }finally{w.work.dispose()}
  const next=controller(f)
  try{
    await next.act('선택한 실행 열기')
    await next.act('n3')
    await next.act('이어받기')
    await next.act('직접 입력')
    await next.key('C')
    assert.equal(Buffer.concat(f.writes).toString(),'AC')
    assert.equal(f.procs.length,1)
    assert.equal(f.exits(),0)
    await next.key('C')
    assert.equal(Buffer.concat(f.writes).toString(),'AC')
    assert.match(next.form().body,/TERMINAL_STALE/)
  }finally{next.work.dispose()}
})

test('M3 disallows foreign list values, unexpected fields and direct input on ordinary forms',async t=>{
  const f=await fixture(t)
  const {act,work,key,form}=controller(f)
  try{
    await act('선택한 실행 열기',[randomUUID()])
    assert.match(form().body,/NATIVE_FORM_EXPIRED/)
    await act('n0')
    await act('선택한 실행 열기',[f.run.id,'extra'])
    assert.match(form().body,/NATIVE_FORM_EXPIRED/)
    await key('\r')
    assert.match(form().body,/TERMINAL_STALE/)
    assert.deepEqual(f.procs,[])
  }finally{work.dispose()}
})

test('M3 daemon accepts launch only from the local CLI with an empty body and one viewer at a time',async t=>{
  const f=await fixture(t)
  let launches=0,closed=false
  const gate=Promise.withResolvers<void>()
  f.app.setErrorHandler((e,_,reply)=>reply.code(e instanceof Problem?e.status:500)
    .send({error:e instanceof Problem?e.message:'Unexpected'}))
  registerWorkbench(f.app,f.engine,f.factory,async (engine,term)=>{
    assert.equal(engine,f.engine)
    launches++
    await gate.promise
    closed=false
    return {processId:1,get closed(){return closed},close(){closed=true;term.dispose()}}
  })
  const send=async(status:number,headers:Record<string,string>={},payload:object={})=>{
    const res=await f.app.inject({method:'POST',url:'/api/native/workbench',payload,headers})
    assert.equal(res.statusCode,status)
    if(status===200)assert.deepEqual(res.json(),{opened:true,protocol:3})
  }
  for(const headers of [{origin:'http://127.0.0.1'},{'sec-fetch-site':'same-origin'},
      {'x-canvas-retry':'1'},{'x-canvas-recorded':'1'}] as Record<string,string>[])await send(403,headers)
  await withLocalInference(()=>send(403))
  await send(400,{},{command:'enter'})
  await send(400,{},{runId:f.run.id})
  assert.equal(launches,0)
  const opening=send(200)
  try{
    await t.waitFor(()=>assert.equal(launches,1))
    await send(409)
  }finally{gate.resolve()}
  await opening
  await send(409)
  assert.equal(launches,1)
  assert.equal(f.procs.length,0)
  await f.app.close()
  assert.equal(closed,true)
})

if(process.platform==='win32'&&process.env.DD_NATIVE_M3==='1'){
  test('M3 real Win32 workbench buttons send direct input into the same Windows ConPTY after reopen',async t=>{
    const f=await fixture(t,true)
    for(const phase of ['open','resume']){
      const native=await launchWorkbench(f.engine,f.factory())
      try{
        assert.ok(native.processId&&!native.closed)
        await promisify(execFile)('pwsh.exe',['-NoProfile','-NonInteractive','-File',
          join(import.meta.dirname,'../migration/m3/smoke.ps1'),'-ChildId',String(native.processId),'-Mode',phase],
          {windowsHide:true,timeout:15000})
        await t.waitFor(()=>assert.ok(f.output().includes(phase==='open'?'received-4b':'received-5a')))
        assert.equal(f.procs.length,1)
        assert.equal(f.exits(),0)
      }finally{native.close()}
      await t.waitFor(()=>assert.ok(native.closed))
    }
    assert.equal(Buffer.concat(f.writes).toString(),'KZ')
  })
}

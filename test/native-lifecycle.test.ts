// A single M3 protocol run with real planning, checker, review, journal and files.
// Both the provider and PTY are deterministic in-memory stand-ins.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {createRequire} from 'node:module'
import {join,relative} from 'node:path'
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises'
import {Store} from '../daemon/store.ts'
import {Engine} from '../daemon/engine.ts'
import {Workbench} from '../daemon/native-workbench.ts'
import {pack,unpack} from '../daemon/native-panel.ts'
import {registerStudio} from '../daemon/studio.ts'
import {registerPc} from '../daemon/pc-controls.ts'
import type {PtyOptions} from '../daemon/conpty.ts'
import {active} from '../shared/contracts.ts'
import {resources,presets} from '../daemon/resource-policy.ts'

const Fastify=createRequire(new URL('../daemon/package.json',import.meta.url))('fastify') as
  ()=>Parameters<typeof registerStudio>[0]

const m9=process.env.DAYDREAM_M9==='1'
const m8=m9||process.env.DAYDREAM_M8==='1'
test(m9?'M9 migrated profile, original project, participation, backup and Undo':m8?'M8 participating CLI to approval, backup and Undo':process.env.DAYDREAM_M7==='1'
  ?'M7 one workflow from direct coding through tests, review, approval, backup, apply and Undo'
  :process.env.DAYDREAM_M6==='1'
  ?'M6 one workflow from direct coding through tests and review, original stays locked'
  :'M3 one workflow from direct coding through test approval, final review, apply and Undo',async t=>{
  const root=await mkdtemp(join(import.meta.dirname,'m3-cycle-'))
  const dir=join(root,'work')
  const profile=m9?process.env.LOCALAPPDATA!:root
  if(m9)assert.match(relative(import.meta.dirname,profile),/^cutover-[a-z0-9]{6}$/i)
  const home=join(profile,m9?'legacy':'state'),registry=join(profile,m9?'AgentCanvas-ownership':'locks')
  for(const folder of m9?[dir]:[dir,home,registry])await mkdir(folder)
  const original='export const sum = (x,y) => x - y\n'
  const fixed='export const sum = (x,y) => x + y\n'
  const tests="import {sum} from './sum.mjs'\nimport test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('sum',()=>assert.equal(sum(1,2),3))\n"
  const extra=tests+"test('zero',()=>assert.equal(sum(0,4),4))\n"
  const files=['sum.mjs','sum.test.mjs']
  const disk=()=>Promise.all(files.map(file=>readFile(join(dir,file),'utf8')))
  await writeFile(join(dir,files[0]),original)
  await writeFile(join(dir,files[1]),tests)
  const store=new Store(home)
  if(!m9&&(m8||process.env.DAYDREAM_M6==='1'||process.env.DAYDREAM_M7==='1'))process.env.DAYDREAM_M6_ROOT=root
  const engine=new Engine(store,home,async req=>{
    if(req.task==='plan')return {summary:'Use addition.',edits:[]}
    if(req.task==='review')return {summary:'Checked both files.',edits:[],verdict:'approved',
      targetHash:req.targetHash,reviewedPaths:req.files.map(x=>x.path),findings:[]}
    assert.ok(req.readOnly?.includes(files[0]),'Implementation must come from the selected CLI')
    return {summary:'Add a regression test.',edits:[{path:files[1],content:extra}]}
  },registry)
  const app=Fastify()
  registerPc(app,engine,randomUUID(),()=>assert.fail(),()=>assert.fail())
  const sessions:PtyOptions[]=[],writes:Buffer[]=[]
  const terminal=registerStudio(app,home,{
    spec:async()=>({executable:'fixture',args:[],env:{}}),
    open:async opts=>{
      sessions.push(opts)
      return {pid:1,resize(){},close(){opts.onExit(0)},write:b=>writes.push(b)}
    },
  },engine)()
  const latest:Record<string,string[]>=Object.create(null)
  const work=new Workbench(engine,terminal,{busy:()=>false,send(frame){
    const row=frame.trimEnd().split('\t')
    latest[row[0]]=row
  }})
  t.after(async()=>{
    work.dispose()
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(root,{recursive:true,force:true})
  })
  const body=()=>unpack(latest.FORM[3])
  async function act(label:string,changes:Record<string,string>={},confirm=false){
    const [,rev,title,,count,...row]=latest.FORM
    if(/^n(?:[0-6]|14)$/.test(label))return work.receive(['ACT',rev,label].join('\t'))
    let pos=0
    const values=Array.from({length:Number(count)},()=>{
      const key=unpack(row[pos]),value=changes[key]??unpack(row[pos+2])
      pos+=4+Number(row[pos+3])*2
      return pack(value)
    })
    const labels=Array.from({length:Number(row[pos])},(_,i)=>unpack(row[pos+1+i*2]))
    const index=labels.indexOf(label)
    assert.ok(index>=0,unpack(title)+' → '+label+' / '+labels.join(',')+' / '+body().slice(0,400))
    assert.equal(!!unpack(row[pos+2+index*2]),confirm,label)
    await work.receive(['ACT',rev,index,...values].join('\t'))
  }
  work.start()
  await act('새 작업')
  await act('역할과 모델',{'작업 폴더':dir,'템플릿':'fix-and-test','요청':'Use addition.','허용 파일':files[0],'기존 테스트':files[1]})
  await act('역할 설정',{'역할 선택':'fix'})
  await act('역할에 반영',{'참여 방식':'direct'})
  await act('전송 계획 확인')
  assert.match(body(),/직접 CLI  fix/)
  const policy=resources(store)
  policy.configure(0,'custom',{...presets.balanced,runs:1})
  const release=await policy.acquire({kind:'agent',run:'other',role:'hold',provider:'test',local:false},new AbortController().signal)
  await act('전송 동의 후 실행',{},true)
  const id=unpack(latest.G[1])
  const run=()=>store.get(id)
  await t.waitFor(()=>assert.ok(policy.snapshot().waiting.some(t=>t.run===id&&t.why==='runs')),{timeout:10000})
  work.tick(true)
  assert.ok(latest.G.some(x=>x===pack('대기 · 동시 실행 < 1')))
  assert.equal(sessions.length,0)
  assert.equal(run().team?.calls,0)
  const node=run().input.graph!.nodes.findIndex(n=>n.id==='fix')
  const waitingRole=policy.snapshot().waiting.find(t=>t.run===id)!.role
  const other=run().input.graph!.nodes.findIndex(n=>n.id!==waitingRole)
  await work.receive(['PICK',latest.RESET[1],other].join('\t'))
  await act('n14')
  await act('역할 · 대기열')
  assert.match(body(),/동시 실행 < 1/)
  await act('실행과 역할 열기')
  assert.equal(run().input.graph!.nodes[Number(latest.S[1])].id,waitingRole)
  assert.equal(run().team?.calls,0)
  release()
  await t.waitFor(()=>assert.ok(engine.slots.get(id)?.team?.live.tty.snapshot(true).turns.some(x=>x.role==='fix'&&x.interactive),
    run().phase+' '+run().reason),{timeout:10000})
  work.tick()
  await work.receive(['PICK',latest.RESET[1],node].join('\t'))
  await act('참여 CLI')
  await act('CLI 연결',{},true)
  assert.equal(sessions.length,1,body())
  assert.equal(policy.snapshot().active.filter(t=>t.run===id&&t.role==='fix'&&t.kind==='session').length,1)
  assert.equal(policy.snapshot().waiting.length,0)
  await act('n14')
  await act('역할 · 대기열')
  const session=policy.snapshot().active.find(t=>t.run===id&&t.kind==='session')!
  await act('실행과 역할 열기',{'작업':String(session.id)})
  assert.equal(Number(latest.S[1]),node)
  await act('참여 CLI')
  assert.equal(sessions.length,1)
  await act('작업 미리보기')
  assert.ok(body().includes('sum.mjs'))
  await act('CLI에 배치',{},true)
  assert.doesNotMatch(Buffer.concat(writes).toString(),/[\r\n]/)
  await act('직접 입력')
  await work.receive(['KEY',latest.FORM[1],1,pack('\r')].join('\t'))
  assert.equal(writes.at(-1)?.toString(),'\r')
  const proposal=JSON.stringify({summary:'Implemented addition.',question:'',edits:[{path:files[0],content:fixed}]})
  sessions[0].onData(Buffer.from(proposal))
  work.tick(true)
  assert.equal(unpack(latest.P.at(-1)!),proposal)
  await act('n3')
  await act('결과 채택')
  await act('채택',{'채택할 결과':proposal},true)
  assert.equal(unpack(latest.FORM[2]),'결과 전달 완료',body())
  let checks=0
  for(;;){
    await t.waitFor(()=>{
      const r=run()
      assert.ok(r.state==='waiting_tool_approval'&&!r.tool?.outcome||!active.includes(r.state)&&!engine.slots.has(id),r.phase)
    },{timeout:25000,interval:35})
    const r=run()
    if(r.state!=='waiting_tool_approval')break
    assert.ok(++checks<=8)
    assert.notEqual(r.tool?.command[0],'paid.node')
    await act('n4')
    await act('검사·도구 요청')
    assert.ok(body().includes(r.tool!.fingerprint))
    await act('이번만 허용',{},true)
  }
  assert.ok(checks>0)
  assert.equal(run().state,'waiting_approval',run().phase+' '+run().reason)
  await act('n5')
  const reviewHash=run().review!.reviewHash
  assert.ok(body().includes(reviewHash))
  assert.ok(body().includes(store.patch(id)))
  assert.deepEqual(await disk(),[original,tests])
  if(m8||process.env.DAYDREAM_M7==='1')assert.match(body(),m9?/M9.*원본 프로젝트/:m8?/M8/:/M7/)
  if(!m8&&process.env.DAYDREAM_M6==='1'&&process.env.DAYDREAM_M7!=='1'){
    assert.match(body(),/M6 격리 실행/)
    await assert.rejects(engine.writer.apply('blocked',id,{} as never),/M6_ORIGINAL_DISABLED/)
    assert.equal(store.keys('receipt').length,0)
    assert.deepEqual(await disk(),[original,tests])
    return
  }
  await act('승인 조건 확인')
  await act('승인 및 적용',{},true)
  assert.deepEqual(await disk(),[fixed,extra],body().slice(0,350))
  const receipt=engine.writer.receipt(run().receiptId!)
  assert.ok(receipt.backupHash)
  assert.equal(receipt.reviewHash,reviewHash)
  if(m8||process.env.DAYDREAM_M7==='1'){
    await act('n6')
    await act('승인 · 파일 · 복구')
    assert.ok(body().includes(receipt.id),body().slice(0,300))
    await act('영수증 · 복구 · Undo')
  }else await act('n5')
  await act('Undo 검토')
  await act('백업으로 복원',{},true)
  assert.deepEqual(await disk(),[original,tests])
  assert.equal(engine.writer.receipt(receipt.id).state,'undone')
  assert.equal(store.list().length,1)
  assert.equal(store.keys('receipt').length,1)
})

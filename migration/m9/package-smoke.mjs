// Parent test runner uses the build machine Node. The release child inherits
// just a Windows system PATH and a brand-new local app data directory.
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync,existsSync,mkdirSync,writeFileSync,renameSync} from 'node:fs'
import {join,dirname,resolve} from 'node:path'
import assert from 'node:assert/strict'
import {setTimeout as sleep} from 'node:timers/promises'

const root=resolve(process.argv[2])
const work=dirname(root)
assert.match(work,/\\pilot-m9-[a-f0-9-]{36}$/)
const local=join(work,'local')
const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,
  ComSpec:process.env.ComSpec,OS:'Windows_NT',PATH:join(process.env.SystemRoot,'System32'),
  USERPROFILE:process.env.USERPROFILE,TEMP:work,TMP:work,LOCALAPPDATA:local,AC_V43_LIVE:'off'}
const project=join(work,'한글 project')
mkdirSync(local)
mkdirSync(project)
writeFileSync(join(project,'example.mjs'),'export const a = 1\n')
writeFileSync(join(project,'example.test.mjs'),'import "./example.mjs"\n')
const exe=join(root,'DayDream.exe')
const invoke=(...args)=>{
  const r=spawnSync(exe,args,{cwd:project,env,windowsHide:true,encoding:'utf8',timeout:45000})
  if(r.status!==0)throw Error(String(args[0])+' '+r.status+' '+(r.stderr||'').slice(0,240))
  return r.stdout
}
const check=(...args)=>JSON.parse(invoke(...args))
const manifest=readFileSync(join(root,'SHA256SUMS.txt'),'utf8').trim().split('\n')
for(const row of manifest){
  const [,hash,path]=row.match(/^([a-f0-9]{64})  (.+)$/)
  assert.ok(!path.startsWith('/')&&!path.includes('..'))
  assert.equal(createHash('sha256').update(readFileSync(join(root,path))).digest('hex'),hash)
}
console.log('PASS checksums',manifest.length)
const info=check('doctor')
assert.ok(info.verified&&info.files===manifest.length-1)
assert.equal(info.version,'1.1.0')
assert.ok(invoke('--version').includes(info.version))
assert.equal(invoke('cli','--version'),invoke('--version'))
assert.equal(existsSync(join(local,'ac')),false)
const runtime=join(root,'runtime/node.exe')
// A deployment without the adapter still opens a project. The full UI
// must refuse the same incomplete package before opening any user DB.
renameSync(runtime,runtime+'.hidden')
try{
  const started=performance.now()
  const result=check('check',project)
  assert.ok(result.ok&&result.files===2&&result.nodes>0)
  console.log('PASS project without Node, files',result.files,'nodes',result.nodes,'ms',Math.round(performance.now()-started))
  assert.throws(()=>invoke('workbench'),/PACKAGE_INVALID/)
  assert.equal(existsSync(join(local,'ac')),false)
}finally{renameSync(runtime+'.hidden',runtime)}
const cold=[],full=[]
for(let i=0;i<4;i++){
  const t=performance.now()
  check('check',project)
  const u=performance.now()
  check('doctor')
  if(i){cold.push(u-t);full.push(performance.now()-u)}
}
console.log('Median offline open / all payload verification ms',...[cold,full].map(a=>a.sort((a,b)=>a-b)[1].toFixed(2)))
assert.equal(check('migrate','status').state,'empty')
assert.throws(()=>invoke('--enable-webhook','workbench'))
assert.equal(check('migrate','status').state,'empty')
const activated=check('migrate','activate')
assert.equal(activated.state,'active')
assert.equal(check('migrate','verify').state,'active')
assert.equal(check('cli','help','--json').commands.length,32)
console.log('PASS fresh activation, verified backup, CLI')
let online=false
try{
  invoke('workbench',project)
  online=true
  await sleep(900)
  assert.throws(()=>invoke('workbench',project))
  const url=new URL(check('web','--no-open','--json').url)
  assert.equal(url.origin,'http://127.0.0.1:8765')
  const headers={origin:url.origin,'sec-fetch-site':'same-origin','content-type':'application/json'}
  const ticket=await fetch(url.origin+'/ui/exchange',{method:'POST',headers,body:JSON.stringify({ticket:url.hash.slice(1)})})
  assert.equal(ticket.status,200)
  const {token}=await ticket.json()
  const get=async path=>{
    const r=await fetch(url.origin+'/api/'+path,{headers:{...headers,'x-canvas':token,'sec-fetch-mode':'cors','sec-fetch-dest':'empty'}})
    assert.equal(r.status,200)
    return r.json()
  }
  const health=await get('health')
  assert.equal(health.engine,'M9')
  assert.equal(health.version,info.version)
  assert.equal(health.schedulerActive,false)
  const remote=await get('remote')
  assert.equal(remote.enabled,false)
  assert.equal(remote.mobileVersion,info.version+'-mobile-9')
  assert.equal((await get('ui/resources')).engine,'M9')
  console.log('PASS workbench, duplicate refusal, same daemon web shell, scheduler and remote disabled')
}finally{
  if(online)invoke('down')
}
await sleep(1200)
const report=check('cli','database','inspect','--json')
assert.equal(report.version,2)
assert.ok(!report.reason)
assert.equal(check('migrate','inspect').state,'active')
console.log('PASS clean shutdown and offline reader')
try{
  const startup=check('--enable-automation','cli','up','--json')
  assert.equal(startup.schedulerActive,true)
  assert.equal(startup.engine,'M9')
  console.log('PASS opt-in scheduler with no rules')
}finally{invoke('down')}

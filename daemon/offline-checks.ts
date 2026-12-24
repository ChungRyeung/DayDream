import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { realpathSync, statSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { hashBody, sha } from '../shared/local.ts'
import { runManaged } from './runner.ts'
import { readSelectedFile, type TextFile } from './workspace.ts'
import type { ProjectPolicy } from './project-policy.ts'

// The daemon owns these options. No project file, model, port, user input or
// remote action can name a container image, a Docker endpoint or a mount.
type Kind = 'pytest' | 'vitest'
const profileName=/^[a-z][a-z0-9_-]{0,31}$/
function setupProfiles(){
  const names=(process.env.DAYDREAM_OFFLINE_SETUPS||'').split(',').map(x=>x.trim()).filter(Boolean)
  if(names.length>20||names.some(n=>!profileName.test(n)))throw Error('INVALID_SETUP_PROFILE')
  return [...new Set(names)].sort()
}
// A project can select a preapproved image entry. It cannot supply an
// executable, command line, host path, connection string or arbitrary env.
function projectSetup(files:TextFile[],profiles:string[],precheck:boolean) {
  const config=files.find(f=>f.path==='daydream.check.json')
  if(!config)return {port:3100,setup:'',install:''}
  let value
  try{value=JSON.parse(config.content)}catch{throw Error('INVALID_SETUP_PROFILE')}
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['port','setup','install'].includes(k)))
    throw Error('INVALID_SETUP_PROFILE')
  const {port=3100,setup='',install=''}=value
  if(!['','npm-ci','pip-wheel'].includes(install)||(install&&precheck))throw Error('INVALID_INSTALL_PROFILE')
  if(!Number.isInteger(port)||port<1024||port>65535||typeof setup!=='string'||
      (setup && (!profiles.includes(setup)||precheck)))throw Error('INVALID_SETUP_PROFILE')
  return {port,setup,install}
}
const manifests=(kind:Kind)=>kind==='vitest'?['package.json','package-lock.json']:['requirements.txt']
function installPin(plan:Plan,root:string,files:TextFile[]){
  const names=['daydream.check.json',...manifests(plan.kind)]
  const sealed=names.map(path=>{
    const f=files.find(x=>x.path===path)
    if(!f)throw Error('MISSING_INSTALL_MANIFEST')
    return [path,sha(f.content)]
  })
  const project=projectSetup(files,plan.profiles,false)
  if(plan.kind==='vitest'){
    if(project.install!=='npm-ci'||files.some(x=>/(^|\/)(\.npmrc|npm-shrinkwrap.json)$/i.test(x.path)))
      throw Error('INVALID_INSTALL_PROFILE')
    const lock=JSON.parse(files.find(x=>x.path==='package-lock.json')!.content)
    if(![2,3].includes(lock.lockfileVersion)||!lock.packages||!Object.hasOwn(lock.packages,''))throw Error('INVALID_DEPENDENCY_LOCK')
    for(const [path,p] of Object.entries<any>(lock.packages)){
      if(path&&(!path.startsWith('node_modules/')||path.includes('..')||p.link||
        !/^https:\/\/registry\.npmjs\.org\//.test(p.resolved)||!/^sha512-[A-Za-z0-9+/]+=*$/.test(p.integrity)))
        throw Error('INVALID_DEPENDENCY_LOCK')
    }
  }else{
    const lines=files.find(x=>x.path==='requirements.txt')!.content.split(/\r?\n/).map(x=>x.trim()).filter(x=>x&&!x.startsWith('#'))
    if(project.install!=='pip-wheel'||!lines.length||lines.some(x=>!/^[\w.-]+==[\w.+-]+(?: +--hash=sha256:[a-f0-9]{64})+$/.test(x)))
      throw Error('INVALID_DEPENDENCY_LOCK')
  }
  const data={root:realpathSync.native(root),kind:plan.kind,image:plan.image,bootstrap:hashBody(plan.bootstrap),sealed,...project}
  return {...data,approval:hashBody(data)}
}
export async function dependencyPreview(root:string,kind:Kind){
  const plan=offlinePlan(kind)
  if(!plan)throw Error('OFFLINE_IMAGE_REQUIRED')
  const files=await Promise.all(['daydream.check.json',...manifests(kind)].map(async p=>(await readSelectedFile(root,p)).file))
  return installPin(plan,root,files)
}
export function installationMode(files:TextFile[]){
  const config=files.find(f=>f.path==='daydream.check.json')
  if(!config)return false
  try{return !!JSON.parse(config.content)?.install}catch{return false}
}
export function approvedInstall(plan:Plan|undefined,files:TextFile[],policy:ProjectPolicy|undefined){
  if(!installationMode(files))return
  if(!plan||!policy?.enabled||policy.packages!=='selected'||policy.runner!==plan.kind)
    throw Error('PROJECT_PACKAGES_DISABLED')
  const pin=installPin(plan,policy.root,files)
  if(!plan.approvals.includes(pin.approval))throw Error('DEPENDENCY_PC_APPROVAL_REQUIRED')
  return pin
}
const pytest = [
  '/usr/local/bin/python', '-I', '-B', '-c',
  [
    'import json, pathlib, sys, subprocess, os, base64',
    'data = json.load(sys.stdin)',
    'for f in data["files"]:',
    ' p = pathlib.Path(f["path"])',
    ' p.parent.mkdir(parents=True, exist_ok=True)',
    ' with p.open("x", encoding="utf-8") as stream: stream.write(f["content"])',
    'for d in ("/tmp/build","/tmp/db","/tmp/cache"): pathlib.Path(d).mkdir()',
    'if data["install"]: subprocess.run([sys.executable,"-I","-m","pip","--isolated","install","--no-index","--find-links=/opt/daydream/wheels","--only-binary=:all:","--no-deps","--no-compile","--no-cache-dir","--require-hashes","--target=/tmp/deps","-r","requirements.txt"],check=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=10)',
    'if data["setup"]: subprocess.run(["/opt/daydream/setup/"+data["setup"]], check=True, stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=8)',
    'pathlib.Path("dd.ini").open("x").write("[pytest]\\nxfail_strict=true\\n")',
    'args = [sys.executable, "-I", "-B", "-c", "import os,sys,pytest;sys.path.extend([os.getcwd(),\\"/tmp/deps\\"]);raise SystemExit(pytest.main(sys.argv[1:]))", "-c","dd.ini","--rootdir=.","--confcutdir=.","-p","no:cacheprovider","--junitxml=/tmp/report.xml","-o","junit_family=xunit1","--"]',
    'p = subprocess.run(args+data["tests"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
    'assert p.returncode in (0,1)',
    'with open("/tmp/report.xml","rb") as f: b = f.read(2097153)',
    'assert 0 < len(b) <= 2097152',
    'print(base64.b64encode(b).decode("ascii"))',
    'sys.exit(p.returncode)',
  ].join('\n'),
]
const vitest = [
  '/usr/local/bin/node','--input-type=module','-e',
  [
    'import fs from "node:fs";import path from "node:path";import {spawnSync} from "node:child_process";',
    'const {files,tests,setup,install}=JSON.parse(fs.readFileSync(0,"utf8"));',
    'for(const f of files){fs.mkdirSync(path.dirname(f.path),{recursive:true});fs.writeFileSync(f.path,f.content,{flag:"wx"})}',
    'for(const d of ["/tmp/cache","/tmp/db","/tmp/build"])fs.mkdirSync(d);',
    'if(install){fs.cpSync("/opt/daydream/npm-cache","/tmp/npm",{recursive:true});if(spawnSync("/usr/local/bin/npm",["ci","--offline","--ignore-scripts","--no-audit","--no-fund","--no-bin-links","--cache=/tmp/npm"],{timeout:10000,stdio:"ignore"}).status!==0)process.exit(2)}',
    'if(setup&&spawnSync("/opt/daydream/setup/"+setup,[],{timeout:8000,stdio:"ignore"}).status!==0)process.exit(2);',
    'const root="/opt/daydream/node_modules/vitest/";',
    'const config={resolve:{alias:{vitest:root+"dist/index.js"}},test:{include:tests,cache:false,allowOnly:false,globals:true,fileParallelism:false}};',
    'fs.writeFileSync("dd.config.mjs","export default "+JSON.stringify(config),{flag:"wx"});',
    'const p=spawnSync(process.execPath,[root+"vitest.mjs","run","--config","dd.config.mjs","--configLoader=native","--reporter=json","--outputFile=/tmp/report.json","--no-watch","--no-cache"],{stdio:"ignore"});',
    'if(![0,1].includes(p.status)||fs.statSync("/tmp/report.json").size>2097152)process.exit(2);',
    'process.stdout.write(fs.readFileSync("/tmp/report.json").toString("base64"));process.exitCode=p.status;',
  ].join('\n'),
]
const fixed = ['--rm','-i','--pull=never','--network=none','--read-only','--no-healthcheck','--cap-drop=ALL',
  '--security-opt=no-new-privileges','--user=65534:65534','--cpus=2','--memory=1024m',
  '--memory-swap=1024m','--pids-limit=96','--ipc=private','--log-driver=none',
  '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=128m,mode=1777',
  '--tmpfs=/suite:rw,noexec,nosuid,nodev,size=32m,mode=1777','--workdir=/suite',
  '--env=HOME=/tmp','--env=CI=1','--env=PYTEST_DISABLE_PLUGIN_AUTOLOAD=1','--env=TMPDIR=/tmp',
  '--env=AC_CLONE_DIR=/suite','--env=AC_BUILD_DIR=/tmp/build','--env=AC_DB_PATH=/tmp/db/test.sqlite',
  '--env=AC_CACHE_DIR=/tmp/cache','--env=XDG_CACHE_HOME=/tmp/cache',
  '--entrypoint=/usr/bin/timeout']
export function offlinePlan(kind:Kind) {
  const image=process.env[kind==='pytest'?'DAYDREAM_OFFLINE_PYTEST_IMAGE':'DAYDREAM_OFFLINE_VITEST_IMAGE']
  if (image===undefined) return undefined
  const approvals=(process.env.DAYDREAM_OFFLINE_APPROVALS??'').split(',').filter(v=>/^[a-f0-9]{64}$/.test(v)).sort()
  return {kind,...dockerRuntime(image),profiles:setupProfiles(),approvals,bootstrap:kind==='pytest'?pytest:vitest}
}
function dockerRuntime(image:string) {
  const path=process.env.DAYDREAM_OFFLINE_DOCKER_EXE
  if(!path||!/^sha256:[a-f0-9]{64}$/.test(image)||!/^([a-z]:[\\/])/i.test(path)) throw Error('OFFLINE_RUNNER_CONFIG')
  const exe=realpathSync.native(path)
  if(exe.toLowerCase()!==path.toLowerCase()||basename(exe).toLowerCase()!=='docker.exe')
    throw Error('OFFLINE_RUNNER_CONFIG')
  const stat=statSync(exe,{bigint:true})
  if(!stat.isFile()||stat.size>256n*1024n*1024n)throw Error('OFFLINE_RUNNER_CONFIG')
  const stamp=[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':')
  if(cache?.exe!==exe||cache.stamp!==stamp)cache={exe,stamp,digest:sha(readFileSync(exe))}
  return {exe,image,cli:cache.digest,flags:fixed}
}
let cache:{exe:string;stamp:string;digest:string}|undefined
type Plan=NonNullable<ReturnType<typeof offlinePlan>>

const nodeArgs=['--permission','--allow-fs-read=.','--allow-fs-read=/tmp/daydream-reporter.mjs',
  '--test','--test-isolation=none','--test-reporter=file:///tmp/daydream-reporter.mjs','--']
const nodeWorker=['/usr/local/bin/node','--input-type=module','-e',[
  'import fs from "node:fs";import path from "node:path";import {spawnSync} from "node:child_process";',
  'const x=JSON.parse(fs.readFileSync(0,"utf8"));',
  'for(const f of x.files){if(!path.resolve(f.path).startsWith("/suite/")||path.normalize(f.path)!==f.path)process.exit(3);fs.mkdirSync(path.dirname(f.path),{recursive:true});fs.writeFileSync(f.path,f.content,{flag:"wx"})}',
  'fs.writeFileSync("/tmp/daydream-reporter.mjs",x.reporter,{flag:"wx"});',
  'const r=spawnSync(process.execPath,[...x.args,...x.tests],{input:x.marker,killSignal:"SIGKILL",maxBuffer:1048576,env:{AC_CLONE_DIR:"/suite",AC_SLOT_INDEX:process.env.AC_SLOT_INDEX,NO_COLOR:"1",TEMP:"/tmp",TMP:"/tmp"}});',
  'if(r.error||r.signal||![0,1].includes(r.status))process.exit(3);',
  'process.stdout.write(r.stdout.toString("base64"));process.exitCode=r.status;',
].join('\n')]
export function offlineNodePlan(){
  const image=process.env.DAYDREAM_OFFLINE_NODE_IMAGE
  if(image===undefined)return
  return {...dockerRuntime(image),bootstrap:nodeWorker,args:nodeArgs}
}
export async function isolatedNode(plan:NonNullable<ReturnType<typeof offlineNodePlan>>,files:TextFile[],
  tests:string[],marker:string,reporter:string,signal:AbortSignal,beforeStart:()=>Promise<void>,precheck:boolean) {
  const input=JSON.stringify({files,tests,args:plan.args,marker,reporter})
  const {raw,code}=await runCheckImage(plan,input,signal,async()=>{
    if(hashBody(offlineNodePlan())!==hashBody(plan))throw Error('CHECK_INPUT_CHANGED')
    await beforeStart()
  },precheck,3100)
  return {code,stdout:new TextDecoder('utf8',{fatal:true}).decode(raw)}
}

export async function isolatedReport(plan:Plan,files:TextFile[],tests:string[],filename:string,
  signal:AbortSignal, beforeStart:()=>Promise<void>,precheck:boolean,policy?:ProjectPolicy) {
  const permit=approvedInstall(plan,files,policy)
  const project=projectSetup(files,plan.profiles,precheck)
  const input=JSON.stringify({files,tests,setup:project.setup,install:permit?.install??''})
  const {raw,code}=await runCheckImage(plan,input,signal,async()=>{
    if(hashBody(offlinePlan(plan.kind))!==hashBody(plan))throw Error('CHECK_INPUT_CHANGED')
    await beforeStart()
  },precheck,project.port)
  const data=new TextDecoder('utf8',{fatal:true}).decode(raw).replaceAll('/suite/','<slot>/')
  await writeFile(filename,data,{flag:'wx'})
  return code
}

async function runCheckImage(plan:Pick<Plan,'exe'|'image'|'bootstrap'|'flags'>,input:string,
  signal:AbortSignal,beforeStart:()=>Promise<void>,precheck:boolean,port:number) {
  await using dir=await mkdtempDisposable(join(tmpdir(),'daydream-container-'))
  const system=process.env.SystemRoot??'C:\\Windows'
  const env={SystemRoot:system,WINDIR:system,PATH:join(system,'System32'),TEMP:dir.path,TMP:dir.path,
    USERPROFILE:dir.path,HOME:dir.path,DOCKER_CONFIG:dir.path}
  const args=['--config',dir.path,'--host','npipe:////./pipe/docker_engine']
  const inspect=await runManaged(plan.exe,[...args,'image','inspect','--format','{{.Id}} {{.Os}} {{if .Config.Volumes}}yes{{else}}no{{end}}',plan.image],{
    env,cwd:dir.path,timeoutMs:5000,maxBytes:8192,signal,
  })
  if(inspect.code!==0||inspect.stdout.trim()!==plan.image+' linux no')throw Error('OFFLINE_IMAGE_REQUIRED')
  const cid=join(dir.path,'id')
  const seconds=precheck?50:15
  try {
    const result=await runManaged(plan.exe,[...args,'run','--cidfile',cid,'--name','daydream-'+randomUUID(),
      ...plan.flags,'--env=AC_SLOT_INDEX='+randomUUID(),'--env=AC_PORT='+port,plan.image,'-k','1',String(seconds),...plan.bootstrap],{
      cwd:dir.path,env,signal,timeoutMs:precheck?54000:20000,maxBytes:3*1024*1024,
      input,beforeStart,
    })
    const body=result.stdout.trim()
    if(![0,1].includes(result.code)||!body||!/^[\w+/]+={0,2}$/.test(body))throw Error('OFFLINE_CHECK_FAILED')
    const raw=Buffer.from(body,'base64')
    if(!raw.length||raw.length>2*1024*1024||raw.toString('base64')!==body)throw Error('INVALID_REPORT')
    return {raw,code:result.code}
  } catch(error) {
    // Only the local client writes this file. The container has no bind mounts.
    const id=(await readFile(cid,'utf8').catch(()=>'' )).trim()
    if(/^[0-9a-f]{64}$/.test(id))await runManaged(plan.exe,[...args,'rm','--force',id],{
      cwd:dir.path,env,timeoutMs:3000,maxBytes:4096,
    }).catch(()=>{})
    throw error
  }
}

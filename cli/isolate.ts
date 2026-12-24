import { clientAttempt } from '../daemon/attempt-space.ts'
import { randomUUID } from 'node:crypto'
import { basename, join, relative } from 'node:path'
import { lstat, realpath, readFile, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { clean, id, looksSecret, type Run } from '../shared/contracts.ts'
import { hashBody, home, sha } from '../shared/local.ts'
import { runManaged } from '../daemon/runner.ts'
import { approvedPath, textFile } from '../daemon/workspace.ts'
import { readDisk, replaceDisk } from '../daemon/effects.ts'
import type { connect } from './client.ts'
import { readLease } from './manual.ts'

// Fixed entrypoint. The worker receives no host paths, credentials, repository,
// Docker socket or CLI options supplied by a project. Outputs are untrusted.
const worker = [
  "const fs=require('node:fs'),p=require('node:path'),cp=require('node:child_process')",
  "const x=JSON.parse(fs.readFileSync(0,'utf8'))",
  "for(const f of x.files){fs.mkdirSync(p.dirname(f.path),{recursive:true});fs.writeFileSync(f.path,f.content,{flag:'wx'})}",
  "const agent=x.kind==='agent'",
  "const task=cp.spawnSync(agent?'/usr/local/bin/daydream-agent':'/bin/sh',agent?[]:['-c',x.instruction],{input:agent?x.instruction:'',encoding:'utf8',timeout:110000,maxBuffer:131072,killSignal:'SIGKILL'})",
  "if(task.error||task.signal)process.exit(2)",
  "const files=x.files.map(({path})=>{if(fs.realpathSync(path)!==p.resolve(path))process.exit(3);const s=fs.lstatSync(path);if(!s.isFile()||s.nlink!==1||s.size>131072)process.exit(3);return {path,content:new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(fs.readFileSync(path))}})",
  "process.stdout.write(JSON.stringify({files,code:task.status,log:task.stdout+'\\n'+task.stderr}))"
].join(';\n')

function check(value:unknown,code='ISOLATION_UNAVAILABLE'):asserts value {
  if(!value) throw Error(code)
}
async function config(){
  const exe=process.env.DAYDREAM_OFFLINE_DOCKER_EXE
  const image=process.env.DAYDREAM_ISOLATED_IMAGE
  check(process.platform==='win32' && exe && /^[a-z]:\\/i.test(exe) && image && /^sha256:[a-f0-9]{64}$/.test(image))
  const info=await lstat(exe)
  check(info.isFile() && info.size<=256*1024*1024 && basename(exe).toLowerCase()==='docker.exe' &&
    (await realpath(exe)).toLowerCase()===exe.toLowerCase())
  return {exe,image,digest:sha(await readFile(exe))}
}

type Api=Awaited<ReturnType<typeof connect>>['api']
type RoleScope={role:string;attempt:string;provider:string;model?:string;phase:string;files:string[];binding:string;call?:string}
async function takeRole(api:Api,runId:string,role:string,selection:string[],image:string,
  confirm:(s:string)=>Promise<boolean>){
  const path='/runs/'+runId+'/isolated-role'
  const current=()=>api<RoleScope>(path+'?role='+encodeURIComponent(role))
  const start=await current()
  check(start.role===role&&['ollama','lmstudio'].includes(start.provider)&&
    ['editing','queued','automatic','unattached'].includes(start.phase),'ISOLATED_ROLE_NOT_READY')
  const paths=(selection.length?selection:start.files).map(approvedPath)
  check(paths.length&&new Set(paths).size===paths.length&&paths.every(p=>start.files.includes(p)),'OUT_OF_SCOPE')
  if(start.phase==='editing')return start
  console.error(clean([runId,role,start.provider,start.model,start.attempt,image,...paths].join('\n')))
  const message=start.phase==='queued'?'대기 중인 로컬 역할을 선택했습니다. 차례가 오면 모델 대신 PC 편집으로 시작합니다.':
    start.phase==='automatic'?'현재 모델 호출을 중단합니다. 수신 중인 응답은 버리고 별도 시도를 사용합니다.':
      '연결 전인 로컬 CLI를 중단하고 별도 편집 시도를 사용합니다.'
  if(!await confirm(message+' 호출 예산을 사용하며 결과 제출 전까지 해당 역할은 대기합니다. 전환할까요?'))return
  await api(path,{action:'take',role,binding:start.binding})
  console.error('편집권 인계를 요청했습니다. 대기 중 취소해도 이미 요청한 편집은 PC 참여 화면에서 마쳐야 합니다.')
  const deadline=Date.now()+30_000
  while(Date.now()<deadline){
    await pause(350)
    const now=await current()
    if(now.phase==='editing'&&now.call){
      check(now.role===role&&now.provider===start.provider&&now.model===start.model&&
        (start.phase==='queued'?now.attempt===start.attempt:now.attempt!==start.attempt)&&
        paths.every(p=>now.files.includes(p)),'STALE_HANDOFF')
      return now
    }
    check(now.phase==='preparing'||(now.attempt===start.attempt&&now.phase===start.phase),'STALE_HANDOFF')
  }
  throw Error('편집 인계 대기 중입니다. 역할이 PC 편집 상태가 되면 같은 명령으로 이어가세요.')
}

export async function isolate(api:Api,runId:string,kind:string,
  selection:string[],prompt:(s:string)=>Promise<string>,confirm:(s:string)=>Promise<boolean>,role?:string,workflow=false){
  check(['agent','shell'].includes(kind) && process.stdin.isTTY && process.stderr.isTTY && process.stdout.isTTY)
  let run=await api<Run>('/runs/'+id.parse(runId))
  check(!run.input.automation && !run.input.localInference && run.input.scope!=='read_only' && run.id===runId)
  check(!workflow||role&&kind==='agent'&&run.team,'ISOLATED_ROLE_DENIED')
  const plan=await config()
  await using tmp=await mkdtempDisposable(join(tmpdir(),'daydream-isolated-'))
  const root=process.env.SystemRoot??'C:\\Windows'
  const env={SystemRoot:root,WINDIR:root,PATH:join(root,'System32'),USERPROFILE:tmp.path,HOME:tmp.path,
    TEMP:tmp.path,TMP:tmp.path,DOCKER_CONFIG:tmp.path}
  const base=['--config',tmp.path,'--host','npipe:////./pipe/docker_engine']
  const opts={cwd:tmp.path,env,timeoutMs:5000,maxBytes:8192}
  const inspect=await runManaged(plan.exe,[...base,'image','inspect','--format',
    '{{.Id}} {{.Os}} {{if .Config.Volumes}}yes{{else}}no{{end}}',plan.image],opts)
  check(inspect.code===0&&inspect.stdout.trim()===plan.image+' linux no','OFFLINE_IMAGE_REQUIRED')
  const taken=workflow&&role?await takeRole(api,runId,role,selection,plan.image,confirm):undefined
  if(workflow&&!taken)return
  if(taken)run=await api<Run>('/runs/'+runId)
  const getLease=async()=>{
    if(!role)return readLease(api,run)
    check(run.team && /^[a-zA-Z0-9_.-]{1,64}$/.test(role),'UNKNOWN_ROLE')
    const current=await api<{role:string;call:string;attempt:string;folder:string;files:string[];writable:string[];
      original:{path:string;hash:string}[]}>(
      '/runs/'+runId+'/isolated-edit?role='+encodeURIComponent(role))
    if(taken)check(current.attempt===taken.attempt&&current.call===taken.call,'STALE_HANDOFF')
    const root=clientAttempt(home,id.parse(run.attemptId),current.folder)
    check(current.role===role&&run.team?.roles[role]?.attemptId===current.attempt&&
      basename(current.folder)==='operator-'+id.parse(current.call)&&
      /^s\d+-[a-f0-9]{7}[/\\]operator-[a-f0-9-]+$/i.test(relative(root,current.folder))&&
      !relative(current.folder,await realpath(current.folder)),'STALE_HANDOFF')
    return current
  }
  const lease=await getLease()
  const paths=(selection.length?selection:lease.files).map(approvedPath)
  check(paths.length && new Set(paths).size===paths.length && paths.every(p=>lease.files.includes(p)),'OUT_OF_SCOPE')
  const files=await Promise.all(paths.map(path=>readDisk(lease.folder,path)))
  const selected=files.map(f=>{
    check(f.content!==null,'EXISTING_FILES_ONLY')
    check(!looksSecret(f.content),'UNSAFE_INPUT')
    if(taken)check('original' in lease&&lease.original.some(x=>x.path===f.path&&x.hash===sha(f.content!)),
      'ISOLATED_RESULT_CHANGED')
    return textFile(f.path,f.content)
  })
  check(Buffer.byteLength(JSON.stringify(selected))<=512*1024,'ISOLATION_LIMIT')
  const instruction=await prompt(kind==='agent'?'격리 에이전트에 전달할 지시 > ':'격리된 Linux 셸 명령 > ')
  check(instruction && instruction.length<=4096 && clean(instruction)===instruction && !looksSecret(instruction),'UNSAFE_INPUT')
  console.error(clean([run.input.dir,runId,role??'단일 작업',kind,plan.exe,plan.digest,plan.image,paths.join('\n'),instruction].join('\n')))
  if(!await confirm('로컬 이미지에서 선택한 사본만 일회성으로 처리할까요? 외부 통신과 호스트 마운트가 비활성화됩니다.'))return
  const guard=async()=>{
    if(hashBody(await getLease())!==hashBody(lease)) throw Error('STALE_HANDOFF')
  }
  const cid=join(tmp.path,'cid')
  const controller=new AbortController()
  const stop=()=>controller.abort()
  process.once('SIGINT',stop)
  let output:string
  try{
    const result=await runManaged(plan.exe,[...base,'run','--name','daydream-'+randomUUID(),'--cidfile',cid,
      '--rm','-i','--pull=never','--network=none','--read-only','--no-healthcheck','--cap-drop=ALL',
      '--security-opt=no-new-privileges','--ipc=private','--user=65534:65534','--log-driver=none',
      '--cpus=2','--memory=4g','--memory-swap=4g','--pids-limit=96',
      '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=256m,mode=1777','--env=HOME=/tmp',
      '--tmpfs=/work:rw,nosuid,nodev,noexec,size=64m,mode=1777','--workdir=/work',
      '--entrypoint=/usr/bin/timeout',plan.image,'-k','2','115','node','-e',worker],{
      ...opts,signal:controller.signal,timeoutMs:125000,maxBytes:2*1024*1024,
      input:JSON.stringify({kind,instruction,files:selected}),
      beforeStart:async()=>{
        await guard()
        check(hashBody(plan)===hashBody(await config()))
        for(const f of files)check((await readDisk(lease.folder,f.path)).identity===f.identity,'DISK_CHANGED')
      }
    })
    check(result.code===0,'ISOLATION_FAILED')
    output=result.stdout
  }catch(err){
    const own=await readFile(cid,'utf8').catch(()=>'')
    if(/^[0-9a-f]{64}$/.test(own))await runManaged(plan.exe,[...base,'rm','--force',own],opts).catch(()=>{})
    throw err
  }finally{process.removeListener('SIGINT',stop)}
  const data=JSON.parse(output)
  check(Array.isArray(data?.files) && data.files.length===files.length && typeof data.log==='string' &&
    Number.isSafeInteger(data.code),'INVALID_ISOLATED_RESULT')
  const log=clean(stripVTControlCharacters(data.log)).slice(0,32768)
  console.error(looksSecret(log)?'민감할 수 있는 로그를 숨겼습니다.':log)
  check(data.code===0,'ISOLATED_COMMAND_FAILED')
  const changes=files.flatMap((file,i)=>{
    const next=data.files[i]
    check(next?.path===file.path && typeof next.content==='string','INVALID_ISOLATED_RESULT')
    const {content}=textFile(file.path,next.content)
    check(!looksSecret(content),'UNSAFE_OUTPUT')
    return content===file.content?[]:[{file,content}]
  })
  if(!changes.length)return console.error('변경된 파일이 없습니다.')
  check(!lease.writable||changes.every(({file})=>lease.writable!.includes(file.path)),'PROJECT_WRITE_DENIED')
  for(const {file,content} of changes)
    console.error(clean(JSON.stringify({path:file.path,before:file.content,after:content},null,2)))
  if(!await confirm('위 변경을 PC 편집 사본에 저장할까요? 원본 적용은 별도 승인입니다.'))return
  for(const f of files)check((await readDisk(lease.folder,f.path)).identity===f.identity,'DISK_CHANGED')
  for(const {file,content} of changes){
    await replaceDisk(lease.folder,file,content,guard,()=>{})
    console.error('사본에 저장됨 · '+file.path)
  }
  if(taken&&role&&await confirm('표시된 격리 결과만 이 역할의 제안으로 제출할까요? 후속 노드가 실행 계획에 따라 재개됩니다. 원본 적용은 별도 승인입니다.')){
    await guard()
    const results=changes.map(({file,content})=>({path:file.path,before:sha(file.content!),after:sha(content)}))
    await api('/runs/'+runId+'/isolated-role',{action:'submit',role,attempt:taken.attempt,call:taken.call,
      image:plan.image,instructionHash:sha(instruction),results})
    console.error('격리 에이전트 제안 접수 · '+role+' · '+runId+' · 후속 진행은 집중 화면에서 확인하세요.')
    return
  }
  console.error(role?'참여 CLI의 '+role+' 역할에서 저장한 변경을 제출하세요.':'편집을 마치려면 daydream handoff '+runId)
}

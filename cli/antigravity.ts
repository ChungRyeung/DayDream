import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdtemp, readdir, readFile, realpath, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { looksSecret, version } from '../shared/contracts.ts'
import { runManaged } from '../daemon/runner.ts'
import {nodeRuntime} from '../daemon/rust-host.ts'
import { features } from '../daemon/edition.ts'

// https://antigravity.google/docs/ide/extensions/acp/
// A probe never prompts. A separately requested PC text turn also requires
// the owner's existing deny rules. No imported history, editor tools or roots.
const flags = ['acp', '--sandbox', '--process-per-session', '--disable-telemetry']
type Dict = Record<string, unknown>
function object(x: unknown): x is Dict {
  return !!x && typeof x === 'object' && !Array.isArray(x)
}
function check(ok: unknown, code = 'ACP_PROTOCOL_INVALID'): asserts ok {
  if (!ok) throw Error(code)
}
function models(result: Dict) {
  const found = new Set<string>()
  const add = (id: unknown) => {
    if (typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,95}$/.test(id) && !looksSecret(id))
      found.add(id)
  }
  if (object(result.models) && Array.isArray(result.models.availableModels))
    for (const entry of result.models.availableModels) if (object(entry)) add(entry.modelId)
  if (Array.isArray(result.configOptions)) {
    for (const entry of result.configOptions) {
      if (!object(entry) || entry.id !== 'model' || !Array.isArray(entry.options)) continue
      for (const option of entry.options) {
        if (!object(option)) continue
        if (Array.isArray(option.options)) {
          for (const child of option.options) if (object(child)) add(child.value)
        } else add(option.value)
      }
    }
  }
  return [...found].slice(0, 128)
}

// A closed set of RPCs, one outstanding call, no authorization fallback.
// https://agentclientprotocol.com/protocol/v1/session-setup
export async function inspectAcp(
  lines: AsyncIterable<string>,
  write: (message: string) => void,
  cwd: string,
  resume: boolean,
  verify: () => Promise<void>,
  capabilitiesOnly = false,
  task?:{input:string; progress:(name:string)=>void},
) {
  check(!task||(!resume&&!capabilitiesOnly),'ACP_OPTIONS_INVALID')
  let answer=''
  let denied=0
  const stream = lines[Symbol.asyncIterator]()
  const send = (data: Dict) => write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
  let id = 0
  let remaining = task?2048:128
  async function call(
    method: 'initialize' | 'session/new' | 'session/resume' | 'session/close' | 'session/prompt',
    params: Dict,
  ) {
    await verify()
    send({ method, params, id: ++id })
    while (remaining-- > 0) {
      const line = await stream.next()
      check(!line.done && typeof line.value === 'string' && line.value.length < 512 * 1024)
      const msg: unknown = JSON.parse(line.value)
      check(object(msg) && msg.jsonrpc === '2.0')
      if (typeof msg.method === 'string') {
        if (msg.id !== undefined) {
          check(typeof msg.id === 'string' || typeof msg.id === 'number')
          if (msg.method === 'session/request_permission') {
            send({ id: msg.id, result: { outcome: { outcome: 'cancelled' } } })
            if(task&&method==='session/prompt'&&object(msg.params)&&msg.params.sessionId===params.sessionId&&++denied<=4){
              task.progress('denied')
              continue
            }
          }
          else send({ id: msg.id, error: { code: -32601, message: 'Disabled' } })
          throw Error('ACP_UNEXPECTED_REQUEST')
        }
        check(msg.method === 'session/update' && object(msg.params) && object(msg.params.update))
        if(task&&method==='session/prompt'){
          check(msg.params.sessionId===params.sessionId,'ACP_SESSION_CHANGED')
          const u=msg.params.update
          if(u.sessionUpdate==='agent_message_chunk'){
            check(object(u.content)&&u.content.type==='text'&&typeof u.content.text==='string')
            if(!answer)task.progress('receiving')
            answer+=u.content.text
            check(Buffer.byteLength(answer)<=65536,'ACP_OUTPUT_LIMIT')
            continue
          }
          if(u.sessionUpdate==='agent_thought_chunk'||u.sessionUpdate==='plan')continue
          if(u.sessionUpdate==='tool_call'||u.sessionUpdate==='tool_call_update'){
            check(['pending','failed','cancelled'].includes(String(u.status)),'ACP_TOOL_UNEXPECTED')
            continue
          }
          if(u.sessionUpdate==='current_mode_update')check(u.currentModeId==='default','ACP_UNSAFE_MODE')
        }
        check(
          [
            'available_commands_update',
            'config_option_update',
            'current_mode_update',
            'session_info_update',
            'usage_update',
          ].includes(String(msg.params.update.sessionUpdate)),
          'ACP_UNEXPECTED_ACTIVITY',
        )
        continue
      }
      check(msg.id === id)
      if (object(msg.error)) {
        if (method === 'session/close' && msg.error.code === -32002) return {}
        throw Error(msg.error.code === -32000 ? 'ACP_LOGIN_REQUIRED' : 'ACP_REQUEST_FAILED')
      }
      check(object(msg.result))
      return msg.result
    }
    throw Error('ACP_OUTPUT_LIMIT')
  }
  const init = await call('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'DayDream', version },
    clientCapabilities: {},
  })
  check(
    init.protocolVersion === 1 && object(init.agentInfo) && init.agentInfo.name === 'Antigravity ACP Server',
    'ACP_AGENT_UNCONFIRMED',
  )
  const capabilities = object(init.agentCapabilities) && init.agentCapabilities.sessionCapabilities
  // Expose only advertised booleans. Never forward endpoints, auth methods,
  // metadata, account details, commands, session IDs or arbitrary server text.
  const advertised = {
    close: object(capabilities) && object(capabilities.close),
    resume: object(capabilities) && object(capabilities.resume),
    list: object(capabilities) && object(capabilities.list),
    load: object(init.agentCapabilities) && init.agentCapabilities.loadSession===true,
  }
  if(capabilitiesOnly) {
    check(!resume,'ACP_OPTIONS_INVALID')
    await verify()
    return {
      provider:'antigravity',mode:'capabilities_only',protocol:1,advertised,
      sessionOpened:false,closed:false,resumeSupported:advertised.resume,resumed:false,models:[],
      prompts:false,tools:false,historyRead:false,
      reason:'서버가 알린 기능만 표시합니다. 세션이나 대화 기록을 열지 않았습니다.',
    }
  }
  check(advertised.close, 'ACP_CLOSE_UNAVAILABLE')
  const workspace = { cwd, mcpServers: [] }
  const session = await call('session/new', workspace)
  const sessionId = session.sessionId
  check(typeof sessionId === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(sessionId))
  if(task){
    const mode=object(session.modes)?session.modes.currentModeId:undefined
    const config=Array.isArray(session.configOptions)?session.configOptions.find(c=>object(c)&&c.category==='mode'):undefined
    check((mode??config?.currentValue)==='default'&&(!config||config.currentValue==='default'),'ACP_UNSAFE_MODE')
    task.progress('ready')
    try{
      const result=await call('session/prompt',{sessionId,prompt:[{type:'text',text:task.input}]})
      check(result.stopReason==='end_turn'&&answer.trim()&&!looksSecret(answer),'ACP_RESULT_UNAVAILABLE')
    }finally{await call('session/close',{sessionId})}
    await verify()
    return {provider:'antigravity',mode:'consultation',prompts:true,historyRead:false,tools:false,denied,
      closed:true,answer,models:models(session),resumed:false,resumeSupported:false,protocol:1}
  }
  await call('session/close', { sessionId })
  const supported = advertised.resume
  if (resume && supported) {
    const reopened = await call('session/resume', { ...workspace, sessionId })
    check(reopened.sessionId === undefined || reopened.sessionId === sessionId)
    await call('session/close', { sessionId })
  }
  await verify()
  return {
    provider: 'antigravity',
    mode: 'diagnostic_only',
    advertised,
    tools:false,
    historyRead:false,
    sessionOpened:true,
    protocol: 1,
    closed: true,
    resumeSupported: supported,
    resumed: resume && supported,
    models: models(session),
    prompts: false,
    reason: '기존 CLI 권한으로 자동 허용되는 도구를 ACP에서 차단할 수 없어 빈 세션만 확인했습니다.',
  }
}

async function checkScratch(cwd: string) {
  check((await lstat(cwd)).isDirectory() && !(await readdir(cwd)).length, 'ACP_SCRATCH_CHANGED')
  const config = join(process.env.USERPROFILE!, '.gemini', 'config')
  for (const name of ['hooks.json', 'mcp_config.json', 'plugins']) {
    const path = join(config, name)
    const info = await lstat(path).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw Error('ACP_CONFIG_UNCONFIRMED')
    })
    if (info)
      check(
        name === 'plugins' && info.isDirectory() && !(await readdir(path)).length,
        'ACP_EXTENSIONS_BLOCKED',
      )
  }
}
// ACP honors native allow rules before asking the client. Never modify those
// settings or rely on the client-side cancellation alone.
async function strictProfile() {
  const root=join(process.env.USERPROFILE!,'.gemini','antigravity-cli')
  const path=join(root,'settings.json')
  const info=await lstat(path).catch(()=>undefined)
  check(info?.isFile() && info.nlink===1 && info.size<=131072 &&
    (await realpath(path)).toLowerCase()===path.toLowerCase(),'ACP_STRICT_PROFILE_REQUIRED')
  const raw=await readFile(path,'utf8')
  let data:unknown
  try{data=JSON.parse(raw)}catch{throw Error('ACP_STRICT_PROFILE_REQUIRED')}
  check(object(data)&&data.toolPermission==='strict'&&(!data.agentMode||data.agentMode==='default')&&
    object(data.permissions),'ACP_STRICT_PROFILE_REQUIRED')
  const {allow,deny}=data.permissions
  check((allow===undefined||(Array.isArray(allow)&&!allow.length))&&Array.isArray(deny)&&
    ['read_file','write_file','command','mcp','read_url','execute_url','download_url'].every(name=>deny.includes(name+'(*)')),
    'ACP_STRICT_PROFILE_REQUIRED')
  for(const file of ['hooks.json','mcp_config.json','plugins','agents','skills']){
    const item=await lstat(join(root,file)).catch((e:NodeJS.ErrnoException)=>{
      if(e.code!=='ENOENT')throw Error('ACP_EXTENSIONS_BLOCKED')
    })
    if(item)check(item.isDirectory()&&!(await readdir(join(root,file))).length,'ACP_EXTENSIONS_BLOCKED')
  }
  return createHash('sha256').update(raw).digest('hex')
}
async function digest(file: string) {
  check(
    isAbsolute(file) &&
      basename(file).toLowerCase() === 'agy.exe' &&
      /^[a-zA-Z]:\\/.test(file) &&
      !/[\x00-\x1f]/.test(file) &&
      !looksSecret(file),
    'ACP_EXE_REQUIRED',
  )
  const info = await lstat(file)
  check(
    info.isFile() &&
      info.size < 512 * 1024 * 1024 &&
      (await realpath(file)).toLowerCase() === resolve(file).toLowerCase(),
    'ACP_EXE_UNCONFIRMED',
  )
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

// Run the interactive transport inside DayDream's Windows kill-on-close job
// so cancelling the PC check also terminates CLI workers.
async function bridge() {
  const [, , file, expected, option] = process.argv
  const cwd = process.cwd()
  check(process.env.DAYDREAM_ACP_JOB === '1' && (option === 'new' || option === 'resume'||option==='capabilities'||option==='consult'))
  delete process.env.DAYDREAM_ACP_JOB
  await checkScratch(cwd)
  check((await digest(file)) === expected, 'ACP_EXE_CHANGED')
  let task: {input:string;progress:(name:string)=>void}|undefined
  let policy:string|undefined
  if(option==='consult'){
    policy=await strictProfile()
    let raw=''
    process.stdin.setEncoding('utf8')
    for await(const part of process.stdin){raw+=part;check(raw.length<=131072,'ACP_OUTPUT_LIMIT')}
    const body=JSON.parse(raw)
    check(body?.policy===policy&&typeof body.input==='string'&&body.input.length<=65536&&!looksSecret(body.input),'ACP_INPUT_DENIED')
    task={input:body.input,progress:progress=>console.log(JSON.stringify({progress}))}
  }
  const proc = spawn(file, flags, { cwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] })
  let bytes = 0
  proc.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length
    if (bytes > 1024 * 1024) proc.kill()
  })
  proc.stdin.on('error', () => proc.kill())
  proc.on('error', () => proc.stdout.destroy())
  const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  try {
    const result = await inspectAcp(
      lines,
      (message) => proc.stdin.write(message),
      cwd,
      option === 'resume',
      async () => {
        check(bytes <= 1024 * 1024, 'ACP_OUTPUT_LIMIT')
        await checkScratch(cwd)
        if(task)check(await strictProfile()===policy,'ACP_CONFIG_UNCONFIRMED')
      },
      option==='capabilities',
      task,
    )
    console.log(JSON.stringify(result))
  } finally {
    lines.close()
    proc.stdin.end()
    const timer = setTimeout(() => proc.kill(), 2000)
    timer.unref()
  }
}
if (import.meta.main) {
  bridge().catch((err) => {
    console.log(
      JSON.stringify({ error: /^ACP_[A-Z_]+$/.test(err.message) ? err.message : 'ACP_PROBE_FAILED' }),
    )
    process.exitCode = 1
  })
}

export async function checkAntigravity(resume: boolean, confirm: (text: string) => Promise<boolean>, capabilitiesOnly=false,
  task?:{input:string;guard:()=>Promise<void>}) {
  check(!task||(!resume&&!capabilitiesOnly),'ACP_OPTIONS_INVALID')
  check(!resume||!capabilitiesOnly,'ACP_OPTIONS_INVALID')
  check(features.teams && process.platform === 'win32' && process.arch === 'x64', 'EDITION_UNAVAILABLE')
  const file = process.env.AC_AGY_EXE
  check(file && process.env.USERPROFILE && process.env.SystemRoot, 'ACP_EXE_REQUIRED')
  const hash = await digest(file)
  const policy=task?await strictProfile():undefined
  if (
    !(await confirm(
      'Antigravity CLI  ' +
        file +
        '\nSHA-256  ' +
        hash +
        (task?'\n기존 로그인과 기본 모델로 표시한 텍스트를 1회 전송합니다. 도구 권한 요청은 모두 거절합니다. 계속할까요?':capabilitiesOnly?
        '\n공식 CLI의 ACP 초기화 응답에서 세션 지원 기능만 읽습니다. 프로젝트, 세션, 과거 대화는 열지 않습니다. 계속할까요?':
        '\n공식 로그인으로 빈 임시 세션을 열고 모델 목록을 확인한 뒤 닫습니다. ' +
        (resume ? '지원하면 이 빈 세션만 다시 열고 닫습니다. ' : '') +
        '공급자에 세션 기록이 남을 수 있습니다. 계속할까요?'),
    ))
  )
    return
  const cwd = await mkdtemp(join(tmpdir(), 'daydream-acp-'))
  const env: NodeJS.ProcessEnv = { PATH: join(process.env.SystemRoot, 'System32') }
  for (const key of [
    'SystemRoot',
    'WINDIR',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'ProgramData',
    'TEMP',
    'TMP',
  ])
    if (process.env[key]) env[key] = process.env[key]
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once('SIGINT', cancel)
  const options = { env, cwd, signal: controller.signal, maxBytes: 128 * 1024, timeoutMs: 15_000 }
  try {
    await checkScratch(cwd)
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const signature = await runManaged(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$s = Get-AuthenticodeSignature -LiteralPath $env:DAYDREAM_AGY; if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch '(^|, )O=Google LLC(,|$)') {exit 1}",
      ],
      { ...options, env: { ...env, DAYDREAM_AGY: file } },
    )
    check(signature.code === 0 && (await digest(file)) === hash, 'ACP_EXE_UNCONFIRMED')
    const help = await runManaged(file, ['acp', '--help'], options)
    const tokens = new Set(help.stdout.match(/[\w-]+/g))
    check(help.code === 0 && flags.every((flag) => tokens.has(flag)), 'ACP_FLAGS_UNAVAILABLE')
    const output = await runManaged(
      nodeRuntime(),
      [fileURLToPath(import.meta.url), file, hash, task?'consult':capabilitiesOnly?'capabilities':resume ? 'resume' : 'new'],
      { ...options, timeoutMs: task?150_000:45_000, maxBytes:task?512*1024:options.maxBytes,
        env: { ...env, DAYDREAM_ACP_JOB: '1' },
        input:task?JSON.stringify({policy,input:task.input}):undefined,
        beforeStart:task?.guard,
        onJsonLine:task?event=>{
          if(event.progress==='denied')console.error('ACP · 도구 권한 요청 거절')
          if(event.progress==='ready')console.error('ACP · 텍스트 요청 전송')
          if(event.progress==='receiving')console.error('ACP · 응답 수신 중')
        }:undefined },
    )
    const result = JSON.parse(output.stdout.trim().split(/\r?\n/).at(-1)!)
    if(task){
      check(output.code===0&&result.mode==='consultation'&&result.prompts===true&&result.closed===true&&
        result.tools===false&&result.historyRead===false&&typeof result.answer==='string'&&!looksSecret(result.answer),
        /^ACP_[A-Z_]+$/.test(result?.error)?result.error:'ACP_CONSULT_FAILED')
      await task.guard()
      return result
    }
    check(
      output.code === 0 && result?.prompts===false && result?.tools===false && result?.historyRead===false &&
        (capabilitiesOnly ? result.mode==='capabilities_only' && result.sessionOpened===false : result.closed===true),
      /^ACP_[A-Z_]+$/.test(result?.error) ? result.error : 'ACP_PROBE_FAILED',
    )
    return result
  } finally {
    process.removeListener('SIGINT', cancel)
    await rmdir(cwd).catch(() => {
      throw Error('ACP_SCRATCH_CHANGED')
    })
  }
}

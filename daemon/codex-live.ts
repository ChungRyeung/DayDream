import { spawn } from 'node:child_process'
import { m6, toolIdentity } from './rust-host.ts'
import { managedDuplex, type DuplexServer } from './rust-duplex.ts'
import type { BigIntStats } from 'node:fs'
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { hashBody } from '../shared/local.ts'
import { looksSecret, version } from '../shared/contracts.ts'

type RecordValue = Record<string, unknown>
type LiveOptions = {
  executable: string
  fingerprint?: string
  cwd: string
  env: NodeJS.ProcessEnv
  featureArgs: string[]
  model: string
  input: string
  signal: AbortSignal
  workflow?: boolean
  questionThread?:true
  requestExcerpt?:(args:unknown,tool?:string)=>Promise<string|undefined>
  plan?: boolean
  effort?: string
  homeStamp?: string
  beforeSteer?: (text: string) => Promise<void>
  progress?: (message: string) => void
  onMeter?: import('./provider-types.ts').ProviderRequest['onMeter']
  resume?: string
  expectedAccount?: string
  expectedPreviousTurn?: string
  beforeSend: () => Promise<void>
  onStart: (data: {
    thread: string
    account: string
    turn: string
    steer: (text: string) => Promise<void>
  }) => void
}
type Output = { text: string; usage?: unknown }
function fault(code: string) {
  return Object.assign(Error(code), { code })
}
function check(condition: unknown, code = 'CODEX_LIVE_PROTOCOL'): asserts condition {
  if (!condition) throw fault(code)
}
function object(value: unknown): RecordValue {
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value as RecordValue
}
function id(value: unknown) {
  check(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value))
  return value
}
function sameFolder(path: unknown, expected: string) {
  if (typeof path !== 'string' || !/^[a-z]:[\\/]/i.test(path)) return false
  return win32.normalize(path).toLowerCase() === win32.normalize(expected).toLowerCase()
}
function accountOf(result: RecordValue) {
  const a = object(result.account)
  check(
    a.type === 'chatgpt' &&
      result.requiresOpenaiAuth === true &&
      ((typeof result.userId === 'string' && result.userId) || (typeof a.email === 'string' && a.email)),
    'CODEX_CHATGPT_LOGIN_REQUIRED',
  )
  return hashBody([result.userId, a.email, a.planType, a.workspaceName])
}
const locked = {
  approval_policy: 'never',
  sandbox_mode: 'read-only',
  web_search: 'disabled',
  model_provider: 'openai',
  project_doc_max_bytes: 0,
  mcp_servers: {},
}
const sandbox = { type: 'readOnly', networkAccess: false }
const textInput = (text: string) => [{ type: 'text', text, text_elements: [] }]
const requiredFeatures = [
  'hooks',
  'apps',
  'plugins',
  'shell_tool',
  'shell_snapshot',
  'unified_exec_tty',
  'computer_use',
  'browser_use',
  'image_generation',
  'view_image',
  'code_mode',
  'multi_agent',
  'multi_agent_v2',
  'memories',
  'skill_mcp_dependency_install',
  'workspace_dependencies',
  'host_skills_read',
]
export function liveArgs(features: string[]) {
  check(
    features.length % 2 === 0 &&
      features.every((v, i) => (i % 2 ? /^[a-z0-9_]+$/.test(v) : v === '--disable')) &&
      requiredFeatures.every((v) => features.includes(v)),
    'CODEX_LIVE_CONTROLS',
  )
  return [
    'app-server',
    '--listen',
    'stdio://',
    '--forced-login-method',
    'chatgpt',
    '--strict-config',
    ...features,
    ...Object.entries(locked).flatMap(([k, v]) => ['-c', k + '=' + JSON.stringify(v)]),
  ]
}
function verifyConfig(result: RecordValue) {
  const config = object(result.config)
  // In an empty profile the official CLI still reports its built-in endpoint.
  // Never accept an operator-supplied alternate service or an API-key login.
  check(
    config.forced_login_method === 'chatgpt' &&
      (config.chatgpt_base_url == null || config.chatgpt_base_url === 'https://chatgpt.com/backend-api/'),
    'CODEX_LIVE_CONFIG',
  )
  for (const [key, value] of Object.entries(locked))
    check(config[key] !== undefined && hashBody(config[key]) === hashBody(value), 'CODEX_LIVE_CONTROLS')
  for (const key of [
    'model_providers',
    'openai_base_url',
    'model_instructions_file',
    'instructions',
    'developer_instructions',
    'notify',
    'hooks',
    'plugins',
    'proxy',
    'profile',
    'profiles',
    'compact_prompt',
    'experimental_instructions_file',
    'model_catalog_json',
    'service_tier',
  ]) {
    const val = config[key]
    check(val == null || (typeof val === 'object' && !Object.keys(val).length), 'CODEX_LIVE_CONFIG')
  }
  const features = object(config.features)
  check(
    requiredFeatures.every((v) => features[v] === false),
    'CODEX_LIVE_CONTROLS',
  )
}

// The optional dynamic tool can reference only bytes already sent in this
// ephemeral turn. It has no access to the filesystem, network or shell.
const excerptTool={
  name:'daydream_excerpt',
  description:'Ask the PC owner to repeat a numbered section of a file already included in this request. For ambiguous line locations only. Maximum 120 lines.',
  inputSchema:{type:'object',additionalProperties:false,required:['path','first','last'],
    properties:{path:{type:'string'},first:{type:'integer',minimum:1},last:{type:'integer',minimum:1}}},
}
const lookupTool={
  name:'daydream_lookup',
  description:'Find literal text in one file already included in this turn. Returns up to 12 numbered lines with PC owner approval. No shell or regular expressions.',
  inputSchema:{type:'object',additionalProperties:false,required:['path','literal'],
    properties:{path:{type:'string'},literal:{type:'string',minLength:1,maxLength:120}}},
}
const previewTool={
  name:'daydream_preview',
  description:'Check a unique literal replacement in memory in one provided file. With PC owner approval, return match count and before/after preview. Does not write files.',
  inputSchema:{type:'object',additionalProperties:false,required:['path','before','after'],
    properties:{path:{type:'string'},before:{type:'string',minLength:1,maxLength:1024},after:{type:'string',maxLength:1024}}},
}
export async function liveProtocol(
  opts: LiveOptions,
  send: (msg: RecordValue) => void,
  listen: (receive: (msg: unknown) => void, stop: () => void) => void,
): Promise<Output> {
  const { signal, model, cwd, resume } = opts
  const tools=opts.workflow && !resume && opts.requestExcerpt
  const definitions=process.env.DAYDREAM_CODEX_TOOLS==='1'?[excerptTool,lookupTool,previewTool]:[excerptTool]
  const supportedTool=(name:unknown)=>definitions.some(x=>x.name===name)
  const allowedItem=(v:RecordValue)=>['agentMessage','userMessage','reasoning'].includes(String(v.type))||
    (!!tools&&v.type==='dynamicToolCall'&&supportedTool(v.tool)&&!v.namespace)
  const seenToolCalls=new Set<string>()
  let deciding=false
  if (opts.questionThread) check(opts.workflow&&!opts.plan&&!opts.requestExcerpt,'NATIVE_SCOPE_DENIED')
  else if (opts.workflow) check(!resume && !opts.expectedAccount && !opts.expectedPreviousTurn)
  if (opts.plan) check(opts.workflow)
  if (opts.effort) check(['low', 'medium', 'high', 'xhigh', 'max'].includes(opts.effort), 'UNSUPPORTED_EFFORT')
  if (resume !== undefined) {
    id(resume)
    check(opts.expectedAccount, 'CODEX_ACCOUNT_REQUIRED')
    check(opts.expectedPreviousTurn && id(opts.expectedPreviousTurn), 'CODEX_PREVIOUS_TURN_REQUIRED')
  } else check(opts.expectedPreviousTurn === undefined, 'CODEX_THREAD_CHANGED')
  check(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(model) && !looksSecret(model), 'UNSUPPORTED_MODEL')
  check(
    opts.input.trim() && Buffer.byteLength(opts.input) <= 256 * 1024 && !looksSecret(opts.input),
    'UNSAFE_INPUT',
  )
  const outputSchema = JSON.parse(await readFile(new URL(
    opts.plan ? './codex-plan-schema.json' : './codex-schema.json', import.meta.url,
  ), 'utf8'))
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<RecordValue>>>()
  const done = Promise.withResolvers<Output>()
  void done.promise.catch(() => {})
  let seq = 0,
    thread = '',
    turn = '',
    text = '',
    ended = false,
    requested = false,
    steering = false
  let usage: { input_tokens: number; output_tokens: number; cached_input_tokens?: number } | undefined
  let timeout: NodeJS.Timeout
  let failed: Error | undefined
  let streamed = 0
  const early: RecordValue[] = []
  function abort(error: Error) {
    if (failed || ended) return
    failed = error
    if (turn) {
      try {
        send({ method: 'turn/interrupt', id: ++seq, params: { threadId: thread, turnId: turn } })
      } catch {}
    }
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
    done.reject(error)
  }
  function active() {
    if (failed) throw failed
    check(!signal.aborted && !ended, 'CANCELLED')
  }
  function call(method: string, params: RecordValue) {
    active()
    const entry = Promise.withResolvers<RecordValue>()
    pending.set(++seq, entry)
    try {
      send({ method, id: seq, params })
    } catch {
      pending.delete(seq)
      throw fault('CODEX_LIVE_CLOSED')
    }
    return entry.promise
  }
  function record(msg: RecordValue) {
    const method = msg.method
    const params = object(msg.params)
    if(method==='account/rateLimits/updated' && requested && !ended){
      const snapshot=params.rateLimits as RecordValue|undefined
      const limits=[snapshot?.primary,snapshot?.secondary].flatMap(row=>{
        if(!row||typeof row!=='object')return []
        const {usedPercent,windowDurationMins,resetsAt}=row as RecordValue
        return [{
          window:typeof windowDurationMins==='number'?windowDurationMins:undefined,
          percent:typeof usedPercent==='number'?usedPercent:undefined,
          reset:typeof resetsAt==='number'?resetsAt*1000:undefined,
        }]
      })
      opts.onMeter?.({limits})
      return
    }
    if (
      method === 'account/updated' ||
      method === 'model/rerouted' ||
      method === 'error' ||
      method === 'configWarning' ||
      method === 'warning' ||
      method === 'thread/compacted' ||
      String(method).startsWith('hook/')
    )
      throw fault('CODEX_LIVE_CHANGED')
    if (
      ![
        'turn/started',
        'turn/completed',
        'item/started',
        'item/completed',
        'item/agentMessage/delta',
        'thread/tokenUsage/updated',
      ].includes(String(method))
    )
      return
    if (!turn) {
      check(requested, 'CODEX_THREAD_CHANGED')
      check(early.length < 64)
      early.push(msg)
      return
    }
    check(params.threadId === thread && !ended)
    if (method === 'turn/started' || method === 'turn/completed') {
      const data = object(params.turn)
      check(data.id === turn && !data.error)
      if (method === 'turn/started') return
      if (data.items !== undefined)
        check(
          Array.isArray(data.items) &&
            data.items.every((item) =>
              allowedItem(object(item)),
            ),
          'CODEX_TOOL_UNSUPPORTED',
        )
      check(data.status === 'completed' && text && !steering && !deciding, 'CODEX_INCOMPLETE_TURN')
      // Only the final turn snapshot is returned. A prior partial update may
      // have described a different cache count or included a field now absent.
      if (usage?.cached_input_tokens != null && usage.cached_input_tokens <= usage.input_tokens)
        opts.onMeter?.({ cacheBasis: 'input-detail' })
      ended = true
      done.resolve({ text, usage })
      return
    }
    check(params.turnId === turn)
    if (method === 'item/agentMessage/delta') {
      // Only byte counts are public. Never expose partial JSON, reasoning,
      // source code or unredacted fragments in the progress channel.
      check(typeof params.delta === 'string')
      const prior = streamed
      streamed += Buffer.byteLength(params.delta)
      if (streamed && (!prior || Math.floor(prior / 1024) < Math.floor(streamed / 1024)))
        opts.progress?.('응답 수신 중 · ' + streamed.toLocaleString('ko-KR') + '바이트')
      return
    }
    if (method === 'thread/tokenUsage/updated') {
      const tokenUsage=object(params.tokenUsage)
      const stats = object(tokenUsage.last)
      if(typeof tokenUsage.modelContextWindow==='number')opts.onMeter?.({context:tokenUsage.modelContextWindow})
      const count = (n: unknown) => {
        check(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
        return n
      }
      usage = {
        input_tokens: count(stats.inputTokens),
        output_tokens: count(stats.outputTokens),
        ...(stats.cachedInputTokens == null ? {} : { cached_input_tokens: count(stats.cachedInputTokens) }),
      }
      return
    }
    const item = object(params.item)
    check(allowedItem(item), 'CODEX_TOOL_UNSUPPORTED')
    if (
      method === 'item/completed' &&
      item.type === 'agentMessage' &&
      (item.phase == null || item.phase === 'final_answer')
    ) {
      check(!text && typeof item.text === 'string' && Buffer.byteLength(item.text) <= 1024 * 1024)
      text = item.text
    }
  }
  function receive(raw: unknown) {
    if (failed || ended) return
    try {
      const msg = object(raw)
      if (msg.method !== undefined) {
        if (msg.id !== undefined) {
          if(msg.method==='item/tool/call'&&tools) {
            const args=object(msg.params)
            check(turn && !deciding && !steering && args.turnId===turn && args.threadId===thread &&
              supportedTool(args.tool) && !args.namespace && (typeof msg.id==='string'||typeof msg.id==='number'),
              'CODEX_TOOL_UNSUPPORTED')
            const ref=id(args.callId)
            check(!seenToolCalls.has(ref)&&seenToolCalls.size<4,'CODEX_TOOL_UNSUPPORTED')
            seenToolCalls.add(ref)
            deciding=true
            void tools(args.arguments,String(args.tool)).then(excerpt=>{
              if(ended||failed||signal.aborted)return
              deciding=false
              send({id:msg.id,result:{success:excerpt!==undefined,contentItems:[
                {type:'inputText',text:excerpt??'Read declined. Use only previously provided contents.'},
              ]}})
            }).catch(()=>abort(fault('CODEX_TOOL_UNSUPPORTED')))
            return
          }
          send({ id: msg.id, error: { code: -32601, message: 'Not supported' } })
          throw fault('CODEX_TOOL_UNSUPPORTED')
        }
        record(msg)
      } else {
        check(typeof msg.id === 'number' && pending.has(msg.id))
        if (msg.error) throw fault('CODEX_LIVE_REJECTED')
        pending.get(msg.id)!.resolve(object(msg.result))
        pending.delete(msg.id)
      }
    } catch (err) {
      abort(err as Error)
    }
  }
  const cancel = () => abort(fault('CANCELLED'))
  signal.addEventListener('abort', cancel, { once: true })
  timeout = setTimeout(() => abort(fault('TIMEOUT')), 30_000)
  try {
    listen(receive, () => abort(fault('CODEX_LIVE_CLOSED')))
    await call('initialize', { clientInfo: { name: 'daydream', title: 'DayDream', version },
      ...(tools?{capabilities:{experimentalApi:true}}:{}) })
    active()
    send({ method: 'initialized', params: {} })
    verifyConfig(await call('config/read', { cwd, includeLayers: false, excludeOrigins: true }))
    const account = accountOf(await call('account/read', { refreshToken: false }))
    check(!opts.expectedAccount || opts.expectedAccount === account, 'CODEX_ACCOUNT_CHANGED')
    // 0.180 uses paginated turns. Read only the last header, never a second
    // client's message bodies. Recheck after resume before sending any input.
    async function checkHead() {
      const page = await call('thread/turns/list', {
        threadId: resume,
        limit: 1,
        sortDirection: 'desc',
        itemsView: 'notLoaded',
      })
      check(Array.isArray(page.data) && page.data.length === 1, 'CODEX_THREAD_CHANGED')
      const last = object(page.data[0])
      check(
        last.id === opts.expectedPreviousTurn &&
          last.status === 'completed' &&
          !last.error &&
          last.itemsView === 'notLoaded' &&
          Array.isArray(last.items) &&
          !last.items.length,
        'CODEX_THREAD_CHANGED',
      )
      return page.itemsRevision
    }
    const previousRevision = resume ? await checkHead() : undefined
    const common = {
      model,
      modelProvider: 'openai',
      cwd,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      config: locked,
    }
    const reply = resume
      ? await call('thread/resume', { ...common, threadId: resume, excludeTurns: true })
      : await call('thread/start', { ...common, ephemeral: !!opts.workflow&&!opts.questionThread,
          ...(tools?{dynamicTools:definitions}:{}) })
    const info = object(reply.thread)
    thread = id(info.id)
    const policy = object(reply.sandbox)
    check(!resume || resume === thread, 'CODEX_THREAD_CHANGED')
    if(opts.questionThread)check(info.ephemeral===false,'NATIVE_RESUME_BLOCKED')
    check(
      reply.model === model &&
        reply.modelProvider === 'openai' &&
        info.modelProvider === 'openai' &&
        (!info.model || info.model === model),
      'CODEX_MODEL_CHANGED',
    )
    check(
      sameFolder(reply.cwd, cwd) &&
        sameFolder(info.cwd, cwd) &&
        policy.type === 'readOnly' &&
        (policy.networkAccess ?? false) === false &&
        reply.approvalPolicy === 'never' &&
        object(info.status).type === 'idle' &&
        Array.isArray(reply.instructionSources) &&
        !reply.instructionSources.length,
      'CODEX_LIVE_CONTROLS',
    )
    async function sameAccount() {
      check(
        accountOf(await call('account/read', { refreshToken: false })) === account,
        'CODEX_ACCOUNT_CHANGED',
      )
    }
    await sameAccount()
    if (resume) {
      const currentRevision = await checkHead()
      if (previousRevision != null && currentRevision != null)
        check(currentRevision === previousRevision, 'CODEX_THREAD_CHANGED')
    }
    await Promise.race([opts.beforeSend(), done.promise])
    requested = true
    const start = await call('turn/start', {
      threadId: thread,
      cwd,
      model,
      approvalPolicy: 'never',
      sandboxPolicy: sandbox,
      input: textInput(opts.input),
      ...(opts.effort ? { effort: opts.effort } : {}),
      outputSchema,
    })
    const current = object(start.turn)
    turn = id(current.id)
    check(current.status === 'inProgress' && turn !== opts.expectedPreviousTurn, 'CODEX_TURN_CHANGED')
    clearTimeout(timeout)
    timeout = setTimeout(() => abort(fault('TIMEOUT')), 180_000)
    async function steer(value: string) {
      active()
      check(
        !steering && !deciding && !!value.trim() && value.length <= 8192 && !looksSecret(value),
        'CODEX_STEER_UNAVAILABLE',
      )
      steering = true
      try {
        await sameAccount()
        await opts.beforeSteer?.(value)
        active()
        const result = await call('turn/steer', {
          threadId: thread,
          expectedTurnId: turn,
          input: textInput(value),
        })
        check(result.turnId === turn, 'CODEX_TURN_CHANGED')
      } catch (err) {
        abort(err as Error)
        throw err
      } finally {
        steering = false
      }
    }
    opts.onStart({ thread, account, turn, steer })
    for (const item of early) record(item)
    return await done.promise
  } catch (err) {
    abort(err as Error)
    throw err
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', cancel)
  }
}

// Do not treat a general TOML parser as a security policy. Only unambiguous
// single-line presentation/model preferences and project trust declarations
// are accepted. The CLI still enforces managed config and its own auth.
function preferences(text: string) {
  let group = ''
  let fields = 0
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (/^\[projects\.(?:"(?:[^"\\\x00-\x1f]|\\["\\])+"|'[^'\x00-\x1f]+')\]\s*(?:#.*)?$/.test(line)) {
      group = 'project'
      continue
    }
    if (/^\[(windows|tui|features)\]\s*(?:#.*)?$/.test(line)) {
      group = line.slice(1, line.indexOf(']'))
      continue
    }
    const pair = /^([a-z_]+)\s*=\s*(?:(["'])([\w.-]{1,96})\2|(true|false))\s*(?:#.*)?$/.exec(line)
    check(pair, 'CODEX_LIVE_CONFIG')
    const [, name, , value, bool] = pair
    const ok =
      (!group &&
        ((name === 'model' && !!value && !looksSecret(value)) ||
         (name === 'model_reasoning_effort' && ['none','minimal','low','medium','high','xhigh','max'].includes(value)) ||
         (name === 'model_verbosity' && ['low','medium','high'].includes(value)) ||
         (name === 'personality' && ['none','friendly','pragmatic'].includes(value)) ||
         (name === 'hide_agent_reasoning' && !!bool))) ||
      (group === 'project' && name === 'trust_level' && ['trusted','untrusted'].includes(value)) ||
      (group === 'features' && requiredFeatures.includes(name) && bool === 'false') ||
      (group === 'windows' && name === 'sandbox' && ['elevated','unelevated'].includes(value)) ||
      (group === 'tui' && name === 'theme' && !!value)
    check(ok, 'CODEX_LIVE_CONFIG')
    fields++
  }
  check(fields > 0, 'CODEX_LIVE_CONFIG')
}
export async function checkLiveHome(env: NodeJS.ProcessEnv) {
  const home = env.CODEX_HOME || (env.USERPROFILE && join(env.USERPROFILE, '.codex'))
  check(home && /^[A-Za-z]:[\\/]/.test(home) && isAbsolute(home), 'CODEX_HOME_UNSUPPORTED')
  check(sameFolder(await realpath(home), home) && (await lstat(home)).isDirectory(), 'CODEX_HOME_UNSUPPORTED')
  let stamp = ''
  for (const name of ['config.toml', 'hooks.json', 'AGENTS.md', 'AGENTS.override.md']) {
    const path = join(home, name)
    const info = await lstat(path,{bigint:true}).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw fault('CODEX_LIVE_CONFIG')
    })
    if (!info) continue
    check(info.isFile() && info.nlink === 1n && info.size <= 65536n, 'CODEX_LIVE_CONFIG')
    if (!info.size) continue
    check(name === 'config.toml', 'CODEX_LIVE_CONFIG')
    const fd = await open(path,'r')
    try {
      const same = (meta: BigIntStats) =>
        meta.isFile() && meta.ino === info.ino && meta.dev === info.dev && meta.nlink === 1n &&
        meta.size === info.size && meta.mtimeNs === info.mtimeNs
      check(same(await fd.stat({bigint:true})), 'CODEX_LIVE_CONFIG')
      const data = Buffer.alloc(Number(info.size))
      const {bytesRead} = await fd.read(data,0,data.length,0)
      check(bytesRead===data.length && same(await lstat(path,{bigint:true})), 'CODEX_LIVE_CONFIG')
      const text = data.toString('utf8')
      check(Buffer.from(text).equals(data) && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text), 'CODEX_LIVE_CONFIG')
      preferences(text)
      stamp=hashBody(text)
    } finally {
      await fd.close()
    }
  }
  return hashBody([win32.normalize(home).toLowerCase(),stamp])
}
export async function liveCodex(opts: LiveOptions): Promise<Output> {
  const { executable, cwd, env, signal } = opts
  check(
    isAbsolute(executable) &&
      basename(executable).toLowerCase() === 'codex.exe' &&
      (await lstat(executable)).isFile() &&
      isAbsolute(cwd) &&
      (await lstat(cwd)).isDirectory() &&
      !(await readdir(cwd)).length &&
      (await realpath(cwd)).toLowerCase() === resolve(cwd).toLowerCase(),
    'CODEX_LIVE_SCRATCH',
  )
  const scratch = await lstat(cwd, { bigint: true })
  async function verifyScratch() {
    const current = await lstat(cwd, { bigint: true })
    check(
      current.isDirectory() &&
        current.dev === scratch.dev &&
        current.ino === scratch.ino &&
        sameFolder(await realpath(cwd), cwd) &&
        !(await readdir(cwd)).length,
      'CODEX_LIVE_SCRATCH',
    )
  }
  const allowed = [
    'SystemRoot',
    'WINDIR',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'ProgramData',
    'HOMEDRIVE',
    'HOMEPATH',
    'USERNAME',
    'SYSTEMDRIVE',
    'ProgramFiles',
    'TEMP',
    'TMP',
    'CODEX_HOME',
    'Path',
  ]
  check(
    Object.keys(env).every((k) => allowed.includes(k)) &&
      env.SystemRoot &&
      (!env.Path || env.Path === join(env.SystemRoot, 'System32')),
    'CODEX_AUTH_CONFLICT',
  )
  const currentHome = async () => {
    try {
      return await checkLiveHome(env)
    } catch {
      throw fault('CODEX_LIVE_CONFIG')
    }
  }
  const homeStamp = await currentHome()
  check(!opts.homeStamp || homeStamp === opts.homeStamp, 'CODEX_LIVE_CONFIG')
  const unchanged = async () => {
    await verifyScratch()
    check(await currentHome() === homeStamp,'CODEX_LIVE_CONFIG')
    if (m6 && opts.fingerprint)
      check(toolIdentity(executable) === opts.fingerprint,'CODEX_PROFILE_CHANGED')
  }
  check(!signal.aborted, 'CANCELLED')
  const args = liveArgs(opts.featureArgs)
  const managed = m6 ? await managedDuplex(executable,args,{
    env,cwd,signal,timeoutMs:225_000,fingerprint:opts.fingerprint,
  }) : undefined
  const proc: DuplexServer = managed ?? spawn(executable, args, {
    env,
    cwd,
    shell: false,
    windowsHide: true,
    stdio: 'pipe',
  })
  let disconnect = () => {}
  let bytes = 0
  const limit = (chunk: Buffer) => {
    bytes += chunk.length
    if (bytes > 8 * 1024 * 1024) {
      disconnect()
      proc.kill()
    }
  }
  proc.stdout.on('data', limit)
  proc.stderr.on('data', limit)
  for (const channel of [proc, proc.stdin, proc.stdout, proc.stderr]) channel.on('error', () => disconnect())
  proc.on('close', () => disconnect())
  const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  try {
    return await liveProtocol(
      {
        ...opts,
        beforeSend: async () => {
          await unchanged()
          await opts.beforeSend()
        },
        beforeSteer: async (text) => {
          await unchanged()
          await opts.beforeSteer?.(text)
        },
      },
      (msg) => {
        check(proc.stdin.writable, 'CODEX_LIVE_CLOSED')
        proc.stdin.write(JSON.stringify(msg) + '\n')
      },
      (receive, stop) => {
        disconnect = stop
        check(proc.exitCode === null && proc.stdin.writable, 'CODEX_LIVE_CLOSED')
        lines.on('line', (line) => {
          try {
            receive(JSON.parse(line))
          } catch {
            stop()
          }
        })
      },
    )
  } finally {
    lines.close()
    proc.stdin.end()
    if (managed) await managed.shutdown()
    else if (proc.exitCode === null)
      await new Promise<void>((done) => {
        const timer = setTimeout(() => {
          proc.kill()
          done()
        }, 1500)
        proc.once('close', () => {
          clearTimeout(timer)
          done()
        })
      })
  }
}

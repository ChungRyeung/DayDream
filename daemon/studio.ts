import {expireRoleLinks} from './codex-role.ts'
import {resources as resourcePolicy} from './resource-policy.ts'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {realpathSync,statSync} from 'node:fs'
import {hashBody} from '../shared/local.ts'
import { z } from '../shared/flow.ts'
import { id, Problem, port } from '../shared/contracts.ts'
import { openPty, terminalPin, type PtySession } from './conpty.ts'
import { execution, m6, nodeRuntime } from './rust-host.ts'
import { diagnostics } from './providers.ts'
import { requireVerifiedLocal, requiresLocalInference } from './provider-policy.ts'
import { defaultOllamaModel } from '../web/graph.js'
import { featureArgs, restrictedEnv } from './codex.ts'
import { environment } from './cloud.ts'
import { binding, getOperator, type Binding, type Connection } from './workflow-tty.ts'
import type { Engine } from './engine.ts'
import { registerNativeViews, type NativeSession } from './native-view.ts'
import type { launchNative } from './native-pipe.ts'
import { NativeTerminal } from './native-terminal.ts'

// Only the interactive PC view owns a console. Never expose a command, working
// directory, environment, model tag, system shell or terminal input to a flow.
const roles = { plan: 'ollama', code: 'codex', test: 'claude', review: 'codex' } as const
type Role = keyof typeof roles
const dims = { cols: z.number().int().min(20).max(420), rows: z.number().int().min(6).max(190) }
const base = z.strictObject({ owner: id })
const permission = { claudePermission: z.literal(true).optional() }
const start = base.extend({ role: z.enum(['plan', 'code', 'test', 'review']), ...dims, ...permission,
  conversation:z.discriminatedUnion('mode',[
    z.strictObject({mode:z.literal('new'),consent:z.literal(true)}),
    z.strictObject({mode:z.literal('resume'),ref:id,consent:z.literal(true)}),
    z.strictObject({mode:z.literal('carry'),ref:id,consent:z.literal(true)}),
  ]).optional() })
type Conversation={session:string;identity:string;expires:number;submitted?:boolean;created?:number;source?:string
  ticket?:{proof:string;scope:string;expires:number}}
const handle = base.extend({ id })
const transfer = handle.extend({ destination: z.literal('native'), target: binding })
const reattach = base.extend({ target: binding, lease: id, ...dims })
const attach = base.extend({ target: binding, ...dims, ...permission, conversation:start.shape.conversation, ticket:id.optional() })
const adopt = handle.extend({
  text: z
    .string()
    .trim()
    .min(1)
    .max(1024 * 1024),
})
const send = handle.extend({ sequence: z.number().int().positive(), data: z.string().min(1).max(8192) })
const resize = handle.extend(dims)
const read = base.extend({
  cursors: z.array(z.strictObject({ id, after: z.number().int().nonnegative() })).max(4),
  partial: z.literal(true).optional(),
})
export type StudioEntry = {
  conversation?:z.infer<typeof start>['conversation']
  conversationRef?:string
  workflowContinuity?:string
  ticket?:string
  parked?:{lease:string;expires:number;native?:true}
  leaseRevision?: number
  lastInputDigest?: string
  id: string
  owner: string
  role: Role
  target?: Binding
  connection?: Connection
  placed?: boolean
  submitted?: boolean
  cols: number
  rows: number
  last: number
  state: 'starting' | 'running' | 'exited' | 'failed'
  exit?: number
  reason?: string
  pty?: PtySession
  stop: AbortController
  done?: Promise<void>
  input: number
  seq: number
  blocks: { seq: number; value: Buffer }[]
  bytes: number
  notify: Set<() => void>
}
type Entry = StudioEntry
const live = (s: Entry) => s.state === 'running' || s.state === 'starting'
function wake(s: Entry) {
  for (const done of [...s.notify]) done()
}
function safeError(e: unknown) {
  const message = (e as Error)?.message
  return /^[A-Z][A-Z_\d]{1,69}$/.test(message) ? message : 'PTY_START_FAILED'
}
function append(s: Entry, chunk: Buffer) {
  // Preserve split UTF-8 and VT sequences. Each tab decodes its own ordered buffer.
  for (let i = 0; i < chunk.length; i += 32768) {
    const b = Buffer.from(chunk.subarray(i, i + 32768))
    s.blocks.push({ seq: ++s.seq, value: b })
    s.bytes += b.length
  }
  while (s.bytes > 1024 * 1024 || s.blocks.length > 4096) s.bytes -= s.blocks.shift()!.value.length
  wake(s)
}
function describe(s: Entry) {
  return {
    ...(s.conversationRef?{conversationRef:s.conversationRef}:{}),
    id: s.id,
    role: s.target?.role ?? s.role,
    call: s.target?.call,
    placed: s.placed,
    submitted: s.submitted,
    provider: roles[s.role],
    model: s.connection?.model ?? (s.role === 'plan' ? defaultOllamaModel : undefined),
    state: s.state,
    exit: s.exit,
    reason: s.reason,
    cols: s.cols,
    rows: s.rows,
    input: s.input,
    pid: s.pty?.pid,
  }
}
function frame(s: Entry, after: number) {
  const first = s.blocks[0]?.seq ?? 1
  const skipped = after < first - 1
  // The retained blocks have contiguous sequence numbers. Avoid scanning a
  // full ring on each idle read, and cap a busy pane's contribution per poll.
  const blocks: Entry['blocks'] = []
  let bytes = 0
  for (let i = Math.max(0, after + 1 - first); i < s.blocks.length && blocks.length < 256; i++) {
    const block = s.blocks[i]
    if (bytes + block.value.length > 128 * 1024) break
    blocks.push(block)
    bytes += block.value.length
  }
  const cursor = blocks.at(-1)?.seq ?? after
  return {
    ...describe(s),
    after,
    skipped,
    cursor,
    more: cursor < s.seq,
    data: bytes ? Buffer.concat(blocks.map((b) => b.value), bytes).toString('base64') : '',
  }
}
export async function terminalSpec(role: Role, connection?: Connection) {
  const provider = roles[role]
  const [p] = await diagnostics(provider, provider === 'ollama')
  if (connection) {
    const expected = connection.profile
    if (
      p.provider !== expected.provider ||
      p.auth !== expected.auth ||
      p.version !== expected.version ||
      p.executable !== expected.executable ||
      p.fingerprint !== expected.fingerprint ||
      p.profileId !== expected.profileId ||
      (connection.model && !p.models.includes(connection.model))
    )
      throw new Problem(409, 'PROFILE_CHANGED')
  }
  if (!p.available || !p.executable) throw new Problem(409, p.reasons[0] ?? 'PROFILE_UNAVAILABLE')
  const js = provider === 'claude' && p.executable.endsWith('.js')
  if (!js && basename(p.executable).toLowerCase() !== provider + '.exe')
    throw new Problem(403, 'PTY_PROFILE_MISMATCH')
  const executable = js ? nodeRuntime() : p.executable
  let args: string[]
  const env = provider === 'claude' ? environment('claude', process.env) : restrictedEnv(process.env)
  if (provider === 'ollama') {
    const model = connection?.model ?? defaultOllamaModel
    requireVerifiedLocal(p, model)
    delete env.CODEX_HOME
    env.OLLAMA_HOST = '127.0.0.1:11434'
    env.OLLAMA_NO_CLOUD = '1'
    env.OLLAMA_NOHISTORY = '1'
    args = ['run', model, '--hidethinking', '--think=false']
  } else if (provider === 'codex') {
    if (p.auth !== 'chatgpt') throw new Problem(403, 'CODEX_LOGIN_REQUIRED')
    args = [
      '--no-daemon',
      '--sandbox',
      'read-only',
      '--ask-for-approval',
      'never',
      ...featureArgs,
      '-c',
      'mcp_servers={}',
      '-c',
      'project_doc_max_bytes=0',
      '-c',
      'model_provider="openai"',
      '-c',
      'web_search="disabled"',
      '-c',
      'history.persistence="none"',
    ]
  } else {
    if (p.auth !== 'claude.ai') throw new Problem(403, 'CLAUDE_LOGIN_REQUIRED')
    args = [
      ...(js ? [p.executable] : []),
      '--safe-mode',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--permission-mode',
      'dontAsk',
      '--disable-slash-commands',
      '--tools',
      '',
    ]
  }
  if (provider === 'claude') env.CLAUDE_CODE_SKIP_PROMPT_HISTORY = '1'
  if (connection?.model && provider !== 'ollama') args.push('--model', connection.model)
  if (connection?.outputTokens) throw new Problem(409, 'TTY_OUTPUT_LIMIT_UNSUPPORTED')
  if (connection?.effort) {
    if (!p.efforts?.[connection.model ?? '']?.includes(connection.effort))
      throw new Problem(409, 'UNSUPPORTED_EFFORT')
    args.push(
      ...(provider === 'codex'
        ? ['-c', 'model_reasoning_effort="' + connection.effort + '"']
        : ['--effort', connection.effort]),
    )
  }
  const targetPin = m6 ? terminalPin(executable, args) : undefined
  if (m6) await execution('provider', {
    provider, auth:p.auth, available: true, localOnly: false, verified: !!p.localOnlyVerified,
    direct: true, authorized: false, unattended: false,
  })
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  const continuity=provider==='claude'&&'interactiveResume' in p&&p.interactiveResume===true&&p.fingerprint?
    hashBody([p.auth,p.version,p.executable,p.fingerprint]):undefined
  return { args, executable, env, ...(targetPin ? { targetPin } : {}), ...(continuity?{continuity}:{}) }
}
export function registerStudio(
  app: FastifyInstance,
  home: string,
  backend = { open: openPty, spec: terminalSpec },
  engine?: Engine,
  native?: typeof launchNative,
) {
  const pool = new Map<string, Entry>()
  const workflowHistory=new Map<string,Conversation>()
  // Keep only local workflow identifiers and milestones. Never persist terminal
  // bytes, owner credentials, process IDs, provider session IDs or leases.
  type Step='connected'|'prepared'|'submitted'|'adopted'|'gap'|'parked'|'reattached'|'closed'
  type Log={role:string;attempt:string;call:string;at:string;step:Step}
  const progressKey='pc-cli-progress-v1'
  function mark(s:Entry,step:Step){
    if(!engine||!s.target)return
    const {runId,role,attempt,call}=s.target
    try{
      const log=engine.store.find<Log[]>(progressKey,runId)??[]
      if(step==='gap'&&log.some(x=>x.call===call&&x.step===step))return
      engine.store.save(progressKey,runId,[...log.slice(-511),{role,attempt,call,at:new Date().toISOString(),step}])
    }catch{
      // A missing observation must never cause a second Enter, acceptance or CLI launch.
    }
  }
  if(engine)app.post('/api/studio/progress',async req=>{
    pc(req)
    const {runId}=z.strictObject({runId:id}).parse(req.body)
    const run=engine.store.get(runId)
    if(run.collected||run.sessionState==='deleted')throw new Problem(410,'RECORD_NOT_FOUND')
    const connections=[]
    for(const entry of pool.values()){
      if(entry.target?.runId!==runId||!live(entry)||entry.stop.signal.aborted)continue
      const {role,attempt,call}=entry.target
      if(run.team?.roles[role]?.attemptId!==attempt)continue
      connections.push({role,attempt,call,state:entry.state,until:entry.parked?.expires})
    }
    return {log:engine.store.find<Log[]>(progressKey,runId)??[],connections}
  })
  const roleBook='studio-role-claude',directBook='studio-owner-claude'
  function projectScope(target:Binding){
    if(!engine)throw new Problem(403,'STUDIO_PC_ONLY')
    const r=engine.store.get(target.runId),i=r.input,role=r.team?.roles[target.role]
    if(!role||role.sourceAttempt||i.automation||i.localOnly||requiresLocalInference(i)||
       role.attemptId!==target.attempt||role.provider!=='claude'||role.memories?.length||
       !['plan','code','test','A','B'].includes(role.nodeRole??role.id))
      throw new Problem(403,'CLAUDE_RESUME_UNAVAILABLE')
    const root=realpathSync(i.dir),stat=statSync(root,{bigint:true})
    if(Object.values(r.team?.roles??{}).some(source=>source.memories?.length))
      throw new Problem(403,'CLAUDE_RESUME_UNAVAILABLE')
    const material=getOperator(engine,r.id).tty.historyMaterial(target)
    return hashBody([root,String(stat.dev),String(stat.ino),i.base,i.scope,i.recipe,i.flowId,i.flowVersion,
      i.files,i.tests,role.id,role.nodeRole,role.context,role.skills,role.hooks,role.resourceHash,
      role.readPaths,role.sendPaths,role.writePaths,material])
  }
  let closing = false
  function pc(req: FastifyRequest) {
    if (
      closing ||
      requiresLocalInference() ||
      req.headers['sec-fetch-site'] !== 'same-origin' ||
      req.headers.origin !== 'http://127.0.0.1:' + port ||
      req.headers['x-canvas-recorded']
    )
      throw new Problem(403, 'STUDIO_PC_ONLY')
  }
  function get(b: { id: string; owner: string }) {
    const s = pool.get(b.id)
    if (!s || s.owner !== b.owner) throw new Problem(404, 'TERMINAL_GONE')
    s.last = Date.now()
    return s
  }
  // Requests can still be awaiting provider checks when the operator parks the
  // console. A reattach may reuse the same tab and id, so owner equality alone
  // is insufficient for requests begun before that transfer.
  function ownsLease(s: Entry, revision: number | undefined) {
    return s.leaseRevision === revision && !s.parked && pool.get(s.id) === s
  }
  function checkLease(s: Entry, revision: number | undefined) {
    if (!ownsLease(s,revision)) throw new Problem(404, 'TERMINAL_GONE')
  }
  // Observation must not call get(), mark(), or the interactive read route.
  // No lease refresh, input, resize, gap record or new PTY arises from a viewer.
  if (engine) registerNativeViews(app, engine, pc, (owner, run) => {
    const sessions: NativeSession[] = []
    for (const s of pool.values()) {
      const t = s.target
      if (!t || t.runId !== run.id || s.owner !== owner || !s.connection ||
          !live(s) || s.stop.signal.aborted || Date.now() - s.last > 120_000 ||
          !ownsLease(s, s.leaseRevision)) continue
      const role = run.team?.roles[t.role]
      if (!role || role.id !== t.role || role.sourceAttempt || role.attemptId !== t.attempt) continue
      try {
        // The bound connection checks the active call and its claimed session ID.
        // Never forward the prompt returned by preview().
        s.connection.preview()
      } catch { continue }
      sessions.push({
        role: t.role, attempt: t.attempt, call: t.call, session: s.id,
        lease: s.leaseRevision ?? 0, cols: s.cols, rows: s.rows, state: s.state, through: s.seq,
        read: (after) => {
          const { cursor, state, more, skipped, data } = frame(s, after)
          return { after, cursor, state, more, skipped, data }
        },
      })
    }
    return sessions
  }, native)
  function stop(s: Entry) {
    s.stop.abort()
    s.pty?.close()
    wake(s)
  }
  async function release(s: Entry) {
    stop(s)
    await s.done
    pool.delete(s.id)
    s.blocks.length = 0
    s.bytes = 0
  }
  async function run(s: Entry) {
    let cwd: string | undefined
    let releaseSession:(()=>void)|undefined
    let uncertain = false
    const finished = Promise.withResolvers<number>()
    const policy=engine?.store&&resourcePolicy(engine.store)
    try {
      const provider=s.connection?.profile.provider??roles[s.role]
      if(policy)releaseSession=await policy.acquire({kind:'session',run:s.target?.runId??'',
        role:s.target?.role??s.role,provider,model:s.connection?.model,local:provider==='ollama'},s.stop.signal)
      s.stop.signal.throwIfAborted()
      const {continuity,...spec} = await backend.spec(s.role, s.connection)
      if (s.stop.signal.aborted) return
      if(s.conversation){
        if(!engine||!continuity||s.role!=='test'||!s.conversationRef)
          throw new Problem(409,'CLAUDE_RESUME_UNAVAILABLE')
        let identity=continuity
        if(s.target){
          const r=engine.store.get(s.target.runId)
          const role=r.team?.roles[s.target.role]
          if(!s.connection||s.connection.profile.provider!=='claude'||r.input.localOnly||r.input.automation||
            requiresLocalInference(r.input)||!role||role.sourceAttempt||role.attemptId!==s.target.attempt||
            ['review','coverage'].includes(role.nodeRole??role.id))throw new Problem(403,'CLAUDE_RESUME_UNAVAILABLE')
          getOperator(engine,r.id)
          s.workflowContinuity=hashBody([continuity,s.target,role.model,role.effort,role.resourceHash,s.connection.preview()])
          identity=hashBody([s.workflowContinuity,s.owner])
        }
        const history=directBook
        const carry=s.conversation.mode==='carry'
        if(carry){
          if(!s.target)throw new Problem(403,'STUDIO_PC_ONLY')
          const saved=engine.store.find<Conversation>(roleBook,s.conversationRef)
          if(!saved||saved.identity!==projectScope(s.target)||!saved.session||saved.expires<=Date.now()||
             workflowHistory.get(s.conversationRef)?.ticket)
            throw new Problem(409,'CLAUDE_RESUME_CHANGED')
          // The CLI may restore the user's conversation. The current run must
          // obtain a fresh placement, submission and adoption from the operator.
          workflowHistory.set(s.conversationRef,{session:saved.session,identity,expires:Math.min(saved.expires,Date.now()+7200000)})
        }
        const previous=s.conversation.mode!=='new'?
          (s.target?workflowHistory.get(s.conversationRef):engine.store.find<Conversation>(history,s.conversationRef)):undefined
        if(s.target&&previous?.ticket){
          const saved=previous.ticket
          if(!s.ticket||hashBody(s.ticket)!==saved.proof||saved.scope!==s.workflowContinuity||
              Math.min(saved.expires,previous.expires)<=Date.now())
            throw new Problem(409,'CLAUDE_RESUME_CHANGED')
          delete previous.ticket
          previous.identity=identity
          delete s.ticket
        }else if(s.ticket)throw new Problem(409,'CLAUDE_RESUME_CHANGED')
        if(s.conversation.mode!=='new'&&(!previous||previous.identity!==identity||previous.expires<=Date.now()))
          throw new Problem(409,'CLAUDE_RESUME_CHANGED')
        const session=previous?id.parse(previous.session):randomUUID()
        spec.args.push(previous?'--resume':'--session-id',session)
        if(!previous){
          const item={session,identity,created:Date.now(),expires:Date.now()+(s.target?2*3600000:7*86400000)}
          if(s.target)workflowHistory.set(s.conversationRef,item)
          else engine.store.save(history,s.conversationRef,item)
        }else if(s.target&&previous.submitted&&s.connection?.restorePlacement){
          await s.connection.restorePlacement()
          s.placed=s.submitted=true
        }
        // Recreate the same empty project location. Never reuse a leftover folder.
        const scoped=join(home,'ac-console-'+id.parse(s.conversationRef))
        await mkdir(scoped,{mode:0o700})
        cwd=scoped
      }
      cwd ??= await mkdtemp(join(home, 'ac-console-'))
      if(s.stop.signal.aborted)return
      const { cols, rows } = s
      s.pty = await backend.open({
        ...spec,
        cwd,
        cols: s.cols,
        rows: s.rows,
        signal: s.stop.signal,
        onRegister: pid => policy?.trackCli(s.id, pid),
        onUncertainExit: () => { uncertain = true },
        onData: (b) => append(s, b),
        onExit: finished.resolve,
      })
      policy?.trackCli(s.id,s.pty.pid)
      if (s.stop.signal.aborted) s.pty.close()
      else if (s.cols !== cols || s.rows !== rows) s.pty.resize(s.cols, s.rows)
      s.state = 'running'
      mark(s,'connected')
      if(s.submitted)mark(s,'submitted')
      wake(s)
      s.exit = await finished.promise
      if (s.exit !== 0 && !s.stop.signal.aborted) {
        s.reason = 'PTY_PROCESS_EXIT'
        s.state = 'failed'
      }
    } catch (e) {
      s.pty?.close()
      if (s.pty) await finished.promise
      if (!s.stop.signal.aborted) {
        s.reason = e instanceof Problem&&e.message==='RESOURCE_SESSION_LIMIT'?e.message:safeError(e)
        s.state = 'failed'
      }
    } finally {
      if (uncertain) {
        // A lost host is not evidence that the job tree is empty.
        s.reason = 'PTY_LOST'
        s.state = 'failed'
      } else {
        policy?.trackCli(s.id)
        releaseSession?.()
      }
      if (s.state !== 'failed') s.state = 'exited'
      mark(s,'closed')
      s.pty = undefined
      if (!uncertain) s.connection?.release()
      wake(s)
      // Exited parked consoles cannot be reattached or explicitly closed. Do
      // not keep a dead process' output and pool slot for the lease lifetime.
      if (s.parked) {
        pool.delete(s.id)
        s.blocks.length=0
        s.bytes=0
      }
      if (cwd && !uncertain) await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    }
  }
  let nextCleanup=0
  const timer = setInterval(() => {
    const now=Date.now()
    for(const [ref,c] of workflowHistory)if(c.expires<=now||(c.ticket&&c.ticket.expires<=now))workflowHistory.delete(ref)
    if(engine&&!closing&&now>=nextCleanup){
      nextCleanup=now+3600000
      try{
        expireRoleLinks(engine.store,now)
        for(const book of [directBook,roleBook])for(const ref of engine.store.keys(book)){
          const saved=engine.store.read<Conversation>(book,ref)
          if(saved.session&&saved.expires<=now)engine.store.save(book,ref,{expires:0})
        }
      }catch{console.warn('STUDIO_HISTORY_CLEANUP_DEFERRED')}
    }
    for (const s of pool.values()) if (s.parked ? s.parked.expires<=Date.now() : Date.now() - s.last > 120000) void release(s)
  }, 15000)
  timer.unref()
  app.addHook('onClose', async () => {
    closing = true
    clearInterval(timer)
    await Promise.all([...pool.values()].map(release))
  })
  // Only opaque DayDream references leave the daemon. Neither a CLI session
  // identifier nor an account token can be supplied by the client.
  app.post('/api/studio/remember-role',async req=>{
    pc(req)
    const b=handle.extend({consent:z.literal(true)}).parse(req.body)
    const s=get(b),ref=s.conversationRef
    linked(s)
    const item=ref&&workflowHistory.get(ref)
    if(!engine||!s.target||!s.submitted||s.parked||!ref||!item||!item.submitted||
       item.ticket||item.expires<=Date.now()||item.identity!==hashBody([s.workflowContinuity,s.owner]))
      throw new Problem(409,'CLAUDE_RESUME_CHANGED')
    const identity=projectScope(s.target),created=Date.now(),expires=created+7*86400000
    engine.store.save(roleBook,ref,{identity,session:item.session,created,expires,source:s.target.runId})
    return {expires}
  })
  app.post('/api/studio/history',async req=>{
    pc(req)
    if(!engine)throw new Problem(403,'STUDIO_PC_ONLY')
    const b=base.extend({target:binding.optional(),manage:z.literal(true).optional()}).parse(req.body)
    const book=b.target||b.manage?roleBook:directBook
    const identity=b.target?projectScope(b.target):b.manage?undefined:(await backend.spec('test')).continuity
    if(!b.manage&&!identity)throw new Problem(409,'CLAUDE_RESUME_UNAVAILABLE')
    const rows=engine.store.keys(book).flatMap(ref=>{
      const item=engine.store.read<Conversation>(book,ref)
      if(!item.session||item.expires<=Date.now()||(!b.manage&&item.identity!==identity))return []
      const busy=[...pool.values()].some(s=>s.conversationRef===ref&&live(s))||
        !!workflowHistory.get(ref)?.ticket
      return [{ref,created:item.created??item.expires-7*86400000,expires:item.expires,
        source:item.source?.slice(0,8),busy}]
    })
    return rows.sort((a,b)=>b.created-a.created)
  })
  app.post('/api/studio/history-forget',async req=>{
    pc(req)
    if(!engine)throw new Problem(403,'STUDIO_PC_ONLY')
    const b=base.extend({ref:id,workflow:z.boolean(),consent:z.literal(true)}).parse(req.body)
    if([...pool.values()].some(s=>s.conversationRef===b.ref&&live(s)))throw new Problem(409,'PROVIDER_BUSY')
    const book=b.workflow?roleBook:directBook
    if(engine.store.find(book,b.ref))engine.store.save(book,b.ref,{expires:0})
    workflowHistory.delete(b.ref)
    return {forgotten:true}
  })
  app.post('/api/studio/pause-history',async req=>{
    pc(req)
    const b=handle.extend({consent:z.literal(true)}).parse(req.body)
    const s=get(b),ref=s.conversationRef,scope=s.workflowContinuity
    const record=ref&&workflowHistory.get(ref)
    if(!engine||!record||!scope||!s.target||!s.connection||!s.submitted||s.parked||
      record.ticket||record.expires<=Date.now()||record.identity!==hashBody([scope,s.owner])||
      s.state!=='running'||s.stop.signal.aborted)throw new Problem(409,'CLAUDE_RESUME_UNAVAILABLE')
    getOperator(engine,s.target.runId)
    s.connection.preview()
    const ticket=randomUUID(),expires=Math.min(record.expires,Date.now()+15*60000)
    record.ticket={proof:hashBody(ticket),scope,expires}
    await release(s)
    return {ref,ticket,expires}
  })
  function parkEntry(s: Entry, toNative = false, retiring = false) {
    if((s.state!=='running'&&!(retiring&&s.state==='starting'))||s.stop.signal.aborted||s.parked)
      throw new Problem(409,'TERMINAL_CLOSED')
    if(s.target && !retiring){
      if(!engine||!s.connection)throw new Problem(403,'LIVE_CONTROL_DENIED')
      getOperator(engine,s.target.runId)
      s.connection.preview()
    }
    const lease=randomUUID(),expires=Date.now()+(s.target?5:30)*60_000
    s.leaseRevision=(s.leaseRevision??0)+1
    s.owner=randomUUID()
    s.parked={lease,expires,...(toNative?{native:true as const}:{})}
    mark(s,'parked')
    wake(s)
    return {lease,expires}
  }
  app.post('/api/studio/park',async req=>{
    pc(req)
    const b=z.union([handle,transfer]).parse(req.body)
    const s=get(b)
    if('destination' in b){
      if(!s.target||hashBody(b.target)!==hashBody(s.target)) throw new Problem(409,'TTY_CALL_CHANGED')
      // The browser cannot re-use or recover a credential surrendered to native.
      const {expires}=parkEntry(s,true)
      return {expires}
    }
    return parkEntry(s)
  })
  function resumeEntry(b:z.infer<typeof reattach>, fromNative=false) {
    const s=[...pool.values()].find(t=>t.parked?.lease===b.lease)
    if(!engine||!s?.parked||!s.target||!s.connection||!s.pty||s.parked.expires<=Date.now()||
        !!s.parked.native!==fromNative||s.stop.signal.aborted||s.state!=='running'||hashBody(b.target)!==hashBody(s.target))
      throw new Problem(409,'TERMINAL_GONE')
    getOperator(engine,s.target.runId)
    s.connection.preview()
    s.pty.resize(b.cols,b.rows)
    if(s.conversationRef&&s.workflowContinuity){
      const saved=workflowHistory.get(s.conversationRef)
      if(saved&&saved.expires>Date.now())saved.identity=hashBody([s.workflowContinuity,b.owner])
    }
    s.cols=b.cols
    s.rows=b.rows
    s.parked=undefined
    s.owner=b.owner
    mark(s,'reattached')
    s.last=Date.now()
    return s
  }
  app.post('/api/studio/reattach',async req=>{
    pc(req)
    const s=resumeEntry(reattach.parse(req.body))
    return {...describe(s),replayThrough:s.seq}
  })
  app.post('/api/studio/reconnect',async req=>{
    pc(req)
    return describe(resumeDirect(start.extend({lease:id}).parse(req.body)))
  })
  function resumeDirect(b:z.infer<typeof start>&{lease:string},native=false){
    const s=[...pool.values()].find(t=>t.parked?.lease===b.lease&&t.role===b.role)
    if(!s?.parked||!!s.parked.native!==native||s.target||s.parked.expires<=Date.now()||s.stop.signal.aborted||s.state!=='running')
      throw new Problem(409,'TERMINAL_GONE')
    if([...pool.values()].some(t=>!t.target&&t.owner===b.owner&&t.role===b.role))throw new Problem(409,'TTY_IN_USE')
    if(!s.pty)throw new Problem(409,'TERMINAL_GONE')
    s.pty.resize(b.cols,b.rows)
    s.cols=b.cols
    s.rows=b.rows
    s.parked=undefined
    s.owner=b.owner
    s.last=Date.now()
    return s
  }
  app.post('/api/studio/start', async (req) => {
    pc(req)
    return describe(startDirect(start.parse(req.body)))
  })
  function startDirect({claudePermission, ...b}: z.infer<typeof start>){
    if (roles[b.role] === 'claude' && !claudePermission)
      throw new Problem(403, 'CLAUDE_LAUNCH_PERMISSION_REQUIRED')
    if(b.conversation&&(!engine||b.role!=='test'||b.conversation.mode==='carry'))throw new Problem(403,'STUDIO_PC_ONLY')
    const ref=b.conversation?.mode==='resume'?b.conversation.ref:b.conversation?randomUUID():undefined
    if(ref&&[...pool.values()].some(s=>s.conversationRef===ref&&live(s)))throw new Problem(409,'PROVIDER_BUSY')
    const old = [...pool.values()].find((s) => !s.target && s.owner === b.owner && s.role === b.role)
    if(old&&b.conversation)throw new Problem(409,'PROVIDER_BUSY')
    if (old) return old
    if (pool.size >= 8) throw new Problem(409, 'TERMINAL_LIMIT')
    const s: Entry = {
      ...b,
      conversationRef:ref,
      id: randomUUID(),
      state: 'starting',
      last: Date.now(),
      stop: new AbortController(),
      input: 0,
      seq: 0,
      bytes: 0,
      blocks: [],
      notify: new Set(),
    }
    pool.set(s.id, s)
    s.done = run(s)
    return s
  }
  function attachEntry({claudePermission, ...b}: z.infer<typeof attach>) {
    if (!engine) throw new Problem(403, 'LIVE_CONTROL_DENIED')
    if(b.ticket&&b.conversation?.mode!=='resume')throw new Problem(409,'CLAUDE_RESUME_CHANGED')
    const ref=b.conversation&&b.conversation.mode!=='new'?b.conversation.ref:b.conversation?randomUUID():undefined
    if(ref&&[...pool.values()].some(s=>s.conversationRef===ref&&live(s)))throw new Problem(409,'PROVIDER_BUSY')
    const existing = [...pool.values()].find(
      (s) => s.owner === b.owner && s.target?.call === b.target.call && live(s),
    )
    if (existing) {
      if(b.conversation)throw new Problem(409,'TTY_IN_USE')
      getOperator(engine, b.target.runId)
      if (
        existing.stop.signal.aborted ||
        existing.target?.role !== b.target.role ||
        existing.target?.runId !== b.target.runId ||
        existing.target?.attempt !== b.target.attempt
      )
        throw new Problem(409, 'TTY_CALL_CHANGED')
      if (existing.connection?.profile.provider === 'claude' && !claudePermission)
        throw new Problem(403, 'CLAUDE_LAUNCH_PERMISSION_REQUIRED')
      return existing
    }
    if (pool.size >= 8) throw new Problem(409, 'TERMINAL_LIMIT')
    const s: Entry = {
      ...b,
      conversationRef:ref,
      id: randomUUID(),
      role: 'code',
      last: Date.now(),
      state: 'starting',
      stop: new AbortController(),
      input: 0,
      seq: 0,
      blocks: [],
      bytes: 0,
      notify: new Set(),
    }
    s.connection = getOperator(engine, b.target.runId).tty.bind(b.target, s.id, () => {
      stop(s)
      if (m6) return s.done
    }, claudePermission)
    s.role =
      s.connection.profile.provider === 'ollama'
        ? 'plan'
        : s.connection.profile.provider === 'claude'
          ? 'test'
          : 'code'
    pool.set(s.id, s)
    s.done = run(s)
    return s
  }
  app.post('/api/studio/attach', async (req) => {
    pc(req)
    return describe(attachEntry(attach.parse(req.body)))
  })
  function linked(s: Entry) {
    if (!s.connection || !s.target || !s.pty || s.stop.signal.aborted || s.state !== 'running' || !engine)
      throw new Problem(409, 'TERMINAL_CLOSED')
    getOperator(engine, s.target.runId)
    return s.connection
  }
  app.post('/api/studio/preview', async (req) => {
    pc(req)
    const s = get(handle.parse(req.body))
    return { text: linked(s).preview() }
  })
  async function placeEntry(s:Entry) {
    const c = linked(s)
    const revision=s.leaseRevision
    await backend.spec(s.role, c)
    checkLease(s,revision)
    await c.place((text) => {
      checkLease(s,revision)
      linked(s)
      // Single-line type-in only. Never inject Return or answer a trust prompt.
      const bytes = Buffer.from(text, 'utf8')
      try {
        for (let offset = 0; offset < bytes.length; offset += 32768)
          s.pty!.write(bytes.subarray(offset, offset + 32768))
      } catch (error) {
        stop(s)
        throw error
      }
      s.placed = true
      mark(s,'prepared')
    })
  }
  app.post('/api/studio/place', async (req) => {
    pc(req)
    await placeEntry(get(handle.parse(req.body)))
    return { placed: true }
  })
  async function adoptEntry(s:Entry, text:string) {
    const c = linked(s)
    if (!s.submitted) throw new Problem(409, 'TTY_TASK_REQUIRED')
    const revision=s.leaseRevision
    await backend.spec(s.role, c)
    checkLease(s,revision)
    linked(s).adopt(text)
    mark(s,'adopted')
  }
  app.post('/api/studio/adopt', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    pc(req)
    const b = adopt.parse(req.body)
    await adoptEntry(get(b),b.text)
    return { ok: true }
  })
  app.post('/api/studio/read', async (req) => {
    pc(req)
    const b = read.parse(req.body)
    // A long poll frequently overlaps a park or close. New clients accept
    // a per-cursor tombstone containing only their own request identifiers.
    const expired:{id:string;after:number;expired:true}[]=[]
    const queries = b.cursors.flatMap(({ id, after }) => {
      if(b.partial && pool.get(id)?.owner!==b.owner){
        expired.push({id,after,expired:true})
        return []
      }
      const s=get({ id, owner: b.owner })
      return [{ s, after, revision:s.leaseRevision }]
    })
    if (!expired.length && queries.length && queries.every(({ s, after }) => live(s) && s.seq === after)) {
      if (queries.some(({ s }) => s.notify.size >= 3)) throw new Problem(429, 'TERMINAL_BUSY')
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(t)
          for (const { s } of queries) s.notify.delete(finish)
          resolve()
        }
        const t = setTimeout(finish, 950)
        for (const { s } of queries) s.notify.add(finish)
      })
    }
    return [...expired,...queries.map(({ s, after, revision }) => {
      if (b.partial && !ownsLease(s,revision)) return {id:s.id,after,expired:true}
      checkLease(s,revision)
      const result=frame(s,after)
      if(result.skipped)mark(s,'gap')
      return result
    })]
  })
  async function inputEntry(b:z.infer<typeof send>) {
    const s = get(b)
    if (!s.pty || s.state !== 'running' || s.stop.signal.aborted) throw new Problem(409, 'TERMINAL_CLOSED')
    const revision=s.leaseRevision
    if (b.sequence === s.input) {
      if (hashBody(b.data)!==s.lastInputDigest) throw new Problem(409,'TERMINAL_STALE')
      return { sequence: s.input }
    }
    if (b.sequence !== s.input + 1) throw new Problem(409, 'TERMINAL_STALE')
    const write=()=>{
      checkLease(s,revision)
      if (!s.pty || s.state !== 'running' || s.stop.signal.aborted || get(b)!==s || b.sequence!==s.input+1)
        throw new Problem(409,'TERMINAL_STALE')
      s.pty.write(Buffer.from(b.data, 'utf8'))
      s.input=b.sequence
      s.lastInputDigest=hashBody(b.data)
    }
    if (s.placed && !s.submitted && b.data === '\r') {
      const c=linked(s)
      await backend.spec(s.role,c)
      checkLease(s,revision)
      if(!c.submit)throw new Problem(409,'TTY_TASK_REQUIRED')
      await c.submit(()=>{linked(s);write()})
      s.submitted = true
      mark(s,'submitted')
      const history=s.target&&s.conversationRef&&workflowHistory.get(s.conversationRef)
      if(history)history.submitted=true
    } else write()
    return { sequence: s.input, placed:s.placed, submitted:s.submitted }
  }
  app.post('/api/studio/input', async (req) => {
    pc(req)
    return inputEntry(send.parse(req.body))
  })
  app.post('/api/studio/resize', async (req) => {
    pc(req)
    const b = resize.parse(req.body),
      s = get(b)
    if (s.pty && s.state === 'running') s.pty.resize(b.cols, b.rows)
    s.cols = b.cols
    s.rows = b.rows
    return { ok: true }
  })
  app.post('/api/studio/close', async (req) => {
    pc(req)
    const s = get(handle.parse(req.body))
    await release(s)
    return { ok: true }
  })

  // Private factory for trusted native workbench windows only. No synthetic
  // browser headers, network endpoint, CLI arguments or terminal credentials.
  return () => {
    if (!engine || closing || requiresLocalInference()) throw new Problem(403,'STUDIO_PC_ONLY')
    return new NativeTerminal(engine, {
      closing:()=>closing,
      entries:()=>pool.values(),
      current:id=>pool.get(id),
      independent:(request,lease)=>lease?
        resumeDirect(start.extend({lease:id}).parse({...request,lease}),true):startDirect(start.parse(request)),
      attach:(owner,target,cols,rows,claudePermission)=>attachEntry(attach.parse({owner,target,cols,rows,claudePermission})),
      resume:(owner,target,lease,cols,rows)=>resumeEntry(reattach.parse({owner,target,lease,cols,rows}),true),
      park:parkEntry,
      preview:s=>linked(s).preview(),
      place:placeEntry,
      adopt:(s,text)=>adoptEntry(s,adopt.shape.text.parse(text)),
      input:(s,sequence,data)=>inputEntry(send.parse({owner:s.owner,id:s.id,sequence,data})),
      page(s,after) {
        const {cursor,state,more,skipped,data}=frame(s,after)
        if(skipped) mark(s,'gap')
        return {after,cursor,state,more,skipped,data}
      },
      release,
    })
  }
}

import {beginRoleLink,roleLinks,type ArchiveContext} from './codex-role.ts'
import { m6, quarantineExecution, quarantined } from './rust-host.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readSelectedFile, writeCopy, verifyCopy } from './workspace.ts'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from '../shared/flow.ts'
import { clean, id, looksSecret, port, Problem, type AgentRole } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import type { NativeTurn } from './native-session.ts'
import type { Engine } from './engine.ts'
import type { Proposal, ProviderRequest, ProviderProgress, Profile } from './provider-types.ts'
import { requiresLocalInference, requireVerifiedLocal } from './provider-policy.ts'
import { interactivePrompt, interactiveProposal } from './interactive-format.ts'

const selected = new AsyncLocalStorage<string[]>()
type NativeChoice={stamp:string;questionThread?:true;archive?:true;fromRun?:string}
const steerSelection = new AsyncLocalStorage<Map<string, NativeChoice>>()
type QuestionThread={
  binding:Omit<NativeTurn,'steer'>;stamp:string;role:string;attempt:string;scope:string
  cwd:string;prompt:string;expires:number;accepted?:true;clarification?:string
}
function threadScope(r:AgentRole,q:ProviderRequest){
  return hashBody([r.id,r.nodeRole,r.identity,r.resourceHash,r.signature,r.hostPlanHash,r.provider,
    r.model,r.effort,r.files,r.writePaths,r.readPaths,r.sendPaths,q.model,q.effort,q.files,
    q.readOnly,q.create,q.remove,q.moves,q.cwd])
}
const roleId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_.-]+$/)
export const binding = z.strictObject({ runId: id, role: roleId, attempt: id, call: id })
export type Binding = z.infer<typeof binding>
const ownedByPC = (req: FastifyRequest) =>
  !requiresLocalInference() &&
  req.headers.origin === 'http://127.0.0.1:' + port &&
  req.headers['sec-fetch-site'] === 'same-origin'
const supported = (provider: string) => ['codex', 'claude', 'ollama'].includes(provider)
function assertCurrent(value: unknown): asserts value {
  if (!value) throw new Problem(409, 'TTY_CALL_CHANGED')
}
function validateNote(text: string) {
  if (
    text.length > 2048 ||
    !text.isWellFormed() ||
    clean(text) !== text ||
    looksSecret(text) ||
    /-----BEGIN |(?:token|passwd|password|secret|api[_-]?key|cookie|authorization|비밀번호)["'\s]*[:=]|(?:[a-z\d_-]{12,128}\.){2}[a-z\d_-]{8,}|(?:^|\s)Bearer\s+\S+|<\/?(?:think|thinking|analysis|reasoning)(?:\s|>)/i.test(
      text,
    )
  )
    throw new Problem(400, 'SECRET_DETECTED')
}
function allowedModel(profile: Profile, model?: string) {
  if (
    !profile.available ||
    !supported(profile.provider) ||
    (model && (!profile.models.includes(model) || !model.match(/^[a-z0-9][a-z0-9._:/+-]{0,159}$/i)))
  )
    throw new Problem(409, 'TTY_PROFILE_UNSUPPORTED')
  if (profile.provider === 'ollama') requireVerifiedLocal(profile, model)
}

// Trusted PC launch only. Explicit choices are scoped to the execution being
// constructed, never written into a reusable graph, receipt or provider profile.
export function withPcCanvasRoles<T>(plan: import('./flow-plan.ts').CanvasPlan, roles: string[], start: () => T): T {
  if (requiresLocalInference(plan.input) || plan.input.automation || plan.automation)
    throw new Problem(403, 'STUDIO_PC_ONLY')
  if (roles.length > 32 || new Set(roles).size !== roles.length)
    throw new Problem(400, 'TTY_SELECTION_INVALID')
  for (const id of roles) {
    const role = plan.summary.roles.find(r=>r.id===id)
    const choice = plan.choices[id]
    if (!roleId.safeParse(id).success || !role || role.reason || !choice || !supported(role.provider) ||
        choice.profile.provider!==role.provider || role.localSteps || role.outputTokens ||
        (plan.input.localOnly && role.provider!=='ollama')) throw new Problem(409, 'TTY_SELECTION_INVALID')
    allowedModel(choice.profile,role.model)
  }
  return steerSelection.run(new Map(), () => selected.run([...roles], start))
}

export class Reissue extends Error {
  edit = false
  text: string
  interactive: boolean
  constructor(text: string, interactive: boolean) {
    super('OPERATOR_REISSUE')
    this.text = text
    this.interactive = interactive
  }
}
type Line = ProviderProgress & { at: string; attempt: string }
type Turn = {
  excerpt?:{id:string;fingerprint:string;path:string;first:number;last:number;tool:string;preview:string;expiresAt:string;resolve:(ok:boolean)=>void}
  editPath?:string
  collecting?:boolean
  editing?:boolean
  id: string
  role: string
  source: AgentRole
  live: boolean
  native?: NativeTurn
  steerCount: number
  steering: boolean
  attempt: string
  profile: Profile
  request: ProviderRequest
  interactive: boolean
  canRepeat: boolean
  lines: Line[]
  stop: AbortController
  answer: ReturnType<typeof Promise.withResolvers<Proposal>>
  change?: Reissue
  canRepeatNow: (interactive: boolean) => boolean
  claimed?: string
  detach?: () => void | Promise<void>
  prompt?: string
  placed: boolean
  submitted?: boolean
  placing: boolean
  finished: boolean
  started: string
}
export type Connection = {
  profile: Profile
  model?: string
  effort?: ProviderRequest['effort']
  outputTokens?: number
  preview: () => string
  restorePlacement?: () => Promise<void>
  place: (write: (value: string) => void) => Promise<void>
  submit?: (enter: () => void) => Promise<void>
  adopt: (text: string) => void
  release: () => void
}
export class WorkflowTTY {
  onSubmitted?:(role:string,folder:string,files:{path:string;content:string}[])=>void
  private initial = new Set(selected.getStore() ?? [])
  private pendingNative = new Map(steerSelection.getStore() ?? [])
  // One instance per run. No provider identifiers are placed in role records,
  // events, JSON responses, saved workflows or the retry queue.
  private questions=new Map<string,QuestionThread>()
  private continuations=new Map<string,QuestionThread>()
  offersResume(role:string,attempt:string){
    const q=this.questions.get(attempt)
    if(q&&!q.accepted&&q.expires<=Date.now())this.questions.delete(attempt)
    return !!q&&q.role===role&&!q.accepted&&q.expires>Date.now()&&!this.closed
  }
  resumeUntil(role:string,attempt:string){
    return this.offersResume(role,attempt)?new Date(this.questions.get(attempt)!.expires).toISOString():undefined
  }
  disconnectQuestion(role:string,attempt:string){
    assertCurrent(this.offersResume(role,attempt))
    this.questions.delete(attempt)
    this.revision++
  }
  answerChoice(role:string,attempt:string,accept:boolean){
    const q=this.questions.get(attempt)
    if(q&&q.role===role){
      if(accept)q.accepted=true
      else this.questions.delete(attempt)
    }
  }
  bindClarification(role:AgentRole,previous:string,clarification:string){
    const q=this.questions.get(previous)
    this.questions.delete(previous)
    if(!q?.accepted)return
    if(q.role!==role.id||q.expires<=Date.now()||!clarification||this.closed)
      throw new Problem(409,'NATIVE_RESUME_BLOCKED')
    this.continuations.set(role.attemptId,{...q,clarification})
  }
  continuationFolder(role:AgentRole){
    return this.continuations.get(role.attemptId)?.cwd
  }
  private edits = new Map<string,string>()
  armEdit(r:AgentRole) {
    this.rearm(r,false)
    this.edits.set(r.id,r.attemptId)
  }
  private armed = new Map<string, string>()
  private turns = new Map<string, Turn>()
  private revision = 0
  get version() { return this.revision }
  private recent = new Map<string, Line[]>()
  private closed = false
  planned(r: AgentRole) {
    return this.initial.has(r.id) || this.armed.get(r.id) === r.attemptId || this.edits.get(r.id)===r.attemptId
  }
  rearm(r: AgentRole, interactive: boolean) {
    this.edits.delete(r.id)
    this.initial.delete(r.id)
    this.pendingNative.delete(r.id)
    if (interactive) this.armed.set(r.id, r.attemptId)
    else this.armed.delete(r.id)
    this.revision++
  }
  snapshot(allowed: boolean) {
    return {
      revision: this.revision,
      armed: allowed ? [...new Set([...this.initial, ...this.armed.keys()])] : [],
      pendingNative: allowed ? [...this.pendingNative.keys()] : [],
      recent: allowed ? Object.fromEntries(this.recent) : {},
      turns: !allowed
        ? []
        : [...this.turns.values()].map((t) => ({
            call: t.id,
            role: t.role,
            attempt: t.attempt,
            interactive: t.interactive,
            provider: t.profile.provider,
            model: t.request.model,
            review: t.request.task === 'review',
            editing:!!t.editing,
            editPath:t.editPath,
            excerpt:t.excerpt?{id:t.excerpt.id,fingerprint:t.excerpt.fingerprint,path:t.excerpt.path,
              tool:t.excerpt.tool,preview:t.excerpt.preview,
              first:t.excerpt.first,last:t.excerpt.last,expiresAt:t.excerpt.expiresAt}:undefined,
            canEdit:!t.request.task&&!t.editing&&!t.interactive&&t.canRepeat&&!t.steering,
            live: t.live,
            steering: t.steering,
            steerCount: t.steerCount,
            steerable: !!t.native && !t.steering && !t.change && t.steerCount < 8,
            canRepeat: t.canRepeat && !t.steering,
            canSwitch: t.canRepeat && !t.steering && !t.request.outputTokens && !t.source.localSteps && !t.editing,
            attached: !!t.claimed,
            placed: t.placed,
            submitted: !!t.submitted,
            changing: !!t.change,
            started: t.started,
            lines: t.lines,
          })),
    }
  }
  private active(t: Turn) {
    assertCurrent(
      !this.closed && !t.finished && !t.change && this.turns.get(t.role) === t && !t.request.signal.aborted,
    )
  }
  private get(b: Binding) {
    const t = this.turns.get(b.role)
    assertCurrent(t && t.attempt === b.attempt && t.id === b.call)
    this.active(t)
    return t
  }
  historyMaterial(b:Binding){
    const t=this.get(b), q=t.request, p=t.profile
    if(!t.interactive||p.provider!=='claude'||!p.interactiveResume||!p.fingerprint||q.localOnly||
       (q.task&&q.task!=='plan'))throw new Problem(403,'CLAUDE_RESUME_UNAVAILABLE')
    // A changed goal is allowed. The role, routing, context permissions, tools
    // and actual payload files must still match the consented conversation.
    return hashBody([p.auth,p.version,p.executable,p.fingerprint,q.model,q.effort,q.task,
      q.files,q.readOnly,q.create,q.moves,q.remove,q.appendTests])
  }
  decideExcerpt(b:Binding,requestId:string,fingerprint:string,allow:boolean){
    const t=this.get(b),p=t.excerpt
    assertCurrent(p && p.id===requestId && p.fingerprint===fingerprint && Date.parse(p.expiresAt)>Date.now())
    return ()=>{if(t.excerpt===p){t.excerpt=undefined;p.resolve(allow)}}
  }
  private async excerpt(t:Turn,args:unknown,tool='daydream_excerpt') {
    this.active(t)
    const pathField=z.string().min(1).max(2048)
    const schema=tool==='daydream_lookup'?z.strictObject({path:pathField,literal:z.string().min(1).max(120)}):
      tool==='daydream_preview'?z.strictObject({path:pathField,before:z.string().min(1).max(1024),after:z.string().max(1024)}):
      z.strictObject({path:pathField,first:z.number().int().positive(),last:z.number().int().positive()})
    const parsed=schema.safeParse(args)
    if(!parsed.success||t.excerpt||!t.native||t.steering)return
    const operation=parsed.data
    const {path}=operation
    const source=t.request.files.find(x=>x.path===path)
    if(!source||looksSecret(path)||looksSecret(JSON.stringify(operation)))return
    const lines=source.content.split(/\r?\n/)
    let first=1,last=lines.length,excerpt:string
    if('literal' in operation){
      const matches=lines.flatMap((line,i)=>line.includes(operation.literal)?[{number:i+1,line}]:[])
      excerpt=JSON.stringify({...operation,total:matches.length,matches:matches.slice(0,12)})
    }else if('before' in operation){
      const offset=source.content.indexOf(operation.before)
      const unique=offset>=0 && source.content.indexOf(operation.before,offset+1)<0
      excerpt=JSON.stringify({...operation,match:unique?'unique':offset<0?'missing':'ambiguous',
        line:unique?source.content.slice(0,offset).split('\n').length:undefined,written:false})
    }else{
      first=operation.first
      last=operation.last
      if(last<first||last-first>=120||last>lines.length)return
      excerpt=JSON.stringify({path,first,lines:lines.slice(first-1,last)})
    }
    if(Buffer.byteLength(excerpt)>12*1024||looksSecret(excerpt)||clean(excerpt)!==excerpt)return
    const gate=Promise.withResolvers<boolean>(),requestId=randomUUID()
    const fingerprint=hashBody([requestId,t.id,t.attempt,t.role,tool,first,last,excerpt])
    const deny=()=>gate.resolve(false), signal=t.request.signal
    const timer=setTimeout(deny,60_000)
    signal.addEventListener('abort',deny,{once:true})
    t.excerpt={id:requestId,fingerprint,path,first,last,tool,preview:excerpt,expiresAt:new Date(Date.now()+60_000).toISOString(),resolve:gate.resolve}
    this.note(t,{kind:'status',text:'Codex · '+tool+' · PC 결정 대기'})
    try{
      const ok=await gate.promise
      this.active(t)
      if(!ok){this.note(t,{kind:'status',text:'재전송 거절 또는 기한 만료'});return}
      await t.request.beforeSteer?.(excerpt)
      this.active(t)
      this.note(t,{kind:'status',text:'PC 1회 허용 · '+tool+' '+fingerprint.slice(0,10)})
      return excerpt
    }finally{
      signal.removeEventListener('abort',deny)
      clearTimeout(timer)
      t.excerpt=undefined
      this.revision++
    }
  }
  private note(t: Turn, line: ProviderProgress) {
    if (t.finished || t.change || t.request.signal.aborted) return
    const text = clean(line.text)
    if (!text || looksSecret(text)) return
    t.lines.push({ ...line, attempt:t.attempt, text: text.slice(0, 1200), at: new Date().toISOString() })
    if (t.lines.length > 28) t.lines.shift()
    this.revision++
  }
  async invoke(
    role: AgentRole,
    request: ProviderRequest,
    dispatch: () => Promise<Proposal>,
    allowed: boolean,
    canRepeat: boolean,
    profile: Profile,
    canRepeatNow: (interactive: boolean) => boolean = () => canRepeat,
    archiveContext?:ArchiveContext,
  ): Promise<Proposal> {
    const editing=this.edits.get(role.id)===role.attemptId
    const interactive = !editing && this.planned(role)
    if(editing && (!allowed||requiresLocalInference()||request.task||role.sourceAttempt))throw new Problem(403,'LIVE_CONTROL_DENIED')
    const previous=this.continuations.get(role.attemptId)
    this.continuations.delete(role.attemptId)
    const choice=this.pendingNative.get(role.id)
    const stamp = previous?.stamp??choice?.stamp
    const persistent=!!previous||!!choice?.questionThread||!!choice?.archive
    if(persistent){
      if(!allowed||!stamp||editing||interactive||request.task||role.sourceAttempt||role.context||
         role.skills?.length||role.hooks?.length||role.memories?.length||
         !['code','test','A','B'].includes(role.nodeRole??role.id))
        throw new Problem(403,'NATIVE_SCOPE_DENIED')
      if(previous&&(!previous.accepted||previous.role!==role.id||previous.expires<=Date.now()||
        !previous.clarification||!request.instruction.endsWith(previous.clarification)||
        sha(request.instruction.slice(0,-previous.clarification.length))!==previous.prompt||
        threadScope(role,request)!==previous.scope))
        throw new Problem(409,'NATIVE_RESUME_BLOCKED')
    }
    if (!allowed || requiresLocalInference()) {
      if (interactive || stamp) throw new Problem(403, 'LIVE_CONTROL_DENIED')
      return dispatch()
    }
    assertCurrent(!this.closed && !this.turns.has(role.id))
    if (stamp) {
      if (
        interactive || request.localOnly || !request.beforeSteer ||
        profile.provider !== 'codex' || !profile.nativeSession || profile.nativeStamp !== stamp ||
        !request.model || request.outputTokens || (request.task && request.task !== 'plan') ||
        role.provider !== 'codex' || role.sourceAttempt ||
        !['code', 'test', 'plan', 'A', 'B'].includes(role.nodeRole ?? role.id) ||
        process.env.DAYDREAM_CODEX_LIVE !== '1'
      ) throw new Problem(403, 'NATIVE_SCOPE_DENIED')
      allowedModel(profile, request.model)
    }
    if (interactive) {
      if (role.localSteps) throw new Problem(409,'LOCAL_TOOLS_PC_REQUIRED')
      if (request.outputTokens) throw new Problem(409, 'TTY_OUTPUT_LIMIT_UNSUPPORTED')
      allowedModel(profile, request.model)
      if (request.localOnly && profile.provider !== 'ollama') throw new Problem(403, 'LOCAL_ONLY_UNVERIFIED')
      if (request.task === 'review' && !canRepeat) throw new Problem(409, 'BUDGET_EXHAUSTED')
    }
    if(choice?.archive&&(!archiveContext||previous||!stamp))throw new Problem(403,'NATIVE_SCOPE_DENIED')
    const history=choice?.archive?beginRoleLink(archiveContext!,role,request,stamp!,choice.fromRun):undefined
    this.rearm(role, false)
    const stop = new AbortController()
    const parent = request.signal
    request.signal = AbortSignal.any([parent, stop.signal])
    request.signal.throwIfAborted()
    const t: Turn = {
      editing,
      id: randomUUID(),
      role: role.id,
      source: role,
      live: !!stamp,
      steering: false,
      steerCount: 0,
      attempt: role.attemptId,
      request,
      profile,
      interactive,
      canRepeat,
      canRepeatNow,
      lines: [],
      answer: Promise.withResolvers<Proposal>(),
      stop,
      placed: false,
      placing: false,
      finished: false,
      started: new Date().toISOString(),
    }
    this.turns.set(role.id, t)
    this.revision++
    const cancel = () => {
      if (interactive || t.editPath) t.answer.reject(request.signal.reason)
    }
    request.signal.addEventListener('abort', cancel, { once: true })
    try {
      if(editing) {
        const path=join(request.cwd,'operator-'+t.id)
        await writeCopy(path,request.files)
        this.active(t)
        t.editPath=path
        this.revision++
        this.note(t,{kind:'status',text:'PC 편집권 인계 · 허용 파일을 저장한 뒤 제출하세요.'})
        return await t.answer.promise
      }
      if (interactive) {
        this.note(t, { kind: 'status', text: '이 노드의 CLI 연결 대기 · PC에서 직접 제출' })
        return await t.answer.promise
      }
      request.onProgress = (event) => this.note(t, event)
      if (stamp) {
        if(!persistent&&(process.env.DAYDREAM_CODEX_EXCERPT==='1'||process.env.DAYDREAM_CODEX_TOOLS==='1') && allowed && !request.localOnly && !requiresLocalInference())
          request.requestExcerpt=(args,tool)=>this.excerpt(t,args,tool)
        const prior=previous?.binding??history?.binding
        request.native = {
          workflow: true,
          ...(persistent?{questionThread:true as const}:{}),
          resume: prior?.thread,
          expectedAccount: prior?.account,
          expectedPreviousTurn: prior?.turn,
          onStart: (native) => {
            this.active(t)
            t.native = native
            this.note(t, { kind: 'status', text: 'Codex 현재 턴에 지시를 전달할 수 있습니다.' })
          },
          close: () => { t.native = undefined },
        }
      }
      const answer = await dispatch()
      request.signal.throwIfAborted()
      if(history&&t.native&&!answer.question&&!t.steering&&!t.change&&!t.steerCount)history.save(t.native)
      if(stamp&&persistent&&t.native&&answer.question&&!t.steering&&!t.change&&!t.steerCount){
        const {thread,turn,account}=t.native
        this.questions.set(t.attempt,{binding:{thread,turn,account},stamp,role:t.role,attempt:t.attempt,
          scope:threadScope(role,request),cwd:request.cwd,prompt:sha(request.instruction),expires:Date.now()+900000})
      }
      return answer
    } catch (err) {
      // Do not start a replacement until the existing provider actually unwound.
      if (
        t.change &&
        !parent.aborted &&
        !this.closed &&
        (err as Error)?.message !== 'JOB_UNKNOWN' &&
        (err as { code?: string })?.code !== 'JOB_UNKNOWN'
      )
        throw t.change
      throw err
    } finally {
      request.signal.removeEventListener('abort', cancel)
      request.onProgress = undefined
      t.excerpt?.resolve(false)
      request.requestExcerpt=undefined
      if (stamp) {
        request.native?.close()
        request.native = undefined
      }
      t.finished = true
      try {
        if (m6 && t.detach) await this.drain(t.detach, parent, !!t.change)
        else t.detach?.()
      } finally {
        if (!this.closed && !interactive && !t.change) this.recent.set(t.role, t.lines.slice(-6))
        this.turns.delete(role.id)
        this.revision++
      }
    }
  }
  // Keep the turn claimed until Studio confirms that the entire job has
  // stopped. A delayed shutdown must not race a replacement or slot reuse.
  private async drain(detach: () => void | Promise<void>, parent: AbortSignal, replacing: boolean) {
    try { await detach() } catch { quarantineExecution() }
    if (quarantined()) throw new Problem(409, 'JOB_UNKNOWN')
    if (replacing) parent.throwIfAborted()
  }
  async collectEdit(b:Binding,offline?:{
    image:string;instructionHash:string;results:{path:string;before:string;after:string}[];guard:()=>void
  }) {
    const t=this.get(b)
    assertCurrent(t.editing && t.editPath && !t.collecting && !t.request.task)
    const dir=t.editPath!
    t.collecting=true
    try {
      const after=[]
      const edits=[]
      for(const prior of t.request.files){
        this.active(t)
        const {file}=await readSelectedFile(dir,prior.path)
        after.push(file)
        if(prior.content===file.content)continue
        if(t.request.readOnly?.includes(file.path))throw new Problem(403,'OUT_OF_SCOPE')
        if(looksSecret(file.content))throw new Problem(400,'SECRET_DETECTED')
        edits.push(file)
      }
      await verifyCopy(dir,after)
      this.active(t)
      if(!edits.length)throw new Problem(409,'NO_CHANGES')
      if(offline){
        offline.guard()
        // Compare against the exact files collected for this proposal. A
        // manual edit made between the CLI preview and submit must not ride
        // along with an approved offline result.
        const expected=new Map(offline.results.map(f=>[f.path,f]))
        if(expected.size!==offline.results.length||expected.size!==edits.length||
          edits.some(f=>{
            const row=expected.get(f.path)
            const origin=t.request.files.find(p=>p.path===f.path)
            return !origin||!row||row.before!==sha(origin.content)||row.after!==sha(f.content)
          }))throw new Problem(409,'ISOLATED_RESULT_CHANGED')
      }
      this.onSubmitted?.(t.role,dir,after)
      t.source.feedbackHash=hashBody([t.source.feedbackHash,'operator-files',t.attempt,t.id,edits,
        ...(offline?[offline.image,offline.instructionHash,offline.results]:[])])
      const label=offline?'PC 격리 에이전트 · '+offline.image.slice(0,19):'PC 직접 편집'
      const proposal={edits,summary:label+' · '+edits.length+'개 파일',operatorConfirmed:true}
      t.answer.resolve(proposal)
    }catch(error){t.collecting=false;throw error}
  }
  restart(b: Binding, text: string, interactive: boolean, edit=false,offline=false) {
    const t = this.get(b)
    const unattached=offline&&!t.claimed&&!t.placing&&!t.placed&&t.profile.provider==='ollama'
    assertCurrent(!t.collecting && !t.editing && (!edit || ((!t.interactive||unattached)&&!t.request.task)))
    assertCurrent(!t.steering)
    if(interactive&&t.source.localSteps)throw new Problem(409,'LOCAL_TOOLS_PC_REQUIRED')
    if (interactive && t.request.outputTokens) throw new Problem(409, 'TTY_OUTPUT_LIMIT_UNSUPPORTED')
    if (interactive) allowedModel(t.profile, t.request.model)
    validateNote(text)
    if (!t.canRepeatNow(interactive)) throw new Problem(409, 'BUDGET_EXHAUSTED')
    t.change = new Reissue(text.trim(), interactive)
    t.change.edit=edit
    this.revision++
    t.stop.abort()
  }
  prepareSteer(b: Binding, text: string) {
    const t = this.get(b)
    const native = t.native
    validateNote(text)
    assertCurrent(native && t.live && !t.steering && t.steerCount < 8)
    // The request key is committed before the one and only external write.
    return async () => {
      this.active(t)
      assertCurrent(t.native === native && !t.steering)
      t.steering = true
      this.note(t, { kind: 'status', text: '현재 턴에 추가 지시 전달 중' })
      try {
        await native.steer(text)
        t.source.feedbackHash = hashBody([t.source.feedbackHash, b.attempt, hashBody(text)])
        t.steerCount++
        this.note(t, { kind: 'status', text: 'Codex 수신 확인 · 추가 지시 ' + t.steerCount + '회' })
      } catch {
        this.note(t, { kind: 'status', text: '추가 지시 수신 불명 · 자동 재전송 없이 중단' })
        t.stop.abort()
        throw new Problem(409, 'STEER_UNKNOWN')
      } finally {
        t.steering = false
        this.revision++
      }
    }
  }
  isolatedEdit(role:string) {
    const t=this.turns.get(role)
    assertCurrent(t&&t.editPath&&t.editing&&!t.collecting&&!t.request.task)
    this.active(t)
    const files=t.request.files.map(x=>x.path)
    return {folder:t.editPath,role:t.role,call:t.id,attempt:t.attempt,files,
      original:t.request.files.map(f=>({path:f.path,hash:sha(f.content)})),
      writable:files.filter(p=>!t.request.readOnly?.includes(p))}
  }
  bind(b: Binding, session: string, detach: () => void | Promise<void>, claudePermission?: true): Connection {
    const t = this.get(b)
    if (!t.interactive || t.claimed) throw new Problem(409, 'TTY_IN_USE')
    // A custom role name or a conversation-history choice cannot authorize a launch.
    // Check the live provider before claiming the session, never a client-supplied label.
    if (t.profile.provider === 'claude' && !claudePermission)
      throw new Problem(403, 'CLAUDE_LAUNCH_PERMISSION_REQUIRED')
    const prompt = interactivePrompt(t.request)
    t.claimed = session
    t.detach = detach
    t.placed = false
    t.submitted = false
    const check = () => {
      this.active(t)
      assertCurrent(t.claimed === session)
    }
    this.revision++
    return {
      profile: t.profile,
      model: t.request.model,
      effort: t.request.effort,
      outputTokens: t.request.outputTokens,
      restorePlacement:async()=>{
        check()
        assertCurrent(t.profile.provider==='claude'&&t.request.task!=='review'&&!t.placed&&t.request.beforeSteer)
        await t.request.beforeSteer('')
        check()
        t.placed=true
        t.submitted=true
        this.note(t,{kind:'status',text:'같은 Claude Code 역할에서 이전 제출 상태를 이어갑니다.'})
      },
      preview: () => {
        check()
        return prompt
      },
      place: async (write) => {
        check()
        if (t.placing || t.placed) throw new Problem(409, 'TTY_ALREADY_STAGED')
        t.placing = true
        try {
          // Recheck permission and memory immediately before the sensitive write.
          await t.request.beforeSend?.('stage')
          check()
          write(prompt)
          t.placed = true
          this.note(t, { kind: 'status', text: '작업 준비 · 터미널에서 Enter 대기' })
        } finally {
          t.placing = false
        }
      },
      submit: async enter => {
        check()
        if(!t.placed || t.placing || t.submitted) throw new Problem(409,'TTY_TASK_REQUIRED')
        // Revalidate the same attempt and its grants after the operator edits the prompt.
        await t.request.beforeSend?.('stage')
        check()
        if(t.submitted) throw new Problem(409,'TTY_ALREADY_STAGED')
        enter()
        t.submitted=true
        t.request.onTerminalSubmit?.()
        this.note(t,{kind:'status',text:'터미널에 Enter 전달 · 응답 확인 후 채택 가능'})
      },
      adopt: (text) => {
        check()
        if (!t.placed) throw new Problem(409, 'TTY_TASK_REQUIRED')
        if (t.request.task === 'review') {
          // A typed verdict must never satisfy an independent review.
          if (!text.trim()) throw new Problem(400, 'TTY_NOTE_REQUIRED')
          this.restart(b, text, false)
          return
        }
        const proposal = interactiveProposal(t.request, text)
        if (looksSecret(JSON.stringify(proposal))) throw new Problem(400, 'SECRET_DETECTED')
        t.finished = true
        t.answer.resolve(Object.assign(proposal, { operatorConfirmed: true }))
      },
      release: () => {
        if (t.claimed !== session || t.finished) return
        t.claimed = undefined
        t.detach = undefined
        t.placed = false
        t.submitted = false
        this.note(t, { kind: 'status', text: '터미널 연결 종료 · 이 노드에서 다시 열 수 있습니다.' })
      },
    }
  }
  close() {
    this.closed = true
    for (const t of this.turns.values()) t.stop.abort()
    this.initial.clear()
    this.pendingNative.clear()
    this.questions.clear()
    this.continuations.clear()
    this.armed.clear()
    this.recent.clear()
  }
}

export function getOperator(engine: Engine, runId: string) {
  const live = engine.slots.get(runId)?.team?.live
  if (!live || !live.controllable(engine.store.get(runId))) throw new Problem(403, 'LIVE_CONTROL_DENIED')
  return live
}

export function registerWorkflowTTY(app: FastifyInstance, engine: Engine) {
  app.post('/api/studio/codex-links',async req=>{
    if(!ownedByPC(req)||req.headers['x-canvas-recorded'])throw new Problem(403,'STUDIO_PC_ONLY')
    const b=z.strictObject({runId:id,forget:roleId.optional(),consent:z.literal(true).optional()}).parse(req.body)
    if(b.forget&&!b.consent)throw new Problem(403,'NATIVE_SCOPE_DENIED')
    return roleLinks(engine.store,b.runId,b.forget)
  })
  // One PC launch only. No automation entry point and no durable terminal grant.
  app.addHook('preHandler', (req, _, done) => {
    const raw = req.headers['x-canvas-interactive']
    const extra = req.headers['x-canvas-codex-steer']
    if (raw === undefined && extra === undefined) return done()
    if (
      !ownedByPC(req) ||
      req.method !== 'POST' ||
      !['/api/runs', '/api/flows/run'].includes(req.routeOptions.url ?? '') ||
      (raw !== undefined && typeof raw !== 'string') ||
      (extra !== undefined && typeof extra !== 'string')
    )
      return done(new Problem(403, 'STUDIO_PC_ONLY'))
    let roles: string[]
    let picks: ({role:string}&NativeChoice)[]
    try {
      roles = raw === undefined ? [] : z.array(roleId).min(1).max(32).parse(JSON.parse(raw))
      picks = extra === undefined ? [] : z.array(z.strictObject({
        role: roleId, stamp: z.string().regex(/^[a-f0-9]{64}$/),
        questionThread:z.literal(true).optional(),
        archive:z.literal(true).optional(),fromRun:id.optional(),
      })).min(1).max(32).parse(JSON.parse(extra))
      const chosen = [...roles, ...picks.map((p) => p.role)]
      if (chosen.length > 32 || new Set(chosen).size !== chosen.length)
        return done(new Problem(400, 'TTY_SELECTION_INVALID'))
    } catch {
      return done(new Problem(400, 'TTY_SELECTION_INVALID'))
    }
    const body = req.body as {
      team?: { roles?: Record<string, { provider: string; model?: string }> }
      graph?: {
        localOnly?: boolean
        nodes?: Array<{ kind: string; id: string; config?: { provider?: string; model?: string; role?: string } }>
      }
      planHash?: string
      localOnly?: boolean
      localInference?: boolean
      botId?: string
      automation?: unknown
      reply?: unknown
    }
    const records = req.routeOptions.url === '/api/runs' ? body?.team?.roles : undefined
    const nodes = req.routeOptions.url === '/api/flows/run' ? body?.graph?.nodes : undefined
    for (const key of roles) {
      const provider =
        records && Object.hasOwn(records, key)
          ? records[key]?.provider
          : Array.isArray(nodes)
            ? nodes.find((n) => n?.id === key && n.kind === 'Agent')?.config?.provider
            : undefined
      if (!provider || !supported(provider)) return done(new Problem(409, 'TTY_SELECTION_INVALID'))
    }
    if (picks.length && (
      !body?.planHash || body.localOnly || body.graph?.localOnly || body.localInference ||
      body.botId || body.automation || body.reply || process.env.DAYDREAM_CODEX_LIVE !== '1'
    )) return done(new Problem(403, 'NATIVE_SCOPE_DENIED'))
    for (const pick of picks) {
      const teamRole = records && Object.hasOwn(records, pick.role) ? records[pick.role] : undefined
      const node = Array.isArray(nodes)
        ? nodes.find((n) => n?.id === pick.role && n.kind === 'Agent')?.config
        : undefined
      const target = teamRole ?? node
      if((pick.fromRun&&!pick.archive)||(pick.archive&&pick.questionThread))return done(new Problem(403,'NATIVE_SCOPE_DENIED'))
      if((pick.questionThread||pick.archive)&&(!['code','test','A','B'].includes(teamRole?pick.role:node?.role??'')||
        (req.body as {rerun?:unknown}).rerun))return done(new Problem(403,'NATIVE_SCOPE_DENIED'))
      if (
        target?.provider !== 'codex' || !target.model ||
        !(teamRole
          ? ['code', 'test', 'plan', 'A', 'B'].includes(pick.role)
          : ['code', 'test', 'plan'].includes(node?.role ?? ''))
      ) return done(new Problem(403, 'NATIVE_SCOPE_DENIED'))
    }
    const pending = new Map(picks.map(({ role, ...choice }) => [role, choice] as const))
    steerSelection.run(pending, () => selected.run(roles, done))
  })
  app.post('/api/runs/:id/console', { bodyLimit: 16384 }, async (req) => {
    if (!ownedByPC(req) || req.headers['x-canvas-recorded']) throw new Problem(403, 'STUDIO_PC_ONLY')
    const runId = id.parse((req.params as { id: string }).id)
    return operatorCommand(engine,runId,req.body)
  })
}
export async function operatorCommand(engine: Engine, runId: string, input: unknown) {
  const request = z.discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('steer'),
      role: roleId,
      attempt: id,
      call: id,
      submission: id,
      text: z.string().trim().min(1).max(2048),
    }),
    z.strictObject({
      action: z.literal('schedule'),
      role: roleId,
      attempt: id,
      interactive: z.boolean(),
      revision: z.number().int().nonnegative(),
    }),
    z.strictObject({
      action: z.literal('restart'),
      role: roleId,
      attempt: id,
      call: id,
      interactive: z.boolean(),
      text: z.string().max(2048),
    }),
    z.strictObject({action:z.literal('edit'),role:roleId,attempt:id,call:id}),
    z.strictObject({action:z.literal('submitEdit'),role:roleId,attempt:id,call:id}),
    z.strictObject({action:z.literal('disconnectQuestion'),role:roleId,attempt:id,questionId:id}),
    z.strictObject({action:z.literal('excerpt'),role:roleId,attempt:id,call:id,requestId:id,
      fingerprint:z.string().regex(/^[a-f0-9]{64}$/),allow:z.boolean()}),
  ])
    const body = request.parse(input)
    if(body.action==='disconnectQuestion'){
      const live=getOperator(engine,runId)
      const r=engine.store.get(runId)
      const agent=r.team?.roles[body.role]
      assertCurrent(agent?.state==='question'&&agent.provider==='codex'&&agent.attemptId===body.attempt&&
        agent.questionId===body.questionId)
      live.tty.disconnectQuestion(body.role,body.attempt)
      return {ok:true}
    }
    if(body.action==='excerpt'){
      const live=getOperator(engine,runId)
      assertCurrent(!body.allow||!live.paused)
      engine.store.claim(body.requestId,'codex-excerpt',runId,body,()=>{
        const release=live.tty.decideExcerpt({...body,runId},body.requestId,body.fingerprint,body.allow)
        engine.store.onCommit(release)
        return {id:runId}
      })
      return {ok:true}
    }
    if (body.action === 'steer') {
      const key = body.submission
      let forward: (() => Promise<void>) | undefined
      const { fresh } = engine.store.claim(key, 'workflow-steer', runId, body, () => {
        const operator = getOperator(engine, runId)
        assertCurrent(!operator.paused)
        forward = operator.tty.prepareSteer({ ...body, runId }, body.text)
        return { id: runId }
      })
      if (fresh && forward) {
        await forward()
        engine.store.save('workflow-steer-received', key, { accepted: true })
      }
      if (!engine.store.find<{ accepted: boolean }>('workflow-steer-received', key)?.accepted)
        throw new Problem(409, 'STEER_UNKNOWN')
      return { ok: true }
    }
    const live = getOperator(engine, runId)
    if(body.action==='edit'||body.action==='submitEdit'){
      assertCurrent(!live.paused)
      if(body.action==='edit')live.tty.restart({...body,runId},'',false,true)
      else await live.tty.collectEdit({...body,runId})
      return {ok:true}
    }
    if (body.action === 'schedule') {
      const current = engine.store.get(runId)
      const state = live.view(current)
      const r = current.team?.roles[body.role]
      assertCurrent(
        r &&
          state.editable.includes(body.role) &&
          !state.console.pendingNative.includes(body.role) &&
          r.attemptId === body.attempt &&
          state.console.revision === body.revision,
      )
      if (body.interactive && !supported(r.provider)) throw new Problem(409, 'TTY_PROFILE_UNSUPPORTED')
      live.tty.rearm(r, body.interactive)
    } else live.tty.restart({ ...body, runId }, body.text, body.interactive)
    return { ok: true }
}

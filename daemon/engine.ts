import {beginOrigin,guardOrigin} from './origin.ts'
import {resources as resourcePolicy} from './resource-policy.ts'
import {withHookReview,previousHooks,setHookUse,type Drift} from './hook-drift.ts'
import { canDisableHooks,teamGrant,permitTeamHooks } from './team-hooks.ts'
import { chooseAttempt, protectedWorkRoot,rememberWorkRoots } from './attempt-space.ts'
import { roleProof, recordReply } from './run-evidence.ts'
import { hostPlan } from './host-plan.ts'
import { assertProjectRequest, projectFor } from './project-policy.ts'
import { checkPolicy as registeredRuntime } from './checks.ts'
import { nativeSession } from './native-session.ts'
import { localTrace } from './local-trace.ts'
import { localLoop } from './local-loop.ts'
import { recordToolOutput } from './tool-output.ts'
import { FlowExecution } from './flow-run.ts'
import type { CanvasPlan } from './flow-plan.ts'
import { TeamExecution } from './team-run.ts'
import type { TeamPlan, choice } from './team-plan.ts'
import { requiresLocalInference, requireVerifiedLocal } from './provider-policy.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { registerAttemptGit } from './gc.ts'
import { rememberEdit } from './edit-notices.ts'
import { Writer } from './journal.ts'
import { Ownership, registryPath } from './ownership.ts'
import { pathsFor, prepareReview, sensitivePath } from './review.ts'
import { suiteHash, assessment } from './verify.ts'
import { repositoryIdentity } from './merge.ts'
import { monitor } from './monitor.ts'
import { isAbsolute, join, relative, sep } from 'node:path'
import {
  active,
  handoffPaths,
  clean,
  looksSecret,
  Problem,
  type Selection,
  type ToolPlan,
  type RunInput,
  type Run,
} from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { preview, snapshot, propose, type TextFile } from './workspace.ts'
import {reserveEstimate} from './budget.ts'
import {openUsage} from './usage-report.ts'
import { checkCommand, checkSlot, compareChecks, pairedSlot, requireCheckBoundary } from './checks.ts'
import { testRunner, workspaceTests } from '../web/graph.js'
import { lockSelected } from './dependencies.ts'
import { dispatch, resolveRoute } from './providers.ts'
import { Sessions, resourceSelection, type Plan } from './sessions.ts'
import { invokeHook, scanResources } from './resources.ts'
import { writeCopy, verifyCopy, textFile } from './workspace.ts'
import { readDisk } from './effects.ts'
import type { ProviderRequest, Proposal } from './provider-types.ts'
import { type hookDecision } from '../shared/contracts.ts'
import type { Store } from './store.ts'
import {deadline,execution,executionPin,inEngine,isolateProject,m6,nodeRuntime,quarantined} from './rust-host.ts'

type RequestModel = (input: ProviderRequest) => Promise<Proposal>
export function codeOf(err: unknown) {
  const e = err as NodeJS.ErrnoException
  for (const code of [e?.code, e?.message]) if (code && /^[A-Z][A-Z0-9_]{1,64}$/.test(code)) return code
  return 'INTERNAL_ERROR'
}
const safeText = (s: string) => (looksSecret(s) ? '[민감한 내용 생략]' : clean(s))
const normalized = (paths: string[]) => paths.map((p) => p.replaceAll('\\', '/'))
function overlaps(a: string, b: string) {
  const rel = relative(a, b)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
function sources(input: Selection) {
  return {
    dir: input.dir,
    base: input.base,
    files: [...input.files, ...input.tests],
    create: input.create,
    remove: input.remove,
    moves: input.moves,
  }
}
function validate(home: string, input: Selection) {
  isolateProject(input.dir)
  if (!isAbsolute(input.dir) || protectedWorkRoot(input.dir)||overlaps(home, input.dir) || overlaps(input.dir, home))
    throw new Problem(400, 'OVERLAPPING_WORKSPACE')
  if (overlaps(registryPath, input.dir) || overlaps(input.dir, registryPath))
    throw new Problem(400, 'OVERLAPPING_WORKSPACE')
  if (
    [...(input.remove ?? []), ...(input.moves ?? []).map((m) => m.from)].some((p) => !input.files.includes(p))
  )
    throw new Problem(400, 'OUT_OF_SCOPE')
  if (input.tests.some((p) => !testRunner(p))) throw new Problem(400, 'NODE_TEST_REQUIRED')
  if (new Set(input.tests.map(testRunner)).size > 1) throw new Problem(400, 'MIXED_TEST_RUNNERS')
}
export async function inspectInput(home: string, input: Selection) {
  validate(home, input)
  const info = await preview(sources(input))
  return { ...info, send: normalized(input.files), testOnly: normalized(input.tests) }
}
export function validateRun(home: string, input: RunInput) {
  validate(home, input)
  assertProjectRequest(input)
  const policy=projectFor(input.dir)
  if (policy?.enabled&&(registeredRuntime(policy.tests)!==policy.environment ||
      (policy.runner&&policy.tests.length&&hashBody(checkCommand(policy.tests))!==hashBody(policy.command))))
    throw new Problem(409,'PROJECT_REVISION_CHANGED')
  if (input.tests.length && testRunner(input.tests[0]) !== 'node') {
    try {requireCheckBoundary(input)} catch {throw new Problem(403,'OFFLINE_CHECK_REQUIRED')}
    if (input.scope !== 'read_only') checkCommand(normalized(input.tests))
  }
  if (looksSecret(input.goal)) throw new Problem(400, 'SECRET_DETECTED')
}
function permissionPlan(run:Run, command:string[], stage:string, plan:ToolPlan={}, draft?:NonNullable<Run['tool']>['localDraft']) {
  const paid=command[0]==='paid.node'
  const transfer=stage==='review'&&!paid
  const check=!draft?.commands&&!transfer
  const recipients=(plan.targets??[]).map(({role,attemptId,scope})=>{
    const r=run.team?.roles[role]
    if(!r || r.reason==='BRANCH_NOT_SELECTED')throw new Problem(409,'STALE_DECISION')
    return {role,attemptId,scope,provider:r.provider,model:r.model,nodeRole:r.nodeRole,target:r.target}
  })
  if(transfer&&!recipients.length)throw new Problem(409,'STALE_DECISION')
  const policyVersion=hashBody(['tool-plan/1',check?registeredRuntime(normalized(run.input.tests)):stage,
    check&&run.input.graph?registeredRuntime(normalized(workspaceTests(run.input))):null,
    recipients.map(({role})=>{const r=run.team!.roles[role];return [r.attemptId,r.identity,r.resourceHash,r.signature]}),
    run.input.planHash,run.team?.instructionHash])
  const permission=paid?'유료 API 본문 1회 전송 · PC에서만 허용':transfer?'아래 역할에 검토 자료 1회 전달':
    draft?.commands?'임시 사본의 지정 도구 1회 · 원본 적용 제외':
    '표시한 사본에서 검사 · 원본 적용 제외'+(draft?' · 로컬 모델에 검사 요약 반환':'')
  return {recipients,cwd:plan.cwd??[],argsHash:hashBody(command),policyVersion,permission}
}
function fingerprint(run: Run, command: string[], binding:string|undefined, scope:ReturnType<typeof permissionPlan>) {
  return hashBody([
    binding,
    scope,
    run.attemptId,
    run.input.expectedHash,
    run.patchHash,
    run.candidateHash,
    command,
    nodeRuntime(),
    ...(m6?[executionPin()]:[]),
    process.version,
  ])
}

type Workflow = {
  canvas?: CanvasPlan
  plan?: TeamPlan
  selection?: ReturnType<typeof choice> & { full: boolean }
}
type Slot = {
  gateTail?:Promise<void>
  admission?:AbortController
  drift?:Drift
  team?: TeamExecution
  controller: AbortController
  decide?: (outcome: string) => void
  done: Promise<void>
}
export class Engine {
  store: Store
  home: string
  model?: RequestModel
  sessions: Sessions
  readonly localSlots = new Set<string>()
  private settling = new Set<Promise<void>>()
  slots = new Map<string, Slot>()
  stopped = false
  private writerInstance?: Writer
  private registryDir: string
  get writer() {
    if (!this.writerInstance)
      this.writerInstance = new Writer(this.store, new Ownership(this.store, this.registryDir))
    return this.writerInstance
  }
  constructor(store: Store, home: string, model?: RequestModel, registryDir = registryPath) {
    rememberWorkRoots(store)
    this.store = store
    this.home = home
    this.model = model
    this.sessions = new Sessions(store)
    this.registryDir = registryDir
    if (store.keys('receipt').length) void this.writer
  }
  start(run: Run, manual?: { full: boolean }, plan?: Plan, workflow?: Workflow) {
    if(quarantined())throw new Problem(409,'JOB_UNKNOWN')
    isolateProject(run.input.dir)
    if (this.stopped || this.slots.has(run.id)) throw new Problem(409, 'ENGINE_STOPPED')
    const slot: Slot = { controller: new AbortController(), done: Promise.resolve() }
    if (run.team)
      slot.team = new (run.input.recipe === 'canvas' ? FlowExecution : TeamExecution)(
        run,
        {
          store: this.store,
          canvas: workflow?.canvas,
          approveHooks: async (fingerprint) => {
            const pin=teamGrant(this.store,run)
            if(pin.trusted) return permitTeamHooks(this.store,run,pin,'trust')
            const timeout = 10 * 60000
            slot.controller.signal.throwIfAborted()
            const hookRequest = {
              id: randomUUID(),
              fingerprint,
              expiresAt: new Date(Date.now() + timeout).toISOString(),
            }
            this.store.advance(run.id, {
              state: 'waiting_hook_approval',
              phase: 'canvas_hook_permission',
              hookRequest,
            })
            const choice = await this.wait(slot, timeout)
            slot.controller.signal.throwIfAborted()
            permitTeamHooks(this.store,run,pin,choice)
          },
          model: this.model,
          locks: this.localSlots,
          signal: slot.controller.signal,
          authorize: (stage, binding, patch, sensitive, localDraft, decisionSignal,plan) =>
            this.exclusiveDecision(slot,()=>this.authorize(slot, run.id, stage, binding, patch, sensitive, localDraft,decisionSignal,plan)),
          registry: () => this.writer.registry.check(run.input.dir),
        },
        workflow?.plan,
      )
    this.slots.set(run.id, slot)
    const predecessor = plan?.context.revisionOf && run.parentId ? this.slots.get(run.parentId) : undefined
    if (predecessor) predecessor.controller.abort()
    slot.done = Promise.resolve()
      .then(async () => {
        if (plan?.context.revisionOf) {
          if (!predecessor || !run.parentId) throw new Problem(409, 'REWORK_BLOCKED')
          await predecessor.done
          slot.controller.signal.throwIfAborted()
          const old = this.store.get(run.parentId)
          if (this.stopped || old.state !== 'superseded' || old.supersededBy !== run.id ||
              old.patchHash !== plan.context.revisionOf.patchHash)
            throw new Problem(409, old.state === 'unknown' ? 'JOB_UNKNOWN' : 'REWORK_BLOCKED')
          await guardOrigin(this.store, old)
          this.sessions.validateDispatch(run)
          slot.controller.signal.throwIfAborted()
        }
        await beginOrigin(this.store,run)
      })
      .then(() => inEngine(run.id,slot.controller,()=>withHookReview(this.store,run,[
        ...(plan?.resources.hooks??[]),
        ...Object.values(workflow?.canvas?.choices??workflow?.plan?.choices??{}).flatMap(b=>b.resources.hooks)
      ],change=>this.exclusiveDecision(slot,async()=>{
        const current=this.store.get(run.id)
        if(current.state!=='running'||slot.decide)throw new Problem(409,'HOOK_REPLAN_REQUIRED')
        const timeout=600000
        slot.drift=change
        try{
          this.store.advance(run.id,{state:'waiting_hook_approval',phase:'hook_changed',
            hookRequest:{id:randomUUID(),fingerprint:change.fingerprint,expiresAt:new Date(Date.now()+timeout).toISOString()}})
          const action=await this.wait(slot,timeout)
          if(action!=='allow_once'&&!(action==='disable'&&change.canDisable))throw new Problem(409,'HOOK_DECISION_EXPIRED')
          slot.controller.signal.throwIfAborted()
          const scan=await scanResources(run.input.dir,change.after.target,this.store)
          if(!scan.hooks.some(h=>h.executable&&h.id===change.after.id&&h.fingerprint===change.after.fingerprint))
            throw new Problem(409,'HOOK_CHANGED')
          setHookUse(change,action==='disable')
          this.store.save('hook-review',run.id+'/'+change.fingerprint,
            {at:new Date().toISOString(),id:change.before.id,old:change.before.fingerprint,
              observed:change.after.fingerprint,choice:action==='disable'?'skip':'pinned'})
        }finally{slot.drift=undefined}
      }),() => {
        if (slot.team) {
          const s = workflow?.selection
          return s ? slot.team.prepare(s.candidate, s.groupIds, s.full) : slot.team.start()
        }
        return manual ? this.prepare(run, slot, manual.full) : this.execute(run, slot, plan)
      })))
      .then(async result=>{
        if(!this.store.get(run.id).receiptId)await guardOrigin(this.store,run)
        return result
      })
      .catch((err) => {
        const code = codeOf(err)
        const cancelled = slot.controller.signal.aborted
        const current = this.store.get(run.id)
        if (
          current.delivery &&
          current.delivery !== 'completed' &&
          current.state !== 'cancelling' &&
          active.includes(current.state)
        )
          this.store.advance(run.id, {
            delivery: current.delivery === 'queued' ? 'blocked' : 'unknown',
            phase: 'delivery_stopped',
            failurePhase: current.phase,
          })
        if (code === 'JOB_UNKNOWN')
          this.store.advance(run.id, { state: 'unknown', phase: 'quarantined', reason: code })
        else if ((code==='REPO_TAMPERED'||code==='ORIGIN_REVIEW_REQUIRED')&&!current.receiptId)
          this.store.holdOrigin(run.id, code)
        else if (cancelled && current.supersededBy && current.state === 'cancelling')
          this.store.advance(run.id, {
            state: 'superseded', phase: 'superseded', reason: 'INSTRUCTION_REPLACED',
            paused: false, tool: undefined, review: undefined, decisionHash: undefined,
          })
        else if (cancelled)
          this.store.advance(run.id, {
            state: 'cancelled',
            phase: 'cancelled',
            reason: 'CANCELLED',
            delivery:
              current.delivery === 'completed'
                ? 'completed'
                : current.delivery === 'queued'
                  ? 'cancelled'
                  : 'unknown',
            paused: false,
          })
        else if (current.patchHash && current.input.scope === 'applicable')
          this.store.advance(run.id, {
            state: 'review_blocked',
            phase: 'review_blocked',
            reason: code,
            failurePhase: current.phase,
            review: undefined,
          })
        else if (current.patchHash)
          this.store.advance(run.id, {
            state: 'proposal_ready',
            phase: 'complete',
            check: { status: 'unverified', reason: code },
            failurePhase: current.phase,
          })
        else
          this.store.advance(run.id, {
            state: 'failed',
            phase: 'failed',
            reason: code,
            failurePhase: current.phase,
          })
      })
      .finally(() => slot.team?.live.close())
      .catch(() => {
        // No new model requests after losing durable storage.
        this.stopped = true
        for (const s of this.slots.values()) s.controller.abort()
        console.error('STORAGE_UNAVAILABLE')
      })
      .finally(async () => {
        this.slots.delete(run.id)
        if (this.onSettled && !run.team && !manual && !this.stopped) {
          const work = this.onSettled(this.store.get(run.id)).catch(() => {
            this.stopped = true
          })
          this.settling.add(work)
          await work
          this.settling.delete(work)
        }
      })
  }
  onSettled?: (run: Run) => Promise<void>
  async stop() {
    this.stopped = true
    for (const slot of this.slots.values()) slot.controller.abort()
    await Promise.all(Array.from(this.slots.values(), (slot) => slot.done))
    await Promise.all(this.settling)
    while (this.writerInstance?.busy.size) await new Promise((resolve) => setTimeout(resolve, 50))
    this.writerInstance?.stopMonitoring()
  }
  close() {
    this.writerInstance?.stopMonitoring()
    this.writerInstance?.registry.close()
  }
  signalCancel(id: string) {
    this.slots.get(id)?.controller.abort()
  }
  signalDecision(id: string, outcome: string) {
    this.slots.get(id)?.decide?.(outcome)
  }

  // Both of these transitions are invoked inside the request-key transaction.
  cancel(id: string, version: number) {
    const r = this.store.get(id)
    if (!this.slots.has(id) || r.stateVersion !== version || r.state === 'cancelling')
      throw new Problem(409, 'STALE_RUN')
    return this.store.step(id, { state: 'cancelling', phase: 'cancelling' })
  }
  decide(toolId: string, version: number, hash: string, outcome: 'allow_once' | 'deny') {
    const run = this.store.list().find((r) => r.tool?.id === toolId)
    const tool = run?.tool
    if (
      !run ||
      !tool ||
      run.state !== 'waiting_tool_approval' ||
      run.paused ||
      run.stateVersion !== version ||
      !this.slots.get(run.id)?.decide ||
      tool.fingerprint !== hash ||
      (outcome==='allow_once' && fingerprint(run,tool.command,tool.binding,
        permissionPlan(run,tool.command,tool.stage??'',{cwd:tool.cwd,targets:tool.recipients},tool.localDraft)) !== hash) ||
      !(Date.parse(tool.expiresAt) > Date.now())
    )
      throw new Problem(409, 'STALE_DECISION')
    return this.store.step(run.id, {
      state: 'running',
      tool: { ...tool, outcome },
      phase: 'decision_' + outcome,
    })
  }
  private async exclusiveDecision(slot:Slot,work:()=>Promise<void>){
    const before=slot.gateTail
    const gate=Promise.withResolvers<void>()
    slot.gateTail=gate.promise
    try{
      await before
      slot.controller.signal.throwIfAborted()
      if(slot.decide)throw new Problem(409,'STALE_DECISION')
      await work()
    }finally{gate.resolve()}
  }
  private wait(slot: Slot, ms: number, signal=slot.controller.signal) {
    return new Promise<string>((resolve) => {
      const timer = setTimeout(() => finish('expired'), ms)
      const abort = () => finish('cancelled')
      function finish(value: string) {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        delete slot.decide
        resolve(value)
      }
      slot.decide = finish
      if(signal.aborted)abort()
      else signal.addEventListener('abort', abort, { once: true })
    })
  }
  private async gate(slot: Slot, run: Run) {
    slot.controller.signal.throwIfAborted()
    if (!this.store.get(run.id).paused) return
    this.store.advance(run.id, { state: 'paused', phase: 'paused' })
    const result = await this.wait(slot, 24 * 3600000)
    slot.controller.signal.throwIfAborted()
    if (result !== 'resume') throw new Problem(409, 'PAUSE_EXPIRED')
    if ((await preview(sources(run.input))).baseHash !== run.input.expectedHash)
      throw new Problem(409, 'BASE_CHANGED')
    if (run.hostSessionId) this.sessions.validateDispatch(run, await resourceSelection(run.input, this.store))
  }
  // A pause during a pressure wait must wake the gate immediately. A paused
  // single run owns neither a global agent slot nor a local provider lock.
  private async admitSingle(slot:Slot,run:Run,provider:string,lock?:string){
    const {signal}=slot.controller, policy=resourcePolicy(this.store)
    for(;;){
      await this.gate(slot,run)
      signal.throwIfAborted()
      if(this.store.get(run.id).paused)continue
      const admission=slot.admission=new AbortController()
      const waiting=AbortSignal.any([signal,admission.signal])
      let release:(()=>void)|undefined
      try {
        // Preserve the resumed marker for the dispatch-time route recheck.
        if(lock&&this.localSlots.has(lock)&&this.store.get(run.id).phase!=='resumed')
          this.store.advance(run.id,{phase:'waiting_local_model'})
        const task={kind:'agent' as const,run:run.id,role:'single',provider,model:run.input.model,local:!!lock}
        if(lock&&this.localSlots.has(lock))await policy.observeLock(task,async()=>{
          while(this.localSlots.has(lock)){
            waiting.throwIfAborted()
            await new Promise(resolve=>setTimeout(resolve,100))
          }
        })
        release=await policy.acquire(task,waiting)
        waiting.throwIfAborted()
        if(this.store.get(run.id).paused||(lock&&this.localSlots.has(lock))){
          release()
          continue
        }
        if(lock)this.localSlots.add(lock)
        return release
      }catch(error){
        release?.()
        signal.throwIfAborted()
        if(!admission.signal.aborted)throw error
      }finally{delete slot.admission}
    }
  }
  control(id: string, version: number, action: 'pause' | 'resume' | 'handoff') {
    const r = this.store.get(id)
    const slot = this.slots.get(id)
    if (!slot || version !== r.stateVersion) throw new Problem(409, 'STALE_RUN')
    if (r.team) throw new Problem(409, 'TEAM_CONTROL_UNAVAILABLE')
    if (action === 'pause') {
      if (r.state !== 'running' || r.paused || r.editLease?.status === 'requested')
        throw new Problem(409, 'CANNOT_PAUSE')
      const paused=this.store.step(id, { paused: true, phase: 'pausing' })
      slot.admission?.abort()
      return paused
    }
    if (action === 'handoff') this.sessions.validateDispatch(r)
    const expected = action === 'resume' ? 'paused' : 'waiting_handoff'
    if (r.state !== expected || !slot.decide) throw new Problem(409, 'STALE_DECISION')
    return this.store.step(id, {
      state: 'running',
      phase: action === 'resume' ? 'resumed' : 'handoff_collecting',
      paused: false,
    })
  }
  async hookInfo(r: Run) {
    const original=previousHooks(this.store,r.id)
    const drift=this.slots.get(r.id)?.drift
    const proofs = r.team ? roleProof(this.store, r.id) : {}
    const c = r.team ? undefined : this.sessions.context(r)
    const latest = await scanResources(r.input.dir, r.route?.provider, this.store)
    const selected = (c?.hooks ?? []).map((h) => {
      const definition = latest.hooks.find((x) => x.id === h.id)
      return { ...h, definition,original:original.find(x=>x.id===h.id),changed: definition?.fingerprint !== h.fingerprint }
    })
    const byProvider=new Map<string,typeof latest.hooks>()
    for(const role of Object.values(r.team?.roles??{})){
      if(role.hooks?.length&&!byProvider.has(role.provider))
        byProvider.set(role.provider,(await scanResources(r.input.dir,role.provider,this.store)).hooks)
    }
    return {
      drift,
      canDisable:drift?drift.canDisable:canDisableHooks(r),
      canTrust:!drift&&!r.input.automation,
      runId: r.id,
      stateVersion: r.stateVersion,
      request: r.hookRequest,
      selected: r.team
        ? Object.values(r.team!.roles).flatMap(
            (role) =>
              role.hooks?.map((token) => {
                const frozen = Object.hasOwn(proofs, role.id)
                  ? proofs[role.id].hooks.find((h) => h.id === token || h.name === token)
                  : undefined
                const definition = (byProvider.get(role.provider)??latest.hooks).find((h) =>
                  frozen ? h.id === frozen.id : h.id === token || h.name === token,
                )
                return {
                  nodeId: role.id,
                  provider: role.provider,
                  id: token,
                  name: token,
                  ...frozen,
                  original:original.find(x=>x.id===(frozen?.id??token)&&x.target===role.provider),
                  definition,
                  changed: frozen ? definition?.fingerprint !== frozen.fingerprint : undefined,
                }
              }) ?? [],
          )
        : selected,
      graphRoles: r.team
        ? Object.values(r.team!.roles).map(({ id, provider, hooks }) => ({ id, provider, hooks }))
        : undefined,
      trust: c ? this.sessions.grant(c) : r.team ? teamGrant(this.store,r) : undefined,
      events: r.hookEvents ?? [],
      configured: latest.hooks
        .filter((h) => !h.executable)
        .map(({ id, source, name, status, issues, policy, event, order }) => ({
          id,
          source,
          name,
          status,
          issues,
          policy,
          event,
          order,
        })),
      warnings: latest.warnings,
    }
  }
  hookDecision(id: string, body: ReturnType<typeof hookDecision.parse>) {
    const run = this.store.get(id),
      req = run.hookRequest
    if (
      !req ||
      run.stateVersion !== body.stateVersion ||
      run.state !== 'waiting_hook_approval' ||
      req.fingerprint !== body.fingerprint ||
      Date.parse(req.expiresAt) <= Date.now() ||
      !this.slots.get(id)?.decide
    )
      throw new Problem(409, 'STALE_DECISION')
    if (body.decision === 'cancel') return this.cancel(id, body.stateVersion)
    const drift=this.slots.get(id)?.drift
    if(body.decision==='disable'&&!(drift?drift.canDisable:canDisableHooks(run)))
      throw new Problem(409,'HOOK_REQUIRED')
    if ((drift||run.input.automation) && body.decision==='trust') throw new Problem(409, 'ALLOW_ONCE_REQUIRED')
    return this.store.step(id, {
      state: 'running',
      phase: 'hook_' + body.decision,
      hookRequest: { ...req, outcome: body.decision },
    })
  }
  private async runHooks(slot: Slot, run: Run, plan: Plan,phase='sessionOpen',granted?:string) {
    if (!plan.resources.hooks.length) return
    const { id, input } = run
    const signal = slot.controller.signal
    const c = this.sessions.validateDispatch(run, await resourceSelection(input, this.store))
    let choice = granted ?? 'trusted'
    if (!granted && !this.sessions.grant(c).trusted) {
      const timeout = 10 * 60000
      signal.throwIfAborted()
      const hookRequest = {
        id: randomUUID(),
        fingerprint: c.grantKey,
        expiresAt: new Date(Date.now() + timeout).toISOString(),
      }
      this.store.advance(id, { state: 'waiting_hook_approval', phase: 'hook_permission', hookRequest })
      choice = await this.wait(slot, timeout)
      signal.throwIfAborted()
      if (!['trust', 'allow_once', 'disable'].includes(choice))
        throw new Problem(409, 'HOOK_DECISION_EXPIRED')
    }
    const hooks = plan.resources.hooks.filter(h=>h.event===phase).sort((a, b) => a.order - b.order)
    const events: NonNullable<Run['hookEvents']> = [...(this.store.get(id).hookEvents??[])]
    for (const hook of hooks) {
      await this.gate(slot, run)
      const current = await resourceSelection(input, this.store)
      signal.throwIfAborted()
      this.sessions.validateDispatch(run, current)
      if (choice === 'trust') this.sessions.trust(c, true)
      const at = new Date().toISOString()
      const result =
        choice === 'disable'
          ? { status: 'disabled', durationMs: 0 }
          : await invokeHook(input.dir, hook, signal, () => {
              signal.throwIfAborted()
              this.sessions.validateDispatch(run, current)
            })
      events.push({ id: hook.id, at, ...result })
      signal.throwIfAborted()
      this.store.advance(id, { phase: 'hook_' + result.status, hookEvents: events })
      if (result.status === 'failed' || result.status === 'blocked')
        throw new Problem(409, 'HOOK_' + result.status.toUpperCase())
    }
    return choice
  }
  private async authorize(
    slot: Slot,
    id: string,
    stage: 'candidate' | 'final' | 'review',
    binding: string,
    reviewPatch: string,
    sensitive: boolean,
    localDraft?: {role:string;detail:boolean;commands?:string[]},
    decisionSignal?:AbortSignal,
    plan?:ToolPlan,
  ) {
    const run = this.store.get(id)
    const targets=plan?.targets??[]
    const command = localDraft?.commands ??
      (stage === 'review'
        ? ['Send final files for review',...targets.map(t=>run.team!.roles[t.role].provider)]
        : checkCommand(normalized(run.input.tests)))
    if(!localDraft?.commands && stage!=='review' && run.input.graph &&
      workspaceTests(run.input).length!==run.input.tests.length){
      command.push('→ 신규 테스트 포함',...checkCommand(normalized(workspaceTests(run.input))))
      sensitive=true
    }
    if(!localDraft?.commands)requireCheckBoundary(run.input)
    if (stage !== 'review' && run.input.tests.length && testRunner(run.input.tests[0]) !== 'node')
      sensitive = true
    if (!localDraft?.commands&&stage !== 'review' && pathsFor(run.input).some(lockSelected)) {
      command.unshift(
        'package-lock.json 오프라인 준비 · 선택한 로컬 의존성 또는 PC에서 승인한 격리 이미지 캐시 사용 · 설치 스크립트와 네트워크 차단 →',
      )
      sensitive = true
    }
    const timeout = 10 * 60 * 1000
    const scope=permissionPlan(run,command,stage,plan,localDraft)
    const tool = {
      id: randomUUID(),
      ...scope,
      fingerprint: fingerprint(run, command, binding, scope),
      command,
      binding,
      stage,
      reviewPatch,
      localDraft,
      sensitive,
      expiresAt: new Date(Date.now() + timeout).toISOString(),
    }
    slot.controller.signal.throwIfAborted()
    this.store.advance(id, {
      state: 'waiting_tool_approval',
      phase: command[0]==='paid.node'?'paid_permission':stage === 'review' ? 'review_permission' : 'check_permission',
      tool,
    })
    const waiting=decisionSignal?AbortSignal.any([slot.controller.signal,decisionSignal]):slot.controller.signal
    const outcome = await this.wait(slot, timeout,waiting)
    slot.controller.signal.throwIfAborted()
    if(localDraft&&(outcome==='cancelled'||outcome==='expired')){
      const current=this.store.get(id)
      if(current.state==='waiting_tool_approval'&&current.tool?.id===tool.id)
        this.store.advance(id,{state:'running',phase:'local_check_closed',tool:undefined})
    }
    waiting.throwIfAborted()
    if (outcome !== 'allow_once')
      throw new Problem(409, outcome === 'expired' ? 'CHECK_EXPIRED' : 'CHECK_DENIED')
  }
  private async prepare(run: Run, slot: Slot, force: boolean) {
    this.writer.registry.check(run.input.dir)
    return prepareReview(this.store, run, force, slot.controller.signal, (binding, patch, sensitive,cwd) =>
      this.authorize(slot, run.id, 'final', binding, patch, sensitive,undefined,undefined,{cwd}),
    )
  }
  private async execute(run: Run, slot: Slot, plan?: Plan) {
    const { signal } = slot.controller
    const { id, input, attemptId } = run
    const files = normalized(input.files)
    const tests = normalized(input.tests)
    const attemptDir = await chooseAttempt(this.store,run)
    const step = (update: Partial<Run>, patch?: string) => {
      signal.throwIfAborted()
      return this.store.advance(id, update, patch)
    }
    const host = plan?.host ?? hostPlan(input,[{id:'single',files}],this.store)
    step({
      state: 'running',
      phase: 'snapshot',
      hostPlans:host ? [host] : undefined,
      plan: [
        input.goal,
        '기준 ' + input.base + ' ' + input.expectedHash,
        '전송 및 제안 범위 ' + files.join(', '),
        tests.length
          ? '승인 후 ' +
            (testRunner(tests[0]) === 'node' ? 'node:test' : testRunner(tests[0])) +
            ' ' +
            tests.join(', ')
          : '검사 미지정',
      ],
    })
    await mkdir(attemptDir)
    await writeFile(join(attemptDir, '.ac-attempt'), attemptId, { flag: 'wx' })
    const repository = await repositoryIdentity(input.dir, pathsFor(input))
    const setup = {
      ...sources(input),
      attemptDir,
      expectedHash: input.expectedHash,
      cacheRoot: join(this.home, 'cache'),
    }
    const snap = await snapshot({...setup,worktreeOwner:{store:this.store,runId:run.id}})
    step({
      workspace: {
        head: plan?.preview.head ?? null,
        branch: plan?.preview.branch ?? null,
        bytes: snap.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0),
        prepareMs: snap.preparationMs,
        cache: snap.cache,
        cacheBytes: snap.cacheBytes,
        privateWorktree: snap.privateWorktree,
      },
    })
    registerAttemptGit(this.store, run)
    const cwd = join(attemptDir, 'provider')
    await mkdir(cwd)
    if (!plan && !this.model) throw new Problem(409, 'PLAN_REQUIRED')
    const sent = plan?.sent ?? snap.files.filter((f) => files.includes(f.path))
    // A continuation edits the resulting paths of the prior candidate. Only
    // the host still applies the original file operations to a clean snapshot.
    const carriedOps=!!plan?.carriedOperations
    const expected=carriedOps?handoffPaths(input):files
    if (sent.length !== expected.length || new Set(sent.map(f=>f.path)).size!==sent.length ||
        sent.some((f) => !expected.includes(f.path)||looksSecret(f.content)))
      throw new Error('UNSAFE_INPUT')
    let singleGrant:string|undefined
    let answer: Proposal,
      watchedChanges = false
    const watched = monitor(input.dir, pathsFor(input))
    try {
      await this.gate(slot, run)
      if (plan?.provider === 'manual') {
        const folder = join(attemptDir, 'handoff')
        const draft = carriedOps?sent:[...sent, ...(snap.create ?? []).map((path) => ({ path, content: '' }))]
        this.sessions.validateDispatch(run, await resourceSelection(input, this.store))
        await writeCopy(folder, draft)
        this.sessions.validateDispatch(run)
        step({ state: 'waiting_handoff', phase: 'waiting_handoff', repository })
        if ((await this.wait(slot, 24 * 3600000)) !== 'handoff') throw new Problem(409, 'HANDOFF_EXPIRED')
        signal.throwIfAborted()
        const copy: TextFile[] = []
        for (const { path } of draft) {
          const f = await readDisk(folder, path)
          if (f.content === null) throw new Problem(409, 'HANDOFF_MISSING_FILE')
          copy.push(textFile(path, f.content))
        }
        await verifyCopy(folder, copy)
        rememberEdit(this.store,run,'manual',folder,copy)
        this.sessions.validateDispatch(run)
        const edits = copy
          .filter((f) => !snap.remove?.includes(f.path))
          .map((f) => ({ ...f, path: snap.moves?.find((m) => m.from === f.path)?.to ?? f.path }))
        answer = { edits, summary: '수동 인계 사본을 수집했습니다.' }
      } else {
        const grant=plan?await this.runHooks(slot,run,plan):undefined
        if(plan && grant) {
          singleGrant=grant
          await this.runHooks(slot,run,plan,'beforeModel',grant)
        }
        await this.gate(slot, run)
        const project=projectFor(input.dir)
        const trace=localTrace(this.store,id,attemptId)
        let initial=true
        const request: ProviderRequest = {
          cwd,
          files: sent,
          readOnly: project?.enabled && project.writePaths
            ? sent.filter(f=>!project.writePaths!.includes(f.path)).map(f=>f.path) : undefined,
          model: input.model,
          localOnly: requiresLocalInference(input) || input.localOnly,
          instruction: plan?.instruction ?? input.goal,
          onLocalMemory:phase=>{if(!signal.aborted)step({phase})},
          onLocalTurn:event=>{
            if(initial&&event.kind==='sending'){
              if(plan?.context.localView&&hashBody(event.view)!==hashBody(plan.context.localView))
                throw new Problem(409,'PLAN_CHANGED')
              initial=false
            }
            trace(event)
          },
          signal,
          create: carriedOps?undefined:snap.create,
          remove: carriedOps?undefined:snap.remove,
          moves: carriedOps?undefined:snap.moves,
          beforeSend: async () => {
            if (plan) {
              if ((await preview(sources(input))).baseHash !== input.expectedHash)
                throw new Problem(409, 'BASE_CHANGED')
              const latest = await resourceSelection(input, this.store)
              if (this.store.get(id).paused) await this.gate(slot, run)
              if(input.localSteps){
                assertProjectRequest(input,this.store)
                if(this.store.get(id).editLease?.status==='requested')throw new Problem(409,'HANDOFF_RESULT_UNAVAILABLE')
              }
              this.sessions.validateDispatch(run, latest)
            }
            await guardOrigin(this.store,run)
            slot.controller.signal.throwIfAborted()
            step({ phase: 'submission_pending', delivery: 'dispatching', repository })
          },
          onReply: (usage, actualModel) => {
            step({ usage, actualModel, phase: 'reply_received', delivery: 'completed' })
          },
          onSession: (sessionId) => {
            step({ sessionId, phase: 'session_observed', delivery: 'accepted' })
          },
        }
        const lock = plan?.profile.local ? plan.provider : undefined
        const release=await this.admitSingle(slot,run,plan?.provider??run.route?.provider??'single',lock)
        try {
          signal.throwIfAborted()
          if (plan) {
            if (plan.resources.hooks.length || this.store.get(run.id).phase === 'resumed') {
              const latest = await resolveRoute(input, !!this.model)
              if (latest.route.identity !== plan.context.route.identity)
                throw new Problem(409, 'PROFILE_CHANGED')
            }
            this.sessions.validateDispatch(run)
          }
          if (requiresLocalInference(input)) {
            if (!plan) throw new Problem(403, 'LOCAL_INFERENCE_REQUIRED')
            requireVerifiedLocal(plan.profile, request.model)
          }
          if (input.nativeCodex)
            request.native = nativeSession(this.store, run, signal, () => this.sessions.validateDispatch(run))
          const account={planHash:input.planHash??run.contextHash??run.id,calls:0,costLedger:run.costLedger}
          const totals={input_tokens:0,output_tokens:0}
          const guard=async()=>{
            await this.gate(slot,run)
            if(!plan||this.model||this.store.get(id).editLease?.status==='requested')
              throw new Problem(409,'LOCAL_TOOLS_PC_REQUIRED')
            requireVerifiedLocal(plan.profile,input.model)
            assertProjectRequest(input,this.store)
            if((await preview(sources(input))).baseHash!==input.expectedHash)
              throw new Problem(409,'BASE_CHANGED')
            this.sessions.validateDispatch(run,await resourceSelection(input,this.store))
            await this.gate(slot,run)
          }
          const invoke=async(req:ProviderRequest)=>{
            if(account.calls&&plan&&grant)await this.runHooks(slot,run,plan,'beforeModel',grant)
            if(input.localSteps)await guard()
            if(m6){
              await execution('reserve',{turn:run.attemptId+'/'+account.calls,
                spent:account.calls,limit:input.localSteps??1,held:0})
              req.signal.throwIfAborted()
            }
            let settle:ReturnType<typeof reserveEstimate>
            if(input.costPlan) {
              if(input.costPlan.rates.length!==1) throw new Problem(409,'COST_PLAN_CHANGED')
              settle=reserveEstimate(run,account,{
                id:'single',attemptId:run.attemptId,provider:plan?.provider??input.provider??'',model:input.model,
              },'role')
              step({costLedger:account.costLedger,phase:'cost_reserved'})
            }
            account.calls++
            const meter=openUsage(this.store,run,account.calls,{
              id:'single',attemptId:run.attemptId,provider:plan?.provider??input.provider??'unknown',model:req.model,
            },'role',true)
            const before=req.beforeSend
            req={...req,beforeSend:async phase=>{
              await before?.(phase)
              if(phase!=='stage')meter.sent()
            }}
            req.onMeter=meter.sample
            let usageFailure:string|undefined
            let delivered:Proposal|undefined,reported:unknown,reportedModel:string|undefined
            if(input.localSteps)req.onReply=(usage,model)=>{
              reported=usage
              reportedModel=model
              const u=usage as typeof totals
              totals.input_tokens+=u.input_tokens
              totals.output_tokens+=u.output_tokens
              request.onReply?.({...totals},model)
            }
            let alarm:Awaited<ReturnType<typeof deadline>>|undefined
            try{
              if(m6){
                alarm=await deadline(15*60_000)
                req={...req,signal:AbortSignal.any([req.signal,alarm.signal])}
                req.signal.throwIfAborted()
              }
              if(this.model)await req.beforeSend!()
              delivered=await (this.model ? this.model(req) : dispatch(plan!.profile,req))
            }catch(error){
              usageFailure=codeOf(error)
              throw error
            }finally{
              alarm?.release()
              const actual=this.store.get(id)
              const observed=delivered?.usage??(input.localSteps?reported:actual.usage)
              const billedModel=delivered?.actualModel??(input.localSteps?reportedModel:actual.actualModel)
              const unsent=meter.awaitingSend&&!delivered&&observed==null
              meter.finish(observed,billedModel,usageFailure,unsent)
              if(settle){
                settle(observed,billedModel,unsent)
                if(!signal.aborted)step({costLedger:account.costLedger,phase:'cost_settled'})
              }
            }
            if(plan&&grant)await this.runHooks(slot,run,plan,'afterModel',grant)
            return delivered!
          }
          if(input.localSteps){
            const result=await localLoop(this.store,run,attemptDir,snap,request,tests,carriedOps,{
              guard,invoke,
              approve:(binding,patch,commands,cwd)=>this.authorize(slot,id,'candidate',binding,patch,true,{role:'single',detail:!!input.localDetail,commands},undefined,{cwd:[cwd]}),
              checkHook:async phase=>{
                if(plan&&grant)await this.runHooks(slot,run,plan,phase,grant)
              },
              phase:phase=>step({phase}),
            })
            answer={...result,usage:{...totals}}
          }else answer=await invoke(request)
        } finally {
          if (lock) this.localSlots.delete(lock)
          release()
          request.native?.close()
        }
      }
    } finally {
      watchedChanges = watched.stop()
    }
    if (plan && !this.model)
      recordReply(this.store, plan.profile, answer.actualModel ?? input.model, 'single', !!input.localOnly)
    // An active provider must have fully returned before the PC can acquire a
    // lease. Never start a second writer, even if an earlier reply was lost.
    const lease = this.store.get(id).editLease
    if (lease?.status === 'requested') {
      signal.throwIfAborted()
      const edits = new Map(answer.edits.map((f) => [f.path, f]))
      // Mirror the already reviewed manifest. The lease may edit destination
      // bytes only. Deletes and the old side of a move remain the host's job.
      const initial = new Map<string,string>()
      for(const f of sent) {
        if(snap.remove?.includes(f.path))continue
        const path=snap.moves?.find(m=>m.from===f.path)?.to??f.path
        initial.set(path,f.content)
      }
      for(const path of snap.create??[]) {
        if(carriedOps&&initial.has(path))continue
        if(!edits.has(path)) throw new Problem(409,'HANDOFF_RESULT_UNAVAILABLE')
        initial.set(path,'')
      }
      if (
        answer.question ||
        !initial.size ||
        edits.size !== answer.edits.length ||
        answer.edits.some((f) => !initial.has(f.path) || looksSecret(f.content))
      )
        throw new Problem(409, 'HANDOFF_RESULT_UNAVAILABLE')
      const folder = join(attemptDir, 'handoff')
      const draft = Array.from(initial, ([path,content])=>textFile(path,edits.get(path)?.content??content))
      this.sessions.validateDispatch(run, await resourceSelection(input, this.store))
      await writeCopy(folder, draft)
      await verifyCopy(folder, draft)
      this.sessions.validateDispatch(run)
      const editing = { ...lease, status: 'editing' as const, initialHash: hashBody(draft) }
      step({
        state: 'waiting_handoff',
        phase: 'waiting_handoff',
        repository,
        editLease: editing,
        delivery: 'completed',
        actualModel: answer.actualModel,
        usage: answer.usage,
      })
      if ((await this.wait(slot, 24 * 3600000)) !== 'handoff') throw new Problem(409, 'HANDOFF_EXPIRED')
      signal.throwIfAborted()
      const copy: TextFile[] = []
      for (const { path } of draft) {
        const file = await readDisk(folder, path)
        if (file.content === null) throw new Problem(409, 'HANDOFF_MISSING_FILE')
        copy.push(textFile(path, file.content))
      }
      await verifyCopy(folder, copy)
      rememberEdit(this.store,run,'single',folder,copy)
      this.sessions.validateDispatch(run, await resourceSelection(input, this.store))
      step({
        phase: 'handoff_collected',
        editLease: { ...editing, status: 'collected', collectedHash: hashBody(copy) },
      })
      answer = {
        ...answer,
        edits: copy,
        summary: '모델 제안을 바탕으로 PC에서 직접 편집한 사본을 수집했습니다.',
      }
    }
    const summary = safeText(answer.summary)
    const question = answer.question ? safeText(answer.question) : undefined
    step({
      phase: 'response_received',
      delivery: 'completed',
      summary,
      question,
      usage: answer.usage,
      actualModel: answer.actualModel,
      questionId: question ? randomUUID() : undefined,
      questionExpiresAt: question ? new Date(Date.now() + 24 * 3600000).toISOString() : undefined,
      checkpointId: id,
    })
    await this.gate(slot, run)
    if (question && !answer.edits.length) {
      step({ state: 'stopped', phase: 'needs_clarification', reason: 'needs_clarification' })
      return
    }
    const allowed = new Set(handoffPaths(input))
    if (answer.edits.some((f) => !allowed.has(f.path) || looksSecret(f.content)))
      throw new Error('UNSAFE_EDIT')
    const carried = sent.filter(
      (f) =>
        !answer.edits.some((e) => e.path === f.path) &&
        allowed.has(f.path) && (carriedOps || snap.files.some((x) => x.path === f.path && x.content !== f.content)),
    )
    const { patch, candidate, changed, patchHash, candidateHash } = await propose(snap, [
      ...carried,
      ...answer.edits,
    ])
    const trees = {
      base: snap.files,
      candidate,
      baseHash: suiteHash(snap.files, tests),
      candidateHash: suiteHash(candidate, tests),
    }
    signal.throwIfAborted()
    this.store.tx(() => {
      this.store.save('trees', id, trees)
      this.store.step(
        id,
        { phase: 'patch_collected', watchedChanges, changed, patchHash, candidateHash },
        patch,
      )
    })
    const check = async () => {
      if (question) return { status: 'unverified' as const, reason: 'needs_clarification' }
      if (!tests.length) return { status: 'unverified' as const, reason: 'NO_CHECK_SELECTED' }
      const locked = pathsFor(input).some(lockSelected)
      const sensitive =
        changed.some(sensitivePath) ||
        (locked &&
          changed.some((p) =>
            [...snap.files, ...candidate].some(
              (f) =>
                f.path.endsWith('/package.json') && p.startsWith(f.path.slice(0, -'package.json'.length)),
            ),
          ))
      if (sensitive && input.scope === 'proposal_only')
        return { status: 'unverified' as const, reason: 'CHECK_INPUT_CHANGED' }
      await this.authorize(
        slot,
        id,
        'candidate',
        hashBody([trees.baseHash, trees.candidateHash, tests]),
        patch,
        sensitive,
        undefined,undefined,{cwd:(locked?['check-candidate']:['check-base','check-candidate']).map(name=>join(attemptDir,name))},
      )
      if (
        suiteHash(snap.files, tests) !== trees.baseHash ||
        suiteHash(candidate, tests) !== trees.candidateHash
      )
        throw new Error('CHECK_INPUT_CHANGED')
      step({ phase: 'checking_base' })
      const mode = requireCheckBoundary(input)
      const caller={run:id,role:'single'}
      const pair = locked
        ? pairedSlot(this.store, attemptDir, tests, signal, [trees.baseHash, trees.candidateHash],mode,caller)
        : undefined
      const base = pair
        ? await pair(snap.files)
        : await checkSlot(
            join(attemptDir, 'check-base'),
            snap.files,
            tests,
            signal,
            undefined,
            mode,
            this.store,
            trees.baseHash,
            caller,
          )
      if (!base?.length) return compareChecks(base)
      recordToolOutput(this.store,run,'single','base',trees.baseHash,base,snap.files)
      await this.gate(slot, run)
      step({ phase: 'checking_candidate' })
      const after = pair
        ? await pair(candidate)
        : await checkSlot(
            join(attemptDir, 'check-candidate'),
            candidate,
            tests,
            signal,
            undefined,
            mode,
            this.store,
            trees.candidateHash,
            caller,
          )
      if(after?.length)recordToolOutput(this.store,run,'single','candidate',trees.candidateHash,after,candidate)
      return compareChecks(base, after)
    }
    await this.gate(slot, run)
    if(plan && singleGrant && tests.length && !question) await this.runHooks(slot,run,plan,'beforeCheck',singleGrant)
    const report = await check()
    if(plan && singleGrant && tests.length && !question) await this.runHooks(slot,run,plan,'afterCheck',singleGrant)
    await this.gate(slot, run)
    const original = await preview(sources(input)).then(
      (x) => (x.baseHash === input.expectedHash ? ('unchanged' as const) : ('changed' as const)),
      () => 'unavailable' as const,
    )
    await this.gate(slot, run)
    if (input.scope === 'applicable' && !question) {
      const outcome = assessment(report, input.targets ?? [])
      const r = step({
        state: outcome.eligible ? 'preparing' : 'review_blocked',
        phase: outcome.eligible ? 'preparing' : 'candidate_blocked',
        check: report,
        original,
        reason: outcome.reason,
      })
      if (outcome.eligible) await this.prepare(r, slot, false)
    } else
      step({
        state: 'proposal_ready',
        phase: 'complete',
        check: report,
        original,
        reason: question ? 'needs_clarification' : undefined,
      })
  }
}

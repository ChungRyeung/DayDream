import { roleProof, recordReply } from './run-evidence.ts'
import { FlowExecution } from './flow-run.ts'
import type { CanvasPlan } from './flow-plan.ts'
import { TeamExecution } from './team-run.ts'
import type { TeamPlan, choice } from './team-plan.ts'
import { requiresLocalInference, requireVerifiedLocal } from './provider-policy.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { registerAttemptGit } from './gc.ts'
import { Writer } from './journal.ts'
import { Ownership, registryPath } from './ownership.ts'
import { pathsFor, prepareReview, sensitivePath } from './review.ts'
import { suiteHash, assessment } from './verify.ts'
import { repositoryIdentity } from './merge.ts'
import { monitor } from './monitor.ts'
import { isAbsolute, join, relative, sep } from 'node:path'
import {
  active,
  clean,
  looksSecret,
  Problem,
  type Selection,
  type RunInput,
  type Run,
} from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { preview, snapshot, propose, type TextFile } from './workspace.ts'
import { checkArgs, checkSlot, compareChecks, pairedSlot } from './checks.ts'
import { lockSelected } from './dependencies.ts'
import { dispatch, resolveRoute } from './providers.ts'
import { Sessions, resourceSelection, type Plan } from './sessions.ts'
import { invokeHook, scanResources } from './resources.ts'
import { writeCopy, verifyCopy, textFile } from './workspace.ts'
import { readDisk } from './effects.ts'
import type { ProviderRequest, Proposal } from './provider-types.ts'
import { type hookDecision } from '../shared/contracts.ts'
import type { Store } from './store.ts'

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
  if (!isAbsolute(input.dir) || overlaps(home, input.dir) || overlaps(input.dir, home))
    throw new Problem(400, 'OVERLAPPING_WORKSPACE')
  if (overlaps(registryPath, input.dir) || overlaps(input.dir, registryPath))
    throw new Problem(400, 'OVERLAPPING_WORKSPACE')
  if (
    [...(input.remove ?? []), ...(input.moves ?? []).map((m) => m.from)].some((p) => !input.files.includes(p))
  )
    throw new Problem(400, 'OUT_OF_SCOPE')
  if (input.tests.some((p) => !/\.(?:test|spec)\.[cm]?[jt]s$/i.test(p)))
    throw new Problem(400, 'NODE_TEST_REQUIRED')
}
export async function inspectInput(home: string, input: Selection) {
  validate(home, input)
  const info = await preview(sources(input))
  return { ...info, send: normalized(input.files), testOnly: normalized(input.tests) }
}
export function validateRun(home: string, input: RunInput) {
  validate(home, input)
  if (looksSecret(input.goal)) throw new Problem(400, 'SECRET_DETECTED')
}
function fingerprint(run: Run, command: string[], binding?: string) {
  return hashBody([
    binding,
    run.attemptId,
    run.input.expectedHash,
    run.patchHash,
    run.candidateHash,
    command,
    process.execPath,
    process.version,
  ])
}

type Workflow = {
  canvas?: CanvasPlan
  plan?: TeamPlan
  selection?: ReturnType<typeof choice> & { full: boolean }
}
type Slot = {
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
    this.store = store
    this.home = home
    this.model = model
    this.sessions = new Sessions(store)
    this.registryDir = registryDir
    if (store.keys('receipt').length) void this.writer
  }
  start(run: Run, manual?: { full: boolean }, plan?: Plan, workflow?: Workflow) {
    if (this.stopped || this.slots.has(run.id)) throw new Problem(409, 'ENGINE_STOPPED')
    const slot: Slot = { controller: new AbortController(), done: Promise.resolve() }
    if (run.team)
      slot.team = new (run.input.recipe === 'canvas' ? FlowExecution : TeamExecution)(
        run,
        {
          store: this.store,
          canvas: workflow?.canvas,
          approveHooks: async (fingerprint) => {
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
            if (choice !== 'allow_once') throw new Problem(409, 'HOOK_DECISION_EXPIRED')
          },
          model: this.model,
          locks: this.localSlots,
          signal: slot.controller.signal,
          authorize: (stage, binding, patch, sensitive) =>
            this.authorize(slot, run.id, stage, binding, patch, sensitive),
          registry: () => this.writer.registry.check(run.input.dir),
        },
        workflow?.plan,
      )
    this.slots.set(run.id, slot)
    slot.done = Promise.resolve()
      .then(() => {
        if (slot.team) {
          const s = workflow?.selection
          return s ? slot.team.prepare(s.candidate, s.groupIds, s.full) : slot.team.start()
        }
        return manual ? this.prepare(run, slot, manual.full) : this.execute(run, slot, plan)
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
          })
        if (code === 'JOB_UNKNOWN')
          this.store.advance(run.id, { state: 'unknown', phase: 'quarantined', reason: code })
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
            review: undefined,
          })
        else if (current.patchHash)
          this.store.advance(run.id, {
            state: 'proposal_ready',
            phase: 'complete',
            check: { status: 'unverified', reason: code },
          })
        else this.store.advance(run.id, { state: 'failed', phase: 'failed', reason: code })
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
  }
  close() {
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
      fingerprint(run, tool.command, tool.binding) !== hash ||
      Date.parse(tool.expiresAt) <= Date.now()
    )
      throw new Problem(409, 'STALE_DECISION')
    return this.store.step(run.id, {
      state: 'running',
      tool: { ...tool, outcome },
      phase: 'decision_' + outcome,
    })
  }
  private wait(slot: Slot, ms: number) {
    return new Promise<string>((resolve) => {
      const timer = setTimeout(() => finish('expired'), ms)
      const abort = () => finish('cancelled')
      function finish(value: string) {
        clearTimeout(timer)
        slot.controller.signal.removeEventListener('abort', abort)
        delete slot.decide
        resolve(value)
      }
      slot.decide = finish
      slot.controller.signal.addEventListener('abort', abort, { once: true })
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
  control(id: string, version: number, action: 'pause' | 'resume' | 'handoff') {
    const r = this.store.get(id)
    const slot = this.slots.get(id)
    if (!slot || version !== r.stateVersion) throw new Problem(409, 'STALE_RUN')
    if (r.team) throw new Problem(409, 'TEAM_CONTROL_UNAVAILABLE')
    if (action === 'pause') {
      if (r.state !== 'running' || r.paused || r.editLease?.status === 'requested')
        throw new Problem(409, 'CANNOT_PAUSE')
      return this.store.step(id, { paused: true, phase: 'pausing' })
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
    const proofs = r.team ? roleProof(this.store, r.id) : {}
    const c = r.team ? undefined : this.sessions.context(r)
    const latest = await scanResources(r.input.dir, r.route?.provider, this.store)
    const selected = (c?.hooks ?? []).map((h) => {
      const definition = latest.hooks.find((x) => x.id === h.id)
      return { ...h, definition, changed: definition?.fingerprint !== h.fingerprint }
    })
    return {
      runId: r.id,
      stateVersion: r.stateVersion,
      request: r.hookRequest,
      selected: r.input.graph
        ? Object.values(r.team!.roles).flatMap(
            (role) =>
              role.hooks?.map((token) => {
                const frozen = Object.hasOwn(proofs, role.id)
                  ? proofs[role.id].hooks.find((h) => h.id === token || h.name === token)
                  : undefined
                const definition = latest.hooks.find((h) =>
                  frozen ? h.id === frozen.id : h.id === token || h.name === token,
                )
                return {
                  nodeId: role.id,
                  provider: role.provider,
                  id: token,
                  name: token,
                  ...frozen,
                  definition,
                  changed: frozen ? definition?.fingerprint !== frozen.fingerprint : undefined,
                }
              }) ?? [],
          )
        : selected,
      graphRoles: r.input.graph
        ? Object.values(r.team!.roles).map(({ id, provider, hooks }) => ({ id, provider, hooks }))
        : undefined,
      trust: c ? this.sessions.grant(c) : undefined,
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
    if (run.input.graph && body.decision !== 'allow_once') throw new Problem(409, 'ALLOW_ONCE_REQUIRED')
    return this.store.step(id, {
      state: 'running',
      phase: 'hook_' + body.decision,
      hookRequest: { ...req, outcome: body.decision },
    })
  }
  private async runHooks(slot: Slot, run: Run, plan: Plan) {
    if (!plan.resources.hooks.length) return
    const { id, input } = run
    const signal = slot.controller.signal
    const c = this.sessions.validateDispatch(run, await resourceSelection(input, this.store))
    let choice = 'trusted'
    if (!this.sessions.grant(c).trusted) {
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
    const hooks = [...plan.resources.hooks].sort((a, b) => a.order - b.order)
    const events: NonNullable<Run['hookEvents']> = []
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
  }
  private async authorize(
    slot: Slot,
    id: string,
    stage: 'candidate' | 'final' | 'review',
    binding: string,
    reviewPatch: string,
    sensitive: boolean,
  ) {
    const run = this.store.get(id)
    const command =
      stage === 'review'
        ? [
            'Send final files for review',
            ...(run.input.graph
              ? Object.values(run.team!.roles)
                  .filter(
                    (r) =>
                      r.nodeRole === 'review' &&
                      r.reason !== 'BRANCH_NOT_SELECTED' &&
                      /\.(final|finalChecks)$/.test(r.target ?? ''),
                  )
                  .map((r) => r.id)
              : ['review', 'coverage']
            ).flatMap((k) => (run.team?.roles[k] ? [run.team.roles[k].provider] : [])),
          ]
        : [process.execPath, ...checkArgs(normalized(run.input.tests))]
    if (stage !== 'review' && pathsFor(run.input).some(lockSelected)) {
      command.unshift(
        '오프라인 준비 · package-lock.json v3의 선택된 file: 패키지만 복사 · 설치 스크립트와 네트워크 사용 안 함 →',
      )
      sensitive = true
    }
    const timeout = 10 * 60 * 1000
    const tool = {
      id: randomUUID(),
      fingerprint: fingerprint(run, command, binding),
      command,
      binding,
      stage,
      reviewPatch,
      sensitive,
      expiresAt: new Date(Date.now() + timeout).toISOString(),
    }
    slot.controller.signal.throwIfAborted()
    this.store.advance(id, {
      state: 'waiting_tool_approval',
      phase: stage === 'review' ? 'review_permission' : 'check_permission',
      tool,
    })
    const outcome = await this.wait(slot, timeout)
    slot.controller.signal.throwIfAborted()
    if (outcome !== 'allow_once')
      throw new Problem(409, outcome === 'expired' ? 'CHECK_EXPIRED' : 'CHECK_DENIED')
  }
  private async prepare(run: Run, slot: Slot, force: boolean) {
    this.writer.registry.check(run.input.dir)
    return prepareReview(this.store, run, force, slot.controller.signal, (binding, patch, sensitive) =>
      this.authorize(slot, run.id, 'final', binding, patch, sensitive),
    )
  }
  private async execute(run: Run, slot: Slot, plan?: Plan) {
    const { signal } = slot.controller
    const { id, input, attemptId } = run
    const files = normalized(input.files)
    const tests = normalized(input.tests)
    const attemptDir = join(this.home, 'attempts', attemptId)
    const step = (update: Partial<Run>, patch?: string) => {
      signal.throwIfAborted()
      return this.store.advance(id, update, patch)
    }
    step({
      state: 'running',
      phase: 'snapshot',
      plan: [
        input.goal,
        '기준 ' + input.base + ' ' + input.expectedHash,
        '전송 및 제안 범위 ' + files.join(', '),
        tests.length ? '승인 후 node:test ' + tests.join(', ') : '검사 미지정',
      ],
    })
    await mkdir(join(this.home, 'attempts'), { recursive: true })
    await mkdir(attemptDir)
    await writeFile(join(attemptDir, '.ac-attempt'), attemptId, { flag: 'wx' })
    const repository = await repositoryIdentity(input.dir, pathsFor(input))
    const setup = {
      ...sources(input),
      attemptDir,
      expectedHash: input.expectedHash,
      cacheRoot: join(this.home, 'cache'),
    }
    const snap = await snapshot(setup)
    step({
      workspace: {
        head: plan?.preview.head ?? null,
        branch: plan?.preview.branch ?? null,
        bytes: snap.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0),
        prepareMs: snap.preparationMs,
        cache: snap.cache,
        cacheBytes: snap.cacheBytes,
      },
    })
    registerAttemptGit(this.store, run)
    const cwd = join(attemptDir, 'provider')
    await mkdir(cwd)
    if (!plan && !this.model) throw new Problem(409, 'PLAN_REQUIRED')
    const sent = plan?.sent ?? snap.files.filter((f) => files.includes(f.path))
    if (sent.length !== files.length || sent.some((f) => looksSecret(f.content)))
      throw new Error('UNSAFE_INPUT')
    let answer: Proposal,
      watchedChanges = false
    const watched = monitor(input.dir, pathsFor(input))
    try {
      await this.gate(slot, run)
      if (plan?.provider === 'manual') {
        const folder = join(attemptDir, 'handoff')
        const draft = [...sent, ...(snap.create ?? []).map((path) => ({ path, content: '' }))]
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
        this.sessions.validateDispatch(run)
        const edits = copy
          .filter((f) => !snap.remove?.includes(f.path))
          .map((f) => ({ ...f, path: snap.moves?.find((m) => m.from === f.path)?.to ?? f.path }))
        answer = { edits, summary: '수동 인계 사본을 수집했습니다.' }
      } else {
        if (plan) await this.runHooks(slot, run, plan)
        await this.gate(slot, run)
        const request: ProviderRequest = {
          cwd,
          files: sent,
          model: input.model,
          localOnly: requiresLocalInference(input) || input.localOnly,
          instruction: plan?.instruction ?? input.goal,
          signal,
          create: snap.create,
          remove: snap.remove,
          moves: snap.moves,
          beforeSend: async () => {
            if (plan) {
              if ((await preview(sources(input))).baseHash !== input.expectedHash)
                throw new Problem(409, 'BASE_CHANGED')
              const latest = await resourceSelection(input, this.store)
              if (this.store.get(id).paused) await this.gate(slot, run)
              this.sessions.validateDispatch(run, latest)
            }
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
        if (lock) {
          if (this.localSlots.has(lock)) step({ phase: 'waiting_local_model' })
          while (this.localSlots.has(lock)) {
            signal.throwIfAborted()
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
          this.localSlots.add(lock)
        }
        try {
          if (plan) {
            await this.gate(slot, run)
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
          if (this.model) await request.beforeSend!()
          answer = await (this.model ? this.model(request) : dispatch(plan!.profile, request))
        } finally {
          if (lock) this.localSlots.delete(lock)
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
      if (
        answer.question ||
        edits.size !== answer.edits.length ||
        answer.edits.some((f) => !files.includes(f.path) || looksSecret(f.content))
      )
        throw new Problem(409, 'HANDOFF_RESULT_UNAVAILABLE')
      const folder = join(attemptDir, 'handoff')
      const draft = sent.map((f) => textFile(f.path, edits.get(f.path)?.content ?? f.content))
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
    const allowed = new Set([...files, ...(snap.create ?? []), ...(snap.moves ?? []).map((m) => m.to)])
    if (answer.edits.some((f) => !allowed.has(f.path) || looksSecret(f.content)))
      throw new Error('UNSAFE_EDIT')
    const carried = sent.filter(
      (f) =>
        !answer.edits.some((e) => e.path === f.path) &&
        snap.files.some((x) => x.path === f.path && x.content !== f.content),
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
      )
      if (
        suiteHash(snap.files, tests) !== trees.baseHash ||
        suiteHash(candidate, tests) !== trees.candidateHash
      )
        throw new Error('CHECK_INPUT_CHANGED')
      step({ phase: 'checking_base' })
      const pair = locked ? pairedSlot(this.store, attemptDir, tests, signal) : undefined
      const base = pair
        ? await pair(snap.files)
        : await checkSlot(join(attemptDir, 'check-base'), snap.files, tests, signal)
      if (!base?.length) return compareChecks(base)
      await this.gate(slot, run)
      step({ phase: 'checking_candidate' })
      const after = pair
        ? await pair(candidate)
        : await checkSlot(join(attemptDir, 'check-candidate'), candidate, tests, signal)
      return compareChecks(base, after)
    }
    await this.gate(slot, run)
    const report = await check()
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

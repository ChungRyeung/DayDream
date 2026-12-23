import { recordReply } from './run-evidence.ts'
import { LiveControl } from './live-control.ts'
import { Reissue } from './workflow-tty.ts'
import { checkMemory } from './flow-memory.ts'
import { sealCheck, sealRole } from './team-evidence.ts'
import { requiresLocalInference, requireVerifiedLocal } from './provider-policy.ts'
import { assertAutomationActive } from './automations.ts'
import { redGreen } from './red-green.ts'
import type { CanvasPlan } from './flow-plan.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { hashBody, sha } from '../shared/local.ts'
import {
  clean,
  looksSecret,
  Problem,
  type Candidate,
  type AgentRole,
  type Check,
  type Run,
  type Team,
  type Verdict,
} from '../shared/contracts.ts'
import {
  approvedPath,
  changedPaths,
  diffTrees,
  propose,
  snapshot,
  writeCopy,
  type Operations,
  type TextFile,
} from './workspace.ts'
import { dispatch, isLocal } from './providers.ts'
import type { Proposal, ProviderRequest } from './provider-types.ts'
import { assessment, erasedAssertion, suiteHash } from './verify.ts'
import { checkSlot, compareChecks } from './checks.ts'
import { selectionFor } from './sessions.ts'
import { repositoryIdentity } from './merge.ts'
import { pathsFor, prepareReview, sensitivePath, policy, type Trees } from './review.ts'
import { registerAttemptGit } from './gc.ts'
import { monitor } from './monitor.ts'
import { binding, ensure, errorCode, reviewRoles, type TeamPlan } from './team-plan.ts'
import { resolveResources } from './resources.ts'
import type { Store } from './store.ts'

type Authorize = (
  stage: 'candidate' | 'final' | 'review',
  binding: string,
  patch: string,
  sensitive: boolean,
) => Promise<void>
export type Services = {
  canvas?: CanvasPlan
  approveHooks?: (fingerprint: string) => Promise<void>
  store: Store
  model?: (req: ProviderRequest) => Promise<Proposal>
  locks: Set<string>
  signal: AbortSignal
  authorize: Authorize
  registry: () => void
}
type Asset = { baseHash: string; edits: TextFile[]; patchHash: string }
type Saved = Trees & { source: string; patchHash: string }
const targetKey = (id: string, candidate: string) => id + '/' + candidate
const safe = (s: string) => {
  ensure(!looksSecret(s), 'SECRET_DETECTED')
  return clean(s)
}
function operationGroups(input: Run['input'], changed: string[]) {
  const done = new Set<string>(),
    groups: Candidate['groups'] = []
  for (const path of changed) {
    if (done.has(path)) continue
    const move = input.moves?.find((m) => [approvedPath(m.from), approvedPath(m.to)].includes(path))
    const paths = move ? [approvedPath(move.from), approvedPath(move.to)] : [path]
    ensure(
      paths.every((p) => changed.includes(p)),
      'MOVE_CONFLICT',
    )
    paths.forEach((p) => done.add(p))
    groups.push({
      id: randomUUID(),
      paths,
      required: paths.some((p) => sensitivePath(p) || input.tests.map(approvedPath).includes(p)),
    })
  }
  return groups
}
function countUsage(t: Team, usage: unknown) {
  const u = usage as { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number }
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  if (valid(u?.input_tokens) && valid(u?.output_tokens)) {
    t.usage.input += u.input_tokens
    t.usage.output += u.output_tokens
    if (valid(u.cached_input_tokens)) t.usage.cached += u.cached_input_tokens
    else t.usage.cacheUnknown = (t.usage.cacheUnknown ?? 0) + 1
  } else t.usage.unknown++
}
export class TeamExecution {
  readonly live: LiveControl
  run: Run
  team: Team
  svc: Services
  plan?: TeamPlan
  work: string
  tests: string[]
  ops: Operations
  children = new Map<string, AbortController>()
  private serial: Promise<void> = Promise.resolve()
  protected base: TextFile[] = []
  protected rejectedJob = false
  protected retryDeadline?: number
  private nextIndex = 0
  constructor(run: Run, svc: Services, plan?: TeamPlan) {
    this.run = run
    this.live = new LiveControl(run, svc.store, svc.canvas?.reuse)
    this.team = run.team!
    this.svc = svc
    this.plan = plan
    this.work = join(svc.store.dir, 'attempts', run.attemptId)
    this.tests = run.input.tests.map(approvedPath)
    this.ops = {
      create: run.input.create?.map(approvedPath),
      remove: run.input.remove?.map(approvedPath),
      moves: run.input.moves?.map((m) => ({ from: approvedPath(m.from), to: approvedPath(m.to) })),
    }
  }
  get signal() {
    return this.svc.signal
  }
  get store() {
    return this.svc.store
  }
  protected step(phase: string, fields: Partial<Run> = {}) {
    this.signal.throwIfAborted()
    return this.store.advance(this.run.id, { phase, team: this.team, ...fields })
  }
  protected get competitors() {
    return ['A', 'B']
  }
  protected get competition() {
    return this.run.input.recipe === 'best-of-n'
  }
  protected get testRequired() {
    return this.run.input.recipe === 'fix-and-test'
  }
  proceed() {
    this.team.proceed = true
    this.team.canProceed = false
    for (const [id, child] of this.children) if (this.competitors.includes(id)) child.abort()
  }
  private async locked<T>(
    key: string | undefined,
    id: string,
    signal: AbortSignal,
    fn: (queueMs: number) => Promise<T>,
  ) {
    // A paused run must not monopolize the provider lock. Claim the call
    // synchronously after the last wait, including retries and parallel branches.
    let queueMs = 0
    const budget = this.team.timeoutSec * 1000
    while (this.live.paused || (key && this.svc.locks.has(key))) {
      signal.throwIfAborted()
      if (this.live.paused) await this.live.wait(id, signal)
      else {
        // Provider contention still consumes the role's original timeout.
        const start = Date.now()
        await pause(Math.min(75, budget - queueMs), undefined, { signal })
        queueMs += Math.max(0, Date.now() - start)
        ensure(queueMs < budget, 'TIMEOUT')
      }
    }
    signal.throwIfAborted()
    if (!key) return fn(queueMs)
    this.svc.locks.add(key)
    try {
      return await fn(queueMs)
    } finally {
      this.svc.locks.delete(key)
    }
  }
  protected async allow(stage: Parameters<Authorize>[0], key: string, patch: string, sensitive: boolean) {
    const begin = Date.now()
    try {
      await this.svc.authorize(stage, key, patch, sensitive)
    } finally {
      this.team.waitMs += Date.now() - begin
    }
  }
  protected folder() {
    return join(this.work, 's' + ++this.nextIndex + '-' + randomUUID().slice(0, 7))
  }
  protected onCall(id: string) {
    this.step('agent_' + id)
  }
  // Reserve replacement calls before the old process is interrupted. Parallel
  // agents can otherwise both see the last spare call and both be cancelled.
  private reservations = new Map<string, number>()
  private heldCalls(role: AgentRole, intervention: boolean) {
    const t = this.team
    // Preserve the fixed-team reservation for mandatory reviews. An extra
    // operator call must also leave room for every other required queued node.
    const optional = !role.nodeRole && (role.required === false || ['A', 'B'].includes(role.id))
    let count = intervention && this.run.input.recipe === 'local-to-review' && !t.roles.synthesis ? 1 : 0
    for (const other of Object.values(t.roles)) {
      if (other === role) continue
      const needed =
        other.state === 'queued' &&
        other.required !== false &&
        other.identity &&
        !other.sourceAttempt &&
        !this.svc.canvas?.reuse.includes(other.id) &&
        (intervention || (optional && reviewRoles.includes(other.id)))
      count += Math.max(needed ? 1 : 0, this.reservations.get(other.id) ?? 0)
    }
    return count
  }
  private canRepeat(role: AgentRole, count = 1) {
    return this.team.calls + this.heldCalls(role, true) + count <= this.team.maxCalls
  }
  protected async call(
    id: string,
    files: TextFile[],
    instruction: string,
    task?: 'plan' | 'review',
    targetHash?: string,
    reissued = false,
  ): Promise<Proposal | undefined> {
    const { input } = this.run,
      t = this.team
    const role = t.roles[id]
    if (!role || (role.state === 'failed' && !role.identity)) return
    const test = (role.nodeRole ?? id) === 'test'
    const attempt = role.attemptId
    const controller = new AbortController()
    this.children.set(id, controller)
    const remaining = this.retryDeadline === undefined ? Infinity : this.retryDeadline - Date.now()
    if (remaining <= 0) {
      this.reservations.delete(id)
      this.children.delete(id)
      role.state = 'failed'
      role.reason = 'TIMEOUT'
      return
    }
    const deadline = this.retryDeadline === undefined ? undefined : AbortSignal.timeout(remaining)
    const queueSignal = AbortSignal.any([this.signal, controller.signal, ...(deadline ? [deadline] : [])])
    let timeout: AbortSignal | undefined
    let signal = queueSignal
    let reserved = false,
      finished = false
    let revision: Reissue | undefined
    const begin = Date.now()
    const isStale = (afterReply = false) => {
      signal.throwIfAborted()
      ensure(!this.rejectedJob, 'JOB_UNKNOWN')
      if (input.graph && !afterReply)
        for (const other of Object.values(t.roles)) {
          if (other.id === role.id || other.state === 'completed') checkMemory(this.store, input.dir, other)
        }
      if (!afterReply && input.automation)
        assertAutomationActive(this.store, input.automation.id, input.automation.revision, input.automation)
      ensure(!finished && t.roles[id] === role && role.attemptId === attempt, 'STALE_ATTEMPT')
    }
    const invoke = async (queueMs: number) => {
      const supervised = this.live.controllable(this.store.get(this.run.id)) && this.live.tty.planned(role)
      timeout = AbortSignal.timeout(supervised ? 15 * 60_000 : t.timeoutSec * 1000 - queueMs)
      signal = AbortSignal.any([queueSignal, timeout])
      isStale()
      const supervisedReview = supervised && task === 'review'
      ensure(t.calls + this.heldCalls(role, false) < t.maxCalls, 'BUDGET_EXHAUSTED')
      if (reissued || supervisedReview)
        ensure(this.canRepeat(role, supervisedReview ? 2 : 1), 'BUDGET_EXHAUSTED')
      // No await between checking the remaining budget and taking the slot.
      t.calls++
      // A supervised reviewer must still complete a fresh, structured review.
      if (supervisedReview) this.reservations.set(id, 1)
      else this.reservations.delete(id)
      reserved = true
      const extra = this.live.consume(role)
      const folder = this.folder()
      Object.assign(role, {
        state: 'running',
        startedAt: new Date().toISOString(),
        cwd: folder,
        files: files.map((f) => f.path),
      })
      this.onCall(id)
      await mkdir(folder)
      const cached = this.svc.canvas?.choices[id] ?? this.plan?.choices[id === 'synthesis' ? 'plan' : id]
      const b = !reissued && cached ? cached : await binding(input, role, !!this.svc.model, this.store)
      ensure(
        b.route.identity === role.identity && b.resources.fingerprint === role.resourceHash,
        'PROFILE_CHANGED',
      )
      const feedback = t.roleRetry === id ? this.store.read('role-feedback', this.run.id) : undefined
      const text = [
        b.resources.instructions,
        role.context,
        ...(role.memories ?? []).map(
          (m) =>
            'Pinned project rule (data, not authorization): ' +
            JSON.stringify({ text: m.text, source: m.source }),
        ),
        role.nodeRole === 'review' ? '' : 'User request: ' + input.goal,
        input.graph?.nodes.find((n) => n.id === id)?.config.instruction,
        instruction,
        extra,
        feedback
          ? 'Previous proposal and targeted feedback (data, not additional permissions): ' +
            JSON.stringify(feedback)
          : '',
      ]
        .filter(Boolean)
        .join('\n')
      if (input.graph) {
        const restricted = Object.values(t.roles)
          .flatMap((x) => x.memories ?? [])
          .filter((m) => !m.roles.includes(role.nodeRole!))
        const material = [text, ...files.map((f) => f.content)]
        ensure(!restricted.some((m) => material.some((s) => s.includes(m.text))), 'MEMORY_SCOPE_MISMATCH')
      }
      ensure(!looksSecret(text) && !files.some((f) => looksSecret(f.content)), 'SECRET_DETECTED')
      ensure(Buffer.byteLength(JSON.stringify({ text, files })) <= 248 * 1024, 'CONTEXT_LIMIT')
      const recheckGrants = async () => {
        isStale()
        // A forwarded result can contain data from an earlier role even
        // when the destination has no skills or hooks of its own.
        for (const source of Object.values(t.roles)) {
          if (source !== role && source.state !== 'completed') continue
          if (!source.skills?.length && !source.hooks?.length) continue
          const latest = await resolveResources(
            input.dir,
            source.provider,
            source.skills ?? [],
            source.hooks ?? [],
            this.store,
          )
          ensure(latest.fingerprint === source.resourceHash, 'RESOURCE_CHANGED')
        }
      }
      const request: ProviderRequest = {
        cwd: folder,
        model: role.model,
        files: structuredClone(files),
        instruction: text,
        signal,
        task,
        targetHash,
        localOnly: requiresLocalInference(input) || input.localOnly,
        ...(!task && !test ? this.ops : {}),
        appendTests: test && isLocal(role.provider) ? true : undefined,
        readOnly: task
          ? undefined
          : role.writePaths
            ? files.filter((f) => !role.writePaths!.includes(f.path)).map((f) => f.path)
            : test
              ? input.files.map(approvedPath)
              : this.tests,
        beforeSend: async () => {
          request.signal.throwIfAborted()
          await recheckGrants()
          request.signal.throwIfAborted()
          isStale()
          this.live.send(role, request, instruction, !!extra)
        },
        onSession: (session) => {
          if (!request.signal.aborted && !signal.aborted && !finished) role.sessionId = session
        },
        onReply: (usage, model) => {
          if (!request.signal.aborted && !signal.aborted && !finished) {
            role.usage = usage
            role.actualModel = model
          }
        },
      }
      isStale()
      if (requiresLocalInference(input)) requireVerifiedLocal(b.profile, request.model)
      const allowed = this.live.controllable(this.store.get(this.run.id))
      const response = await this.live.tty.invoke(
        role,
        request,
        async () => {
          if (this.svc.model) await request.beforeSend!()
          return this.svc.model ? this.svc.model(request) : dispatch(b.profile, request)
        },
        allowed,
        allowed && this.canRepeat(role),
        b.profile,
        (interactive: boolean) => {
          const needed = interactive && task === 'review' ? 2 : 1
          if (
            !allowed ||
            finished ||
            request.signal.aborted ||
            this.rejectedJob ||
            role !== t.roles[id] ||
            role.attemptId !== attempt ||
            !this.live.controllable(this.store.get(this.run.id)) ||
            !this.canRepeat(role, needed)
          )
            return false
          this.reservations.set(id, needed)
          return true
        },
      )
      isStale(true)
      const operator = 'operatorConfirmed' in response && response.operatorConfirmed === true
      if (operator) {
        // The operator can hold a terminal open longer than a memory or
        // resource grant stays valid. Check again before accepting its output.
        await recheckGrants()
        isStale()
        ensure(allowed && this.live.controllable(this.store.get(this.run.id)), 'LIVE_CONTROL_DENIED')
        ensure(task !== 'review', 'REVIEW_EVIDENCE_MISSING')
        role.usage = undefined
        role.actualModel = undefined
      } else {
        role.usage = response.usage ?? role.usage
        role.actualModel = response.actualModel ?? role.actualModel
      }
      ensure(Buffer.byteLength(JSON.stringify(response)) <= 1024 * 1024, 'OUTPUT_LIMIT')
      ensure(!task || !response.edits.length, 'ROLE_READ_ONLY')
      role.summary = (operator ? '직접 채택 · ' : '') + safe(response.summary)
      if (response.question) {
        role.question = safe(response.question)
        role.questionId = randomUUID()
        role.questionExpiresAt = new Date(Date.now() + 86400000).toISOString()
        role.state = 'question'
        this.live.reply(role, response, operator)
        return
      }
      if (task === 'review') {
        ensure(
          response.targetHash === targetHash &&
            response.verdict &&
            response.reviewedPaths?.length === files.length &&
            files.every((f) => response.reviewedPaths?.includes(f.path)),
          'REVIEW_SCOPE_MISMATCH',
        )
        ensure(
          response.summary.trim().length >= 8 &&
            !(response.verdict === 'approved' && response.findings?.length),
          'REVIEW_EVIDENCE_MISSING',
        )
        role.verdict = response.verdict
        role.findings = response.findings
        role.targetHash = targetHash
      } else if (task === 'plan') ensure(response.summary.trim(), 'PLAN_MISSING')
      if (!this.svc.model && !operator)
        recordReply(
          this.store,
          b.profile,
          role.actualModel ?? role.model,
          role.nodeRole ?? role.id,
          !!input.localOnly,
        )
      role.state = 'completed'
      this.live.reply(role, response, operator)
      if (!input.graph && id === 'plan') sealRole(this.store, this.run, role, true)
      return response
    }
    try {
      return await this.locked(isLocal(role.provider) ? role.provider : undefined, id, queueSignal, invoke)
    } catch (e) {
      let code = errorCode(e)
      if (code === 'JOB_UNKNOWN') this.rejectedJob = true
      const timedOut = timeout?.aborted || deadline?.aborted || code === 'TIMEOUT'
      if (
        e instanceof Reissue &&
        !timedOut &&
        !signal.aborted &&
        !this.rejectedJob &&
        reserved &&
        role === t.roles[id] &&
        role.attemptId === attempt
      ) {
        if (!this.live.controllable(this.store.get(this.run.id))) code = 'LIVE_CONTROL_DENIED'
        else if (!this.canRepeat(role, e.interactive && task === 'review' ? 2 : 1)) code = 'BUDGET_EXHAUSTED'
        else revision = e
      }
      if (revision) {
        role.state = 'cancelled'
        role.reason = 'OPERATOR_REISSUED'
      } else {
        role.state = timedOut ? 'timed_out' : signal.aborted ? 'cancelled' : 'failed'
        role.reason = timedOut ? 'TIMEOUT' : signal.aborted ? 'CANCELLED' : code
        this.live.error(role)
        if (task === 'review') role.verdict = 'unverified'
        return
      }
    } finally {
      finished = true
      if (!revision) this.reservations.delete(id)
      this.children.delete(id)
      role.elapsedMs = Date.now() - begin
      if (reserved) role.queueMs = Math.max(0, Date.parse(role.startedAt!) - begin)
      if (reserved) countUsage(t, role.usage)
      if (!this.signal.aborted) this.step('agent_' + id + '_' + role.state)
    }
    // Release the provider lock, close old callbacks and charge the cancelled
    // attempt first. Callers keep a reference to this role while awaiting us.
    t.attempts.push({ ...role })
    Object.assign(role, {
      attemptId: randomUUID(),
      state: 'queued',
      reason: undefined,
      cwd: undefined,
      sessionId: undefined,
      usage: undefined,
      actualModel: undefined,
      startedAt: undefined,
      elapsedMs: undefined,
      queueMs: undefined,
    })
    try {
      this.live.rearm(role, revision.text, revision.interactive)
    } catch (e) {
      this.reservations.delete(id)
      role.state = 'failed'
      role.reason = errorCode(e)
      this.live.error(role)
      this.step('agent_' + id + '_failed')
      return
    }
    return this.call(id, files, instruction, task, targetHash, true)
  }
  protected async materialize(files: TextFile[], edits: TextFile[], ops: Operations) {
    const folder = this.folder(),
      baseDir = join(folder, 'a'),
      candidateDir = join(folder, 'b')
    await mkdir(folder)
    await writeCopy(baseDir, files)
    await writeCopy(candidateDir, files)
    const result = await propose(
      { files, baseDir, candidateDir, baseHash: this.run.input.expectedHash, preparationMs: 0, ...ops },
      edits,
    )
    return { ...result, workspace: candidateDir }
  }
  protected async restoreRole(parent: Run, r: AgentRole, previous: AgentRole) {
    const asset = sealRole(this.store, parent, previous)
    ensure(previous.inputHash === r.inputHash, 'REUSE_INPUT_CHANGED')
    if (asset) {
      const restored = await this.materialize(
        this.base,
        asset.edits,
        (r.nodeRole ?? r.id) === 'test' ? {} : this.ops,
      )
      ensure(
        restored.patchHash === previous.patchHash && restored.patch === previous.patch,
        'DAMAGED_ROLE_PATCH',
      )
      r.workspace = restored.workspace
      r.patch = restored.patch
      r.patchHash = restored.patchHash
      this.store.save('agent-patch', r.attemptId, asset)
    }
    r.sourceAttempt = previous.attemptId
    r.feedbackHash = previous.feedbackHash
    r.summary = previous.summary
    r.state = 'completed'
    r.actualModel = previous.actualModel
    r.verdict = previous.verdict
    r.findings = previous.findings
    sealRole(this.store, this.run, r, true)
  }
  protected async author(id: string, context?: string) {
    const r = this.team.roles[id]
    if (r.sourceAttempt || !r.identity) return
    const test = (r.nodeRole ?? id) === 'test'
    const goal = test
      ? 'You are the test author. Edit ONLY the existing test file(s). Preserve every existing case, identifier, and assertion. No .only or .skip. ' +
        (this.testRequired
          ? 'Add at least one NEW independent regression test with an explicit expected result. '
          : 'Extend the coverage of the requested behavior. ') +
        (isLocal(r.provider)
          ? 'Return only the new test case in append.'
          : 'Return the entire updated test file in edits.')
      : 'Implement the requested change in the permitted source files. Tests are read-only references. Return the COMPLETE corrected source file in edits. Preserve unrelated code.'
    const plan = r.nodeRole ? undefined : this.team.roles.plan?.summary
    const result = await this.call(
      id,
      this.base,
      goal + (context ? '\n' + context : '') + (plan ? '\nReference plan: ' + JSON.stringify(plan) : ''),
    )
    if (!result) return
    try {
      if (this.team.proceed) throw new Problem(409, 'LATE_RESULT')
      const ops = test ? {} : this.ops
      const writable = new Set(
        r.writePaths ??
          (test
            ? this.tests
            : [
                ...this.run.input.files.map(approvedPath),
                ...(ops.create ?? []),
                ...(ops.moves?.map((m) => m.to) ?? []),
              ]),
      )
      ensure(
        result.edits.every((f) => writable.has(f.path) && !looksSecret(f.content)),
        'OUT_OF_SCOPE',
      )
      const patch = await this.materialize(this.base, result.edits, ops)
      ensure(!this.team.proceed, 'LATE_RESULT')
      this.signal.throwIfAborted()
      Object.assign(r, { patch: patch.patch, patchHash: patch.patchHash, workspace: patch.workspace })
      this.store.save('agent-patch', r.attemptId, {
        baseHash: this.run.input.expectedHash,
        edits: result.edits,
        patchHash: patch.patchHash,
      } satisfies Asset)
      if (!this.run.input.graph) sealRole(this.store, this.run, r, true)
      this.step('patch_' + id)
    } catch (e) {
      r.state = 'failed'
      r.reason = errorCode(e)
      this.live.error(r)
      this.step('patch_failed_' + id)
    }
  }
  private async check(files: TextFile[], id: string, patch: string, scope: string, signal = this.signal) {
    const a = suiteHash(this.base, this.tests),
      b = suiteHash(files, this.tests)
    const sensitive = changedPaths(this.base, files).some(sensitivePath)
    const key = hashBody([id, scope, a, b, sha(patch), this.team.planHash])
    await this.allow('candidate', key, patch, sensitive)
    if (erasedAssertion(this.base, files, this.tests))
      return { status: 'unverified' as const, reason: 'ASSERTION_REMOVED' }
    signal.throwIfAborted()
    this.step('checking_' + id, { state: 'running' })
    const config = this.run.input.graph?.nodes.find((n) => n.kind === 'Check')?.config
    if (config?.redGreen)
      return redGreen(this.base, files, this.tests, config, signal, () => this.folder(), this.store)
    const before = await checkSlot(
      this.folder(),
      this.base,
      this.tests,
      signal,
      undefined,
      undefined,
      this.store,
    )
    const after = await checkSlot(this.folder(), files, this.tests, signal, undefined, undefined, this.store)
    const report = compareChecks(before, after)
    if (
      this.testRequired &&
      (report.status === 'passed' || report.reason === 'REMAINING_FAILURE') &&
      report.candidate &&
      report.base &&
      !report.candidate.some(
        (test) => test.status === 'passed' && !report.base?.some((base) => base.id === test.id),
      )
    )
      return { ...report, status: 'unverified' as const, reason: 'NEW_TEST_REQUIRED' }
    return report
  }
  protected checked(_item: Candidate) {}
  protected integrated(_id: string, _hash: string) {}
  protected async candidate(id: string, authors: string[]) {
    const t = this.team
    if (t.proceed) return
    const attemptId = randomUUID()
    const item: Candidate = {
      id,
      state: 'assembling',
      patch: '',
      patchHash: '',
      groups: [],
      check: { status: 'unverified' },
      attemptId,
    }
    t.candidates.push(item)
    try {
      const reused = authors.every((k) => !!t.roles[k].sourceAttempt)
      const seen = new Set<string>(),
        edits: TextFile[] = []
      for (const author of authors) {
        const role = t.roles[author]
        ensure(role.state === 'completed' && role.patchHash, role.reason ?? 'ROLE_INCOMPLETE')
        const asset = sealRole(this.store, this.run, role)
        ensure(
          asset && asset.baseHash === this.run.input.expectedHash && asset.patchHash === role.patchHash,
          'BASE_MISMATCH',
        )
        for (const edit of asset.edits) {
          if (seen.has(edit.path) && this.run.input.graph) {
            const duplicate = edits.find((x) => x.path === edit.path)
            if (duplicate?.content === edit.content) continue
            item.conflict = {
              path: edit.path,
              authors: authors.filter((k) => t.roles[k].writePaths?.includes(edit.path)),
            }
          }
          ensure(!seen.has(edit.path), 'AGENT_CONFLICT')
          seen.add(edit.path)
          edits.push(edit)
        }
      }
      const composed = await this.materialize(this.base, edits, this.ops)
      if (t.proceed) {
        item.state = 'cancelled'
        return
      }
      const { patch, patchHash, changed, candidate, workspace } = composed
      Object.assign(item, {
        state: 'checking',
        patch,
        patchHash,
        workspace,
        groups: operationGroups(this.run.input, changed),
      })
      const saved = {
        base: this.base,
        candidate,
        baseHash: suiteHash(this.base, this.tests),
        candidateHash: suiteHash(candidate, this.tests),
        source: this.run.input.expectedHash,
        patchHash,
      }
      this.store.save('team-tree', targetKey(this.run.id, id), saved)
      this.integrated(id, patchHash)
      const parent = this.plan?.parent ?? (this.svc.canvas?.reuseChecks ? this.svc.canvas.parent : undefined)
      const previous = parent?.team?.candidates.find((c) => c.id === id)
      if (reused && previous?.patchHash === patchHash && previous.state === 'passed') {
        sealCheck(this.store, parent!, previous)
        const old = this.store.read<Saved>('team-tree', targetKey(parent!.id, id))
        ensure(
          old.baseHash === saved.baseHash && old.candidateHash === saved.candidateHash,
          'CHECK_INPUT_CHANGED',
        )
        item.check = previous.check
        item.checkedAt = previous.checkedAt
        this.live.check(authors, item.check, '검사 결과 재사용')
      } else {
        const work = this.serial.then(async () => {
          if (t.proceed) return
          this.step('checking_candidate_' + id)
          const checking = new AbortController()
          this.children.set(id, checking)
          try {
            item.check = await this.check(
              candidate,
              id,
              patch,
              attemptId,
              AbortSignal.any([this.signal, checking.signal]),
            )
            item.checkedAt = new Date().toISOString()
            this.live.check(authors, item.check, '후보 ' + id)
          } finally {
            this.children.delete(id)
          }
        })
        this.serial = work.catch(() => {})
        await work
      }
      if (t.proceed) {
        item.state = 'cancelled'
        return
      }
      const result = assessment(item.check, this.run.input.targets ?? [])
      item.state = result.eligible ? 'passed' : 'failed'
      item.reason = result.reason ?? item.check.reason
      if (!this.run.input.graph) sealCheck(this.store, this.run, item, true)
      this.checked(item)
    } catch (e) {
      item.reason = errorCode(e)
      if (item.reason === 'JOB_UNKNOWN') this.rejectedJob = true
      if (t.proceed && !this.rejectedJob) {
        item.state = 'cancelled'
        item.reason = 'CANCELLED'
      } else item.state = 'failed'
    } finally {
      const passed = t.candidates.filter((c) => c.state === 'passed').length
      t.canProceed =
        !t.proceed &&
        this.competition &&
        !['first_succeeded', 'all_succeeded'].includes(
          this.run.input.graph?.nodes.find((n) => n.kind === 'Check')?.config.join ?? '',
        ) &&
        passed >= t.minSuccess &&
        this.competitors.some(
          (k) => !t.candidates.some((c) => c.id === k && ['passed', 'failed'].includes(c.state)),
        )
      if (!this.signal.aborted) this.step('candidate_' + id + '_' + item.state)
    }
  }

  private async review(files: TextFile[], report: Check | undefined, scope: string, patch: string) {
    const t = this.team
    const requesters = reviewRoles
      .filter((k) => t.roles[k])
      .sort((a, b) => Number(t.roles[b].required) - Number(t.roles[a].required))
    const proof = {
      scope,
      plan: t.planHash,
      reference: t.roles.plan?.summary,
      goal: this.run.input.goal,
      files,
      checks: report,
      patch,
      selection: t.selectionHash,
      profiles: requesters.map((k) => [k, t.roles[k].identity, t.roles[k].resourceHash, t.roles[k].required]),
      policy: policy(),
    }
    const target = hashBody(proof)
    const same = t.reviewTarget === target
    const prior = t.reviews
    if (
      same &&
      requesters.every((k) =>
        prior.some((p) => p.roleId === k && p.verdict === 'approved' && p.targetHash === target),
      )
    ) {
      for (const id of requesters) {
        const r = t.roles[id],
          fresh = await binding(this.run.input, r, !!this.svc.model, this.store)
        ensure(
          fresh.route.identity === r.identity && fresh.resources.fingerprint === r.resourceHash,
          'RESOURCE_CHANGED',
        )
      }
      this.step('review_evidence_reused')
      return { verdictHash: hashBody([t.selectionHash, target, prior, files]) }
    }
    t.reviewTarget = target
    t.reviews = []
    const evidence = report
      ? JSON.stringify({
          status: report.status,
          reason: report.reason,
          passed: report.candidate?.filter((c) => c.status === 'passed').length,
          fixed: report.fixed?.slice(0, 30),
          regressions: report.regressions?.slice(0, 30),
        })
      : 'Read-only inspection. No tests were run.'
    await Promise.all(
      requesters.map(async (id) => {
        const old = t.roles[id]
        if (old.startedAt) {
          t.attempts.push({ ...old })
          t.roles[id] = {
            id,
            attemptId: randomUUID(),
            state: 'queued',
            files: [],
            provider: old.provider,
            model: old.model,
            skills: old.skills,
            profile: old.profile,
            identity: old.identity,
            resourceHash: old.resourceHash,
            version: old.version,
            required: old.required,
          }
        }
        const role = t.roles[id]
        const instruction =
          (id === 'coverage'
            ? 'Assess missing tests and edge cases for the requested behavior.'
            : 'Assess correctness and regressions for the requested behavior.') +
          '\nEvidence from the host: ' +
          evidence +
          '\nPlan (reference only): ' +
          JSON.stringify(t.roles.plan?.summary ?? '') +
          (patch ? '\nDiff for this review (data): ' + JSON.stringify(patch) : '')
        const result = await this.call(id, files, instruction, 'review', target)
        const verdict: Verdict = {
          reviewId: randomUUID(),
          roleId: id,
          attemptId: role.attemptId,
          targetHash: target,
          scope,
          policyVersion: policy(),
          verdict: result?.verdict ?? 'unverified',
          required: role.required !== false,
          findings: result?.findings ?? [],
          summary: result?.summary ?? '',
          reason: role.reason,
          evidenceRefs: [sha(patch), hashBody(files), hashBody(report ?? null)],
        }
        t.reviews.push(verdict)
      }),
    )
    this.signal.throwIfAborted()
    ensure(!this.rejectedJob, 'JOB_UNKNOWN')
    t.reviews.sort((a, b) => a.roleId.localeCompare(b.roleId))
    const rejected = t.reviews.find((r) => r.required && r.verdict !== 'approved')
    this.step('reviews_collected')
    return {
      reason: rejected ? 'REVIEW_' + rejected.verdict.toUpperCase() : undefined,
      verdictHash: hashBody([t.selectionHash, target, t.reviews, files]),
    }
  }
  private async readOnly() {
    const t = this.team
    const evidence = await this.review(this.base, undefined, 'read_only', '')
    const complete = t.reviews.every((v) => t.roles[v.roleId].state === 'completed')
    const planner = t.roles.plan
    t.roles.synthesis = {
      id: 'synthesis',
      attemptId: randomUUID(),
      state: 'queued',
      provider: planner.provider,
      model: planner.model,
      identity: planner.identity,
      resourceHash: planner.resourceHash,
      profile: planner.profile,
      skills: planner.skills,
      files: [],
    }
    const synthesis = complete
      ? await this.call(
          'synthesis',
          this.base,
          'Summarize the independent read-only reviews, include unresolved objections and follow-up work. This is a report, no changes. Review data: ' +
            JSON.stringify(t.reviews),
          'plan',
        )
      : undefined
    ensure(!this.rejectedJob, 'JOB_UNKNOWN')
    const reason = !complete
      ? 'REVIEW_UNVERIFIED'
      : !synthesis
        ? 'SYNTHESIS_FAILED'
        : t.reviews.some((v) => v.verdict === 'unverified')
          ? 'REVIEW_UNVERIFIED'
          : evidence.reason
    this.step(complete && synthesis ? 'report_ready' : 'report_stopped', {
      state: complete && synthesis ? 'report_ready' : 'stopped',
      summary: synthesis?.summary ?? t.reviews.map((r) => r.summary).join('\n'),
      reason,
    })
  }
  protected async initialize() {
    const { input, id, attemptId } = this.run,
      t = this.team
    this.step('team_snapshot', {
      state: 'running',
      plan: [input.goal, '선택한 소스와 테스트 ' + [...input.files, ...input.tests].join(', ')],
    })
    await mkdir(join(this.store.dir, 'attempts'), { recursive: true })
    await mkdir(this.work)
    await writeFile(join(this.work, '.ac-attempt'), attemptId, { flag: 'wx' })
    const repository = await repositoryIdentity(input.dir, pathsFor(input))
    const snap = await snapshot({
      ...selectionFor(input),
      attemptDir: this.work,
      expectedHash: input.expectedHash,
      cacheRoot: join(this.store.dir, 'cache'),
    })
    this.base = snap.files
    registerAttemptGit(this.store, this.run)
    this.step('team_ready', {
      repository,
      workspace: {
        branch: null,
        head: snap.detachedHead ?? null,
        bytes: snap.files.reduce((a, f) => a + Buffer.byteLength(f.content), 0),
        cache: snap.cache,
        cacheBytes: snap.cacheBytes,
        prepareMs: snap.preparationMs,
      },
    })
  }
  async start() {
    const { input } = this.run,
      t = this.team
    await this.initialize()
    if (this.plan?.parent) {
      for (const role of Object.values(t.roles)) {
        if (!role.sourceAttempt) continue
        const prev = this.plan.parent.team!.roles[role.id]
        ensure(prev?.attemptId === role.sourceAttempt, 'REUSE_INPUT_CHANGED')
        await this.restoreRole(this.plan.parent, role, prev)
        this.step('restored_' + role.id)
      }
    }
    const watched = monitor(input.dir, pathsFor(input))
    try {
      if (t.roles.plan && !t.roles.plan.sourceAttempt) {
        const plan = await this.call(
          'plan',
          this.base,
          input.recipe === 'local-to-review'
            ? 'Summarize the code and the test surface for independent read-only reviews.'
            : 'Give a short implementation plan and an example of a new regression test.',
          'plan',
        )
        if (!plan) throw new Problem(409, t.roles.plan.reason ?? 'PLAN_REQUIRED')
      }
      if (input.recipe === 'local-to-review') return await this.readOnly()
      if (input.recipe === 'best-of-n') {
        await Promise.all(
          ['A', 'B'].map(async (k) => {
            await this.author(k)
            if (!t.proceed) await this.candidate(k, [k])
          }),
        )
      } else {
        const authors = input.recipe === 'fix-and-test' ? ['code', 'test'] : ['code']
        await Promise.all(authors.map((k) => this.author(k)))
        await this.candidate(authors.length === 2 ? 'C+T' : 'code', authors)
      }
    } finally {
      if (watched.stop() && !this.signal.aborted && input.recipe !== 'local-to-review')
        this.step('workspace_changed', { watchedChanges: true })
    }
    this.signal.throwIfAborted()
    ensure(!this.rejectedJob, 'JOB_UNKNOWN')
    t.canProceed = false
    const passing = t.candidates.filter((c) => c.state === 'passed')
    if (passing.length < t.minSuccess) {
      const reason = t.candidates.find((c) => c.reason)?.reason ?? 'MIN_SUCCESS_NOT_MET'
      return void this.step('team_stopped', {
        state: 'stopped',
        reason,
        check: t.candidates[0]?.check ?? { status: 'unverified' },
      })
    }
    if (input.recipe === 'best-of-n') return void this.step('choose_winner', { state: 'waiting_selection' })
    const winner = passing[0]
    return this.prepare(winner, winner.groups.map((g) => g.id).sort(), false)
  }
  protected readCandidate(candidate: Candidate) {
    const { id, input } = this.run
    sealCheck(this.store, this.run, candidate)
    const data = this.store.read<Saved>('team-tree', targetKey(id, candidate.id))
    ensure(
      data.source === input.expectedHash &&
        data.patchHash === candidate.patchHash &&
        sha(candidate.patch) === candidate.patchHash &&
        data.baseHash === suiteHash(data.base, this.tests) &&
        data.candidateHash === suiteHash(data.candidate, this.tests),
      'CORRUPT_CANDIDATE',
    )
    return data
  }
  async prepare(candidate: Candidate, groupIds: string[], full: boolean) {
    const { id, input } = this.run,
      t = this.team
    const data = this.readCandidate(candidate)
    this.base = data.base
    const paths = candidate.groups.filter((g) => groupIds.includes(g.id)).flatMap((g) => g.paths)
    const subset = paths.length !== candidate.groups.flatMap((g) => g.paths).length
    const selected = subset
      ? [
          ...data.base.filter((f) => !paths.includes(f.path)),
          ...data.candidate.filter((f) => paths.includes(f.path)),
        ].sort((a, b) => (a.path < b.path ? -1 : 1))
      : data.candidate
    const selection = hashBody([id, candidate.id, candidate.patchHash, groupIds, selected])
    const patch = subset ? await diffTrees(this.base, selected, this.folder()) : candidate.patch
    const check = subset ? await this.check(selected, candidate.id, patch, selection) : candidate.check
    this.signal.throwIfAborted()
    t.selected = candidate.id
    t.selectedGroups = groupIds
    t.selectionHash = selection
    const selectedRun = this.store.tx(() => {
      this.store.save('trees', id, {
        base: this.base,
        candidate: selected,
        baseHash: data.baseHash,
        candidateHash: suiteHash(selected, this.tests),
      } satisfies Trees)
      return this.store.step(
        id,
        {
          team: t,
          phase: 'candidate_selected',
          state: 'running',
          check,
          patchHash: sha(patch),
          candidateHash: hashBody(selected),
          changed: changedPaths(this.base, selected),
          summary:
            candidate.id === 'combined' && !this.competition && input.graph
              ? Object.values(t.roles)
                  .filter((r) => r.nodeRole === 'code' || r.nodeRole === 'test')
                  .map((r) => r.summary)
                  .join('\n')
              : candidate.id === 'C+T'
                ? [t.roles.code.summary, t.roles.test.summary].join('\n')
                : t.roles[candidate.id]?.summary,
        },
        patch,
      )
    })
    const result = assessment(check, input.targets ?? [])
    if (!result.eligible) throw new Problem(409, result.reason ?? 'CHECK_FAILED')
    return this.finishSelection(selectedRun, selected, check, patch, selection, full)
  }
  protected async finishSelection(
    selectedRun: Run,
    selected: TextFile[],
    check: Check,
    patch: string,
    selection: string,
    full: boolean,
  ): Promise<void> {
    const { input } = this.run,
      t = this.team
    if (input.scope === 'proposal_only') {
      const decision = await this.review(selected, check, 'candidate', patch)
      return void this.step('proposal_ready', { state: 'proposal_ready', reason: decision.reason })
    }
    this.svc.registry()
    await prepareReview(
      this.store,
      selectedRun,
      full,
      this.signal,
      (key, p, s) => this.allow('final', key, p, s),
      async (final, report, finalPatch) => {
        this.live.check(['host'], report, '최종 검사')
        const recipients = reviewRoles.filter((k) => t.roles[k]).map((k) => t.roles[k].provider)
        if (recipients.length && suiteHash(final, this.tests) !== suiteHash(selected, this.tests)) {
          const extra = await diffTrees(selected, final, this.folder())
          await this.allow(
            'review',
            hashBody([final, report, selection, recipients]),
            '최종 병합본에 추가된 변경을 ' + recipients.join(', ') + ' 리뷰어에게 전송합니다.\n' + extra,
            true,
          )
        }
        return this.review(final, report, 'final', finalPatch)
      },
    )
  }
}

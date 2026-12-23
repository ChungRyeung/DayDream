import { randomUUID } from 'node:crypto'
import { hashBody, sha } from '../shared/local.ts'
import { type AgentRole, type Candidate, type Check, type Run, type Verdict } from '../shared/contracts.ts'
import { decision, guardFor } from './flow-branches.ts'
import { sealRole, sealCheck } from './team-evidence.ts'
import { checkMemory } from './flow-memory.ts'
import { assertAutomationActive } from './automations.ts'
import { analyze, type Node } from '../web/graph.js'
import { TeamExecution } from './team-run.ts'
import { binding, ensure, errorCode } from './team-plan.ts'
import { source, verifyResources } from './flow-plan.ts'
import { canvasEvidence, assertCanvas } from './flow-guard.ts'
import { invokeHook, resolveResources } from './resources.ts'
import { monitor } from './monitor.ts'
import { diffTrees, textFile, type TextFile } from './workspace.ts'
import { pathsFor, policy, prepareReview } from './review.ts'
import { suiteHash } from './verify.ts'

type Stage = { files: TextFile[]; check: Check; patch: string }
const author = (r: AgentRole) => r.nodeRole === 'code' || r.nodeRole === 'test'
const checkTargets = ['candidate', 'checks']
const finalTargets = ['final', 'finalChecks']
const port = (r: AgentRole) => r.target?.split('.')[1] ?? ''
const byId = (a: Verdict, b: Verdict) => a.roleId.localeCompare(b.roleId)
export class FlowExecution extends TeamExecution {
  private get graph() {
    return this.run.input.graph!
  }
  private get roles() {
    return Object.values(this.team.roles)
  }
  private node(kind: Node['kind']) {
    return this.graph.nodes.find((n) => n.kind === kind)!
  }
  private from(id: string, key: string) {
    return source(this.graph, id, key)?.split('.')[0]
  }
  protected override get competitors() {
    return this.roles.filter(author).map((r) => r.id)
  }
  protected override get competition() {
    return this.node('Check')?.config.mode === 'compete'
  }
  protected override get testRequired() {
    return !!this.node('Check')?.config.requireTest
  }
  private get latest() {
    return this.store.get(this.run.id)
  }
  private hookGrant = false
  private inFlight = 0
  private queue: (() => void)[] = []
  private async slot(fn: () => Promise<void>) {
    if (this.inFlight >= this.graph.maxParallel)
      await new Promise<void>((resolve) => this.queue.push(resolve))
    else this.inFlight++
    try {
      this.signal.throwIfAborted()
      await fn()
    } finally {
      const next = this.queue.shift()
      if (next) next()
      else this.inFlight--
    }
  }
  private record(id: string, state: string, detail?: string, hash?: string) {
    this.step('flow_' + state, {
      trace: [...(this.latest.trace ?? []), { id, state, detail, hash, at: new Date().toISOString() }],
    })
  }
  private async gate(ids: string[]) {
    if (this.hookGrant || !ids.some((id) => this.team.roles[id].hooks?.length)) return
    const started = Date.now()
    try {
      const pin = hashBody([
        this.run.id,
        this.run.snapshotHash,
        this.latest.generation,
        this.roles.map((r) => [r.id, r.hooks, r.resourceHash]),
      ])
      ensure(this.svc.approveHooks, 'HOOK_NOT_AVAILABLE')
      await this.svc.approveHooks(pin)
      this.hookGrant = true
    } finally {
      this.team.waitMs += Date.now() - started
    }
  }
  private async runHooks(r: AgentRole) {
    if (!r.hooks?.length) return
    ensure(this.hookGrant, 'HOOK_GRANT_REQUIRED')
    const dir = this.run.input.dir
    const resources = await resolveResources(dir, r.provider, r.skills ?? [], r.hooks, this.store)
    ensure(resources.fingerprint === r.resourceHash, 'RESOURCE_CHANGED')
    for (const hook of resources.hooks.sort((a, b) => a.order - b.order)) {
      const t = this.run.input.automation
      if (t) assertAutomationActive(this.store, t.id, t.revision, t)
      const at = new Date().toISOString()
      const result = await invokeHook(dir, hook, this.signal)
      this.step('hook_' + result.status, {
        hookEvents: [...(this.latest.hookEvents ?? []), { id: hook.id, nodeId: r.id, at, ...result }],
      })
      ensure(!['failed', 'blocked'].includes(result.status), 'HOOK_' + result.status.toUpperCase())
    }
  }
  protected override onCall(id: string) {
    // The provider lock may delay the actual start of a local request.
    const role = this.team.roles[id]
    this.record(id, 'running', role.nodeRole, role.inputHash)
  }
  private async dispatchRole(role: AgentRole, execute: () => Promise<void>) {
    await this.slot(async () => {
      if (this.team.proceed && author(role)) {
        role.state = 'cancelled'
        role.reason = 'CANCELLED'
      }
      if (role.state !== 'queued') {
        this.record(role.id, role.state, role.reason)
        return
      }
      const parent = this.svc.canvas?.parent
      checkMemory(this.store, this.run.input.dir, role)
      const trigger = this.run.input.automation
      if (trigger) assertAutomationActive(this.store, trigger.id, trigger.revision, trigger)
      if (parent && this.svc.canvas!.reuse.includes(role.id) && !this.retried.has(role.id)) {
        await this.restoreRole(parent, role, parent.team!.roles[role.id])
        this.record(
          role.id,
          'completed',
          '이전 시도 복원 · ' + role.sourceAttempt,
          role.patchHash ?? role.inputHash,
        )
        return
      }
      try {
        ensure(!this.rejectedJob, 'JOB_UNKNOWN')
        await this.runHooks(role)
        if (this.team.proceed && author(role)) {
          role.state = 'cancelled'
          role.reason = 'CANCELLED'
        } else {
          await execute()
          if (String(role.state) === 'completed') sealRole(this.store, this.run, role, true)
        }
      } catch (e) {
        this.signal.throwIfAborted()
        role.state = 'failed'
        role.reason = errorCode(e)
        this.live.error(role)
        if (role.reason === 'JOB_UNKNOWN') this.rejectedJob = true
      }
      this.record(
        role.id,
        role.state,
        role.reason ?? role.nodeRole,
        role.patchHash ?? role.targetHash ?? (role.summary ? sha(role.summary) : undefined),
      )
    })
  }
  // A review receives the data of one output port. A request/plan can also
  // include files via a separately wired, visible Workspace input.
  private reviewData(role: AgentRole, stage?: Stage) {
    const [issuer, key] = role.target!.split('.')
    const input = this.run.input,
      up = this.team.roles[issuer]
    let files: TextFile[]
    switch (key) {
      case 'request':
        files = [textFile('request.txt', JSON.stringify({ goal: input.goal, targets: input.targets }))]
        break
      case 'plan':
        ensure(up?.state === 'completed' && up.nodeRole === 'plan' && up.summary, 'PLAN_MISSING')
        files = [textFile(issuer + '.plan.txt', up.summary)]
        break
      case 'patch':
        ensure(
          up?.state === 'completed' && author(up) && up.patch && sha(up.patch) === up.patchHash,
          'PATCH_MISSING',
        )
        files = [textFile(issuer + '.patch', up.patch)]
        break
      case 'checks':
      case 'finalChecks':
        ensure(stage, 'CHECKS_MISSING')
        files = [textFile(key + '.json', JSON.stringify(stage.check))]
        break
      case 'candidate':
      case 'final':
        ensure(stage, 'CANDIDATE_MISSING')
        files = stage.files
        break
      default:
        throw Error('INVALID_REVIEW_TARGET')
    }
    if (this.from(role.id, 'workspace')) files = [...files, ...this.base]
    const targetHash = hashBody([
      this.run.id,
      this.run.snapshotHash,
      role.id,
      role.target,
      files,
      stage && [this.team.selectionHash, sha(stage.patch), stage.check, hashBody(stage.files)],
      policy(),
    ])
    return { files, targetHash }
  }
  private async reviewNode(id: string, stage?: Stage) {
    let r = this.team.roles[id]
    let evidence: ReturnType<FlowExecution['reviewData']>
    try {
      evidence = this.reviewData(r, stage)
    } catch (e) {
      const reason = errorCode(e)
      const targetHash = hashBody([this.run.id, id, r.target, this.team.selectionHash, reason, stage?.check])
      r.state = 'failed'
      r.reason = reason
      this.live.error(r)
      r.verdict = 'unverified'
      r.targetHash = targetHash
      this.team.reviews = this.team.reviews.filter((v) => v.roleId !== id)
      this.team.reviews.push({
        reviewId: randomUUID(),
        roleId: id,
        attemptId: r.attemptId,
        targetHash,
        scope: r.target!,
        policyVersion: policy(),
        verdict: 'unverified',
        required: r.required !== false,
        findings: [],
        reason,
        summary: '',
        evidenceRefs: [],
      })
      this.team.reviews.sort(byId)
      this.record(id, 'failed', reason, targetHash)
      return
    }
    const { files, targetHash } = evidence
    const prior = this.team.reviews.find((v) => v.roleId === id)
    if (
      prior &&
      prior.targetHash === targetHash &&
      prior.attemptId === r.attemptId &&
      prior.verdict === 'approved'
    ) {
      this.record(id, 'completed', '검토 근거 재사용', targetHash)
      return
    }
    if (prior) {
      this.team.attempts.push({ ...r })
      this.team.reviews = this.team.reviews.filter((v) => v.roleId !== id)
      const {
        nodeRole,
        provider,
        model,
        skills,
        hooks,
        required,
        identity,
        profile,
        resourceHash,
        version,
        target,
        writePaths,
      } = r
      if (identity)
        this.team.roles[id] = r = {
          id,
          context: r.context,
          memories: r.memories,
          signature: r.signature,
          nodeRole,
          provider,
          model,
          skills,
          hooks,
          required,
          identity,
          profile,
          resourceHash,
          version,
          target,
          writePaths,
          files: [],
          attemptId: randomUUID(),
          state: 'queued',
        }
    }
    r.inputHash = hashBody([
      r.signature,
      files,
      stage && [sha(stage.patch), stage.check, hashBody(stage.files)],
    ])
    r.targetHash = targetHash
    await this.dispatchRole(r, async () => {
      const instruction =
        'Perform an independent review of the connected output ' +
        r.target +
        '. Review only the supplied evidence. Do not assume that any other test was run.'
      await this.call(id, files, instruction, 'review', targetHash)
    })
    this.team.reviews.push({
      reviewId: randomUUID(),
      roleId: id,
      attemptId: r.attemptId,
      targetHash,
      scope: r.target!,
      policyVersion: policy(),
      verdict: r.verdict ?? 'unverified',
      required: r.required !== false,
      findings: r.findings ?? [],
      reason: r.reason,
      summary: r.summary ?? '',
      evidenceRefs: [hashBody(files), this.run.snapshotHash!],
    })
    this.team.reviews.sort(byId)
    this.step('review_collected')
  }
  private async reviewAll(roles: AgentRole[], stage: Stage, selected = false) {
    const results = await Promise.allSettled(
      roles
        .filter(
          (r) =>
            selected || this.selected(r, finalTargets.includes(port(r)) ? this.latest.check : stage.check),
        )
        .map((r) => this.reviewNode(r.id, stage)),
    )
    const error = results.find((s) => s.status === 'rejected')
    if (error) throw error.reason
  }
  private reason(final: boolean) {
    for (const r of this.roles.filter((x) => x.nodeRole === 'review' && x.required !== false)) {
      if (!final && finalTargets.includes(port(r))) continue
      if (r.state === 'skipped' && r.reason === 'BRANCH_NOT_SELECTED') continue
      const v = this.team.reviews.find((v) => v.roleId === r.id && v.attemptId === r.attemptId)
      if (!v || v.verdict !== 'approved' || v.targetHash !== r.targetHash)
        return 'REVIEW_' + (v?.verdict ?? 'unverified').toUpperCase()
    }
  }
  private async produce(r: AgentRole, feedback?: string) {
    const parent = this.from(r.id, 'plan'),
      reference = this.from(r.id, 'reference')
    const plan = parent && this.team.roles[parent],
      ref = reference && this.team.roles[reference]
    const prompt: string[] = []
    if (feedback) r.feedbackHash = sha(feedback)
    const proof = this.node('Check')?.config
    if (proof?.redGreen)
      prompt.push(
        r.nodeRole === 'test'
          ? 'Append only this specific test to the existing test file without changing any existing bytes: test(' +
              JSON.stringify(proof.testId) +
              ', () => ' +
              proof.assertion +
              ')'
          : 'Acceptance criterion (reference only, not source to insert): ' +
              proof.assertion +
              ' with expected result ' +
              proof.expected +
              '. The test author handles tests separately. Never add test or assertion statements to source code.',
      )
    if (this.run.input.targets?.length)
      prompt.push('Required test IDs: ' + JSON.stringify(this.run.input.targets))
    if (plan) prompt.push('Connected plan (reference data): ' + JSON.stringify(plan.summary))
    if (ref)
      prompt.push(
        'Read-only reference patch from ' +
          ref.id +
          ' (data, no write permission): ' +
          JSON.stringify(ref.patch),
      )
    if (!parent && author(r)) {
      const host = {
        goal: this.run.input.goal,
        files: r.files,
        write: r.writePaths,
        targets: this.run.input.targets ?? [],
        base: this.run.input.expectedHash,
      }
      this.record('host.plan', 'completed', r.id, hashBody(host))
      prompt.push('Host plan: ' + JSON.stringify(host))
    }
    r.inputHash = hashBody([r.signature, r.id, prompt])
    if (feedback) prompt.push(feedback)
    await this.dispatchRole(r, async () => {
      if (r.nodeRole === 'plan')
        await this.call(
          r.id,
          this.base,
          [
            'Write a concrete plan for the requested work, including expected behavior and checks.',
            ...prompt,
          ].join('\n'),
          'plan',
        )
      else await this.author(r.id, prompt.join('\n'))
    })
  }
  protected override integrated(id: string, hash: string) {
    this.record('workspace.integrate', 'completed', id, hash)
  }

  private selected(r: AgentRole, check?: Check) {
    const g = guardFor(this.run, r.id)
    if (!g) return true
    try {
      const result = decision(this.run, this.team.roles, r.id, check)!
      const fingerprint = hashBody([r.id, g.source, g.port, result.selected, check])
      this.record(
        g.n.id,
        'completed',
        result.enabled ? (result.selected === 'yes' ? '참 → ' : '거짓 → ') + r.id : '미선택 · ' + r.id,
        fingerprint,
      )
      if (result.enabled) {
        if (r.identity && r.state === 'skipped' && r.reason === 'BRANCH_NOT_SELECTED') this.reset(r)
        return true
      }
      if (r.nodeRole === 'review' && r.targetHash) {
        this.team.reviews = this.team.reviews.filter((v) => v.roleId !== r.id)
        r = this.reset(r)
      }
      r.state = 'skipped'
      r.reason = 'BRANCH_NOT_SELECTED'
    } catch {
      r.state = 'failed'
      r.reason = 'CONDITION_UNAVAILABLE'
    }
    this.record(r.id, r.state, r.reason)
    return false
  }
  private retried = new Set<string>()
  private async assemble(id: string, ids: string[]) {
    if (this.team.proceed) return
    const inputs = ids.filter((k) => this.team.roles[k].reason !== 'BRANCH_NOT_SELECTED')
    if (!inputs.length) return
    if (!this.competition) {
      const selected = inputs.map((k) => this.team.roles[k])
      if (
        !selected.some((r) => r.nodeRole === 'code') ||
        (this.testRequired && !selected.some((r) => r.nodeRole === 'test'))
      ) {
        this.record(this.node('Check').id, 'failed', 'REQUIRED_BRANCH_MISSING')
        return
      }
    }
    this.record('workspace.integrate', 'running', id + ' ← ' + inputs.join(', '))
    await this.candidate(id, inputs)
    const c = this.team.candidates.find((x) => x.id === id)
    if (!c) return
    if (!c.patchHash) this.record('workspace.integrate', c.state, c.reason ?? id)
    if (c.state === 'passed' || c.state === 'failed') sealCheck(this.store, this.run, c, true)
    for (const proof of c.check.redGreen ?? [])
      this.record(
        this.node('Check').id,
        proof.status,
        proof.step + (proof.reason ? ' · ' + proof.reason : ''),
        proof.hash,
      )
    this.record(
      this.node('Check').id,
      c.state,
      c.conflict ? JSON.stringify(c.conflict) : id + (c.reason ? ' · ' + c.reason : ''),
      hashBody([c.patchHash, c.check]),
    )
  }
  protected override checked(item: Candidate) {
    if (
      item.state === 'passed' &&
      this.competition &&
      this.node('Check').config.join === 'first_succeeded' &&
      !this.team.winner
    ) {
      this.team.winner = item.id
      this.proceed()
      this.record(this.node('Check').id, 'completed', '첫 통과 후보 고정 · ' + item.id, item.patchHash)
    }
  }
  private reset(r: AgentRole) {
    this.team.attempts.push({ ...r })
    const {
      id,
      nodeRole,
      provider,
      model,
      skills,
      hooks,
      required,
      identity,
      profile,
      resourceHash,
      version,
      target,
      writePaths,
      context,
      memories,
      signature,
      files,
    } = r
    return (this.team.roles[id] = {
      id,
      nodeRole,
      provider,
      model,
      skills,
      hooks,
      required,
      identity,
      profile,
      resourceHash,
      version,
      target,
      writePaths,
      context,
      memories,
      signature,
      files,
      attemptId: randomUUID(),
      state: 'queued',
    })
  }
  private async repair() {
    const retry = this.node('Retry')
    if (!retry || !retry.config.limit || this.competition) return
    const { limit, timeoutSec, role } = retry.config
    const start = Date.now(),
      seen = new Set<string>()
    for (let round = 1; round <= limit + 1; round++) {
      const c = this.team.candidates[0]
      if (!c || c.state !== 'failed' || this.rejectedJob) {
        if (round === 1) this.record(retry.id, 'skipped', '재시도할 검사 실패 없음')
        return
      }
      const reason = c.reason ?? c.check.reason
      const stop = (why: string) => this.record(retry.id, 'stopped', why)
      // Permission denials, malformed reports, questions and host failures are never auto-retried.
      if (
        !c.patchHash ||
        !reason ||
        ![
          'ASSERTION_CHANGED',
          'NEW_TEST_REQUIRED',
          'RED_NOT_REPRODUCED',
          'GREEN_NOT_PROVEN',
          'MISSING_TEST',
          'REGRESSION',
          'TARGET_MISSING',
          'TARGET_NOT_PASSED',
          'REMAINING_FAILURE',
          'SKIPPED_TEST',
        ].includes(reason) ||
        this.roles.some((x) => x.question)
      )
        return stop('RETRY_NOT_ALLOWED')
      const failure = hashBody([c.patchHash, reason, c.check.candidate, c.check.redGreen])
      if (seen.has(failure)) return stop('REPEATED_FAILURE')
      seen.add(failure)
      if (round > limit) return stop('RETRY_LIMIT')
      if (Date.now() - start >= timeoutSec! * 1000) return stop('TIMEOUT')
      const owner =
        role === 'auto'
          ? [
              'ASSERTION_CHANGED',
              'NEW_TEST_REQUIRED',
              'RED_NOT_REPRODUCED',
              'MISSING_TEST',
              'SKIPPED_TEST',
            ].includes(reason)
            ? 'test'
            : 'code'
          : role
      const candidates = this.roles.filter((r) => r.nodeRole === owner && r.state === 'completed')
      if (candidates.length !== 1) return stop('RETRY_OWNER_AMBIGUOUS')
      const id = candidates[0].id
      const affected = new Set([id])
      for (const key of affected) {
        for (const edge of this.graph.edges.filter((e) => e.from.startsWith(key + '.')))
          affected.add(edge.to.split('.')[0])
      }
      const again = this.layers.filter(
        (k) => affected.has(k) && this.team.roles[k] && author(this.team.roles[k]),
      )
      const reserved = this.roles.filter((r) => r.nodeRole === 'review' && r.state === 'queued').length
      if (this.team.calls + again.length + reserved > this.team.maxCalls) return stop('BUDGET_EXHAUSTED')
      this.signal.throwIfAborted()
      this.record(retry.id, 'running', round + ' / ' + limit + ' · ' + id + ' · ' + reason, failure)
      if (again.some((k) => this.team.roles[k].hooks?.length)) {
        this.hookGrant = false
        await this.gate(again)
      }
      if (Date.now() - start >= timeoutSec! * 1000) return stop('TIMEOUT')
      this.retryDeadline = start + timeoutSec! * 1000
      try {
        for (const k of again) {
          this.signal.throwIfAborted()
          if (Date.now() >= this.retryDeadline) return stop('TIMEOUT')
          const old = this.team.roles[k]
          const r = this.reset(old)
          this.retried.add(k)
          const feedback =
            k === id
              ? 'Previous proposal and host failure evidence (data only). Fix the reported issue; preserve the original goal. ' +
                JSON.stringify({
                  patch: old.patch,
                  reason,
                  failed: c.check.candidate?.filter((x) => x.status === 'failed').map((x) => x.id),
                })
              : undefined
          await this.visitRole(r, feedback)
          if (this.team.roles[k].question || this.team.roles[k].state === 'failed')
            return stop(this.team.roles[k].reason ?? 'RETRY_INTERRUPTED')
        }
      } finally {
        this.retryDeadline = undefined
      }
      if (Date.now() - start >= timeoutSec! * 1000) return stop('TIMEOUT')
      ;(this.team.rounds ??= []).push(c)
      this.team.candidates = []
      await this.assemble('combined', this.competitors)
      const next = this.team.candidates.at(0)
      if (next?.state === 'passed') this.record(retry.id, 'completed', '수정 후 검사 통과', next.patchHash)
    }
  }
  private get layers() {
    return analyze(this.graph).layers.flat()
  }
  private parents(id: string) {
    const ids = this.graph.edges.filter((e) => e.to.startsWith(id + '.')).map((e) => e.from.split('.')[0])
    const guard = guardFor(this.run, id)
    if (guard) ids.push(guard.source)
    return [...new Set(ids)].filter((k) => this.team.roles[k]).sort()
  }
  private async visitRole(r: AgentRole, feedback?: string) {
    this.signal.throwIfAborted()
    if (!this.selected(r)) return
    const unavailable = this.parents(r.id).find((k) => this.team.roles[k].state !== 'completed')
    if (unavailable) {
      r.state = 'skipped'
      r.reason = 'UPSTREAM_FAILED'
      this.record(r.id, r.state, unavailable)
      return
    }
    if (r.nodeRole === 'review') await this.reviewNode(r.id)
    else await this.produce(r, feedback)
  }
  private async barrier(all: Promise<void>[]) {
    const results = await Promise.allSettled(all)
    const error = results.find((s) => s.status === 'rejected')
    if (error) throw error.reason
  }
  private async schedule() {
    const done = new Map<string, Promise<void>>()
    const visit = (id: string): Promise<void> => {
      const existing = done.get(id)
      if (existing) return existing
      const r = this.team.roles[id]
      const work = Promise.all(this.parents(id).map(visit)).then(() => this.visitRole(r))
      done.set(id, work)
      return work
    }
    const authors = this.competitors
    const producers = this.roles.filter((r) => r.nodeRole !== 'review')
    const early = this.roles.filter(
      (r) => r.nodeRole === 'review' && ![...checkTargets, ...finalTargets].includes(port(r)),
    )
    const all = producers.map((r) => visit(r.id))
    if (!this.node('Retry')?.config.limit) all.push(...early.map((r) => visit(r.id)))
    if (this.competition) {
      for (const id of authors) all.push(visit(id).then(() => this.assemble(id, [id])))
    } else if (authors.length) {
      all.push(Promise.all(authors.map(visit)).then(() => this.assemble('combined', authors)))
    }
    await this.barrier(all)
    if (this.node('Retry')?.config.limit) {
      await this.repair()
      await this.barrier(early.map((r) => this.visitRole(r)))
    }
  }
  override async start() {
    assertCanvas(this.store, this.run, policy())
    await this.initialize()
    assertCanvas(this.store, this.latest, policy())
    await verifyResources(this.run, this.store)
    this.record(this.node('Input').id, 'completed', '요청 고정', this.run.graphHash)
    this.record(this.node('Workspace').id, 'completed', '선택한 기준본', this.run.input.expectedHash)
    const trigger = this.run.input.automation
    if (trigger)
      this.record('trigger', 'completed', trigger.source + ' · ' + trigger.scheduledAt, hashBody(trigger))
    for (const n of this.graph.nodes.filter((n) => ['Settings', 'Human'].includes(n.kind)))
      this.record(
        n.id,
        'completed',
        n.kind === 'Human' ? '답변 확인' : '설정 고정',
        hashBody([n.config, this.run.input.answers?.[n.id]]),
      )
    for (const f of this.graph.fragments ?? [])
      this.record('subflow', 'completed', f.name + ' v' + f.version, f.digest)
    if (this.node('Retry') && !this.node('Retry').config.limit)
      this.record(this.node('Retry').id, 'skipped', '자동 수정 꺼짐')
    const watch = monitor(this.run.input.dir, pathsFor(this.run.input))
    try {
      await this.gate(this.roles.map((r) => r.id))
      await this.schedule()
    } finally {
      if (watch.stop() && !this.signal.aborted) this.step('workspace_changed', { watchedChanges: true })
    }
    this.signal.throwIfAborted()
    ensure(!this.rejectedJob, 'JOB_UNKNOWN')
    const t = this.team
    t.canProceed = false
    const missing = this.roles.find(
      (r) =>
        !author(r) &&
        r.reason !== 'BRANCH_NOT_SELECTED' &&
        !(this.competition && r.nodeRole === 'plan') &&
        r.state !== 'completed' &&
        r.required !== false &&
        !checkTargets.includes(port(r)) &&
        !finalTargets.includes(port(r)),
    )
    if (this.graph.scope === 'read_only') {
      const none = !this.roles.some((r) => r.state === 'completed')
      const summary = this.roles.map((r) => r.id + ' · ' + (r.summary ?? r.reason ?? r.state)).join('\n\n')
      this.step('graph_report', {
        state: missing || none ? 'stopped' : 'report_ready',
        reason: missing?.reason ?? (none ? 'NO_SELECTED_BRANCH' : this.reason(true)),
        summary,
      })
      return
    }
    const passed = t.candidates.filter((c) => c.state === 'passed')
    const join = this.node('Check').config.join
    const min =
      join === 'all_succeeded' && this.competition
        ? Math.max(
            t.minSuccess,
            this.competitors.filter((id) => t.roles[id].reason !== 'BRANCH_NOT_SELECTED').length,
          )
        : t.minSuccess
    if (missing || passed.length < min) {
      const failure = t.candidates.find((c) => c.state === 'failed')
      if (failure?.check.status === 'failed' && !this.competition) {
        const { candidate: files } = this.readCandidate(failure)
        await this.reviewAll(
          this.roles.filter(
            (r) =>
              r.nodeRole === 'review' &&
              checkTargets.includes(port(r)) &&
              guardFor(this.run, r.id)?.port === 'checks',
          ),
          { check: failure.check, files, patch: failure.patch },
        )
      }
      this.step('graph_stopped', {
        state: 'stopped',
        reason: missing?.reason ?? failure?.reason ?? 'MIN_SUCCESS_NOT_MET',
        check: failure?.check ?? { status: 'unverified' },
      })
      return
    }
    if (this.competition && t.winner) {
      const winner = passed.find((c) => c.id === t.winner)
      ensure(winner, 'WINNER_MISSING')
      await this.prepare(winner, winner.groups.map((g) => g.id).sort(), false)
      return
    }
    if (this.competition) {
      this.step('choose_winner', { state: 'waiting_selection' })
      return
    }
    await this.prepare(passed[0], passed[0].groups.map((g) => g.id).sort(), false)
  }
  override async prepare(candidate: Candidate, groups: string[], full: boolean) {
    assertCanvas(this.store, this.latest, policy())
    await verifyResources(this.run, this.store)
    if (!this.svc.canvas) {
      for (const v of this.team.reviews) {
        if (v.verdict !== 'approved') continue
        const r = this.team.roles[v.roleId]
        const fresh = await binding(this.run.input, r, !!this.svc.model, this.store)
        ensure(
          fresh.route.identity === r.identity && fresh.resources.fingerprint === r.resourceHash,
          'RESOURCE_CHANGED',
        )
      }
    }
    if (!this.svc.canvas)
      await this.gate(
        this.roles
          .filter((r) => r.nodeRole === 'review' && [...checkTargets, ...finalTargets].includes(port(r)))
          .map((r) => r.id),
      )
    await super.prepare(candidate, groups, full)
  }
  protected override async finishSelection(
    selectedRun: Run,
    files: TextFile[],
    check: Check,
    patch: string,
    selection: string,
    full: boolean,
  ) {
    const t = this.team
    this.record(this.node('Check').id, 'completed', '후보 선택 · ' + t.selected, selection)
    const reviewers = this.roles.filter((r) => r.nodeRole === 'review')
    const afterChecks = reviewers.filter((r) => checkTargets.includes(port(r)))
    const afterMerge = reviewers.filter((r) => finalTargets.includes(port(r)))
    await this.reviewAll(afterChecks, { files, check, patch })
    ensure(!this.rejectedJob, 'JOB_UNKNOWN')
    const reason = this.reason(false)
    if (this.graph.scope === 'proposal_only') {
      this.step('proposal_ready', { state: 'proposal_ready', reason })
      return
    }
    if (reason) {
      this.step('review_blocked', { state: 'review_blocked', reason })
      return
    }
    this.svc.registry()
    this.record('workspace.prepare', 'running', '현재 저장본과 후보 병합', selection)
    await prepareReview(
      this.store,
      selectedRun,
      full,
      this.signal,
      (key, p, s) => this.allow('final', key, p, s),
      async (final, report, finalPatch) => {
        if (this.node('Check').config.redGreen) {
          ensure(
            this.tests.every(
              (p) => files.find((f) => f.path === p)?.content === final.find((f) => f.path === p)?.content,
            ) &&
              report.status === 'passed' &&
              report.candidate?.some(
                (x) => x.id === this.node('Check').config.testId && x.status === 'passed',
              ),
            'RED_GREEN_INVALIDATED',
          )
        }
        this.record('workspace.prepare', 'completed', '승인 전 최종본', hashBody(final))
        this.record('check.final', 'completed', report.status, hashBody(report))
        this.live.check(['host'], report, '최종 검사')
        const selectedReviewers = afterMerge.filter((r) => this.selected(r, this.latest.check))
        const recipients = selectedReviewers.filter((r) => r.identity).map((r) => r.provider)
        if (recipients.length && suiteHash(files, this.tests) !== suiteHash(final, this.tests)) {
          const extra = await diffTrees(files, final, this.folder())
          await this.allow(
            'review',
            hashBody([final, report, selection, recipients]),
            '추가 변경을 포함한 검토 자료를 ' + recipients.join(', ') + '에 전송합니다.\n' + extra,
            true,
          )
        }
        await this.reviewAll(selectedReviewers, { files: final, check: report, patch: finalPatch }, true)
        this.signal.throwIfAborted()
        ensure(!this.rejectedJob, 'JOB_UNKNOWN')
        await verifyResources(this.run, this.store)
        assertCanvas(this.store, this.latest, policy())
        const current = this.latest
        t.reviewTarget = canvasEvidence({ ...current, team: t }, final, report)
        this.step('graph_review_bound')
        return {
          reason: this.reason(true),
          verdictHash: hashBody([selection, t.reviewTarget, t.reviews, final]),
        }
      },
    )
  }
}

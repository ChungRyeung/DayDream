import { basename } from 'node:path'
import { looksSecret, view, roleId, type Check, type Run } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import { readPrepared, sensitivePath } from './review.ts'
import { RemoteScope, label } from './remote-scope.ts'
import type { BotService } from './bots.ts'
import { isAllowedLocalModel } from './provider-policy.ts'

const text = (s?: string) => (s ? label(s) : undefined)
const diff = (s?: string) => (s && !looksSecret(s) ? s : undefined)
const mobileActions = [
  'cancel',
  'proceed',
  'approve',
  'reject',
  'withdraw',
  'prepare',
  'retry',
  'comment',
  'decide',
  'undo',
  'recover',
]
function check(c: Check) {
  const cases = (list?: Check['base']) =>
    list?.map((t) => ({ id: label(t.id), status: t.status, cause: text(t.cause) }))
  return {
    status: c.status,
    reason: text(c.reason),
    base: cases(c.base),
    candidate: cases(c.candidate),
    redGreen: c.redGreen?.map((t) => ({ step: label(t.step), status: t.status, reason: text(t.reason) })),
    fixed: c.fixed?.map(label),
    regressions: c.regressions?.map(label),
  }
}
export function profiles(r: Run) {
  const list = new Map<string, { id: string; provider: string; model?: string }>()
  for (const role of Object.values(r.team?.roles ?? {})) {
    if (
      !role.identity ||
      !isAllowedLocalModel(role.provider, role.model) ||
      (role.model && role.model !== label(role.model))
    )
      continue
    const id = hashBody([role.provider, role.model, role.identity])
    list.set(id, { id, provider: role.provider, model: role.model })
  }
  return [...list.values()]
}
// A team retry may replace exactly one role. Every other participant,
// including optional reviewers, must already be local. A canvas retry cannot
// change the saved assignment at all.
function localTeam(r: Run, replacing?: string) {
  const roles = Object.values(r.team?.roles ?? {})
  return (
    roles.length > 0 &&
    roles.every((role) => role.id === replacing || isAllowedLocalModel(role.provider, role.model)) &&
    Object.entries(r.input.team?.roles ?? {}).every(
      ([id, role]) => id === replacing || isAllowedLocalModel(role.provider, role.model),
    ) &&
    (r.input.graph?.nodes ?? []).every(
      (n) => n.kind !== 'Agent' || isAllowedLocalModel(n.config.provider, n.config.model),
    )
  )
}
export function retryable(r: Run, id: string) {
  const t = r.team?.roles[id]
  if (!t || (t.questionId && !(Date.parse(t.questionExpiresAt ?? '') > Date.now()))) return false
  if (r.input.graph) return !!t.identity && t.reason !== 'BRANCH_NOT_SELECTED' && localTeam(r)
  return roleId.safeParse(id).success && localTeam(r, id)
}
export function controls(scope: RemoteScope, r: Run) {
  const pcOnly: string[] = []
  const actions = new Set(view(r).allowedActions.filter((a) => mobileActions.includes(a)))
  if (r.state === 'waiting_hook_approval') pcOnly.push('저장소 훅은 PC에서 확인하세요.')
  if (r.state === 'waiting_handoff' || r.state === 'paused')
    pcOnly.push('직접 조작과 재개는 PC에서 처리하세요.')
  if (r.state === 'waiting_tool_approval' && r.tool?.sensitive)
    pcOnly.push('테스트 또는 실행 설정 변경은 PC에서 확인하세요.')
  if (r.state === 'waiting_tool_approval' && r.tool && Date.parse(r.tool.expiresAt) <= Date.now())
    actions.delete('decide')
  if (
    r.route?.provider !== 'openai-api' &&
    r.questionId &&
    r.hostSessionId &&
    Date.parse(r.questionExpiresAt ?? '') > Date.now() &&
    scope.engine.sessions.get(r.hostSessionId).head === r.id &&
    !r.collected &&
    !['queued', 'running', 'cancelling', 'paused', 'preparing'].includes(r.state)
  ) {
    actions.add('answer')
    actions.delete('prepare')
  }
  if (
    r.input.graph &&
    [
      'stopped',
      'failed',
      'report_ready',
      'waiting_selection',
      'review_blocked',
      'waiting_approval',
      'proposal_ready',
    ].includes(r.state)
  ) {
    if (r.input.automation?.botId)
      pcOnly.push('봇의 지침과 규칙을 유지하려면 PC 개인 봇에서 해당 규칙을 다시 실행하세요.')
    else if (scope.published(r)) actions.add('retry')
    else if (!localTeam(r) && Object.values(r.team?.roles ?? {}).some((t) => t.questionId))
      pcOnly.push('외부 모델이 포함된 워크플로우의 질문에는 PC에서 답변하세요.')
    else if (Object.values(r.team?.roles ?? {}).some((t) => t.questionId))
      pcOnly.push('이 실행과 같은 워크플로우 버전을 PC에서 게시해야 답변을 보낼 수 있습니다.')
  }
  if (r.collected || r.receiptId) for (const a of ['prepare', 'retry', 'comment', 'answer']) actions.delete(a)
  const restrict = (action: string, condition: boolean) => {
    if (condition && actions.delete(action)) {
      const reason = '모델을 호출하는 원격 작업은 검증된 로컬 모델만 사용할 수 있습니다.'
      if (!pcOnly.includes(reason)) pcOnly.push(reason)
    }
  }
  restrict('answer', !isAllowedLocalModel(r.route?.provider, r.route?.model))
  if (r.team) {
    restrict('retry', !profiles(r).length || !Object.keys(r.team.roles).some((id) => retryable(r, id)))
    const local = localTeam(r)
    // These wake a running job on its original async context. A PC job
    // cannot acquire local inference guarantees halfway through a turn.
    restrict('proceed', !local || !r.input.localInference)
    restrict('decide', !local || !r.input.localInference)
    // A fresh candidate selection can run the review agents again.
    restrict(
      'prepare',
      !local &&
        Object.values(r.team.roles).some(
          (role) => role.nodeRole === 'review' || ['review', 'coverage'].includes(role.id),
        ),
    )
  }
  if (r.review && r.state === 'waiting_approval') {
    const existing = r.review.existing.length || r.review.acceptExisting
    const tests = r.review.changed.some((p) => sensitivePath(p) || r.input.tests.includes(p))
    if (existing || tests) {
      actions.delete('approve')
      if (existing) pcOnly.push('기존 검사 실패를 유지하는 적용은 PC에서 결정하세요.')
      if (tests) pcOnly.push('변경된 테스트와 실행 설정의 타당성은 PC에서 검토하세요.')
    }
    if (Date.parse(r.review.expiresAt) <= Date.now())
      pcOnly.push('승인 시간이 지났습니다. 최종본을 다시 준비하세요.')
  }
  if (r.state === 'recovery_required')
    pcOnly.push('직접 수정한 파일은 보존합니다. 충돌 유지와 잠금 해제는 PC에서 확인하세요.')
  return { allowedActions: [...actions], pcOnly }
}
export function summary(scope: RemoteScope, device: string, epoch: string, r: Run) {
  const { allowedActions } = controls(scope, r)
  const generation = r.review?.generation ?? r.generation ?? 0
  const cursor = hashBody([
    device,
    epoch,
    r.id,
    r.latestCursor,
    r.stateVersion,
    generation,
    r.review?.reviewHash,
    allowedActions,
  ])
  return {
    id: r.id,
    cursor,
    title: label(r.input.goal).slice(0, 160),
    project: label(basename(r.input.dir)),
    createdAt: r.createdAt,
    state: r.state,
    stateVersion: r.stateVersion,
    phase: label(r.phase),
    postTest: r.postTest,
    recipe: r.input.recipe,
    scope: r.input.scope,
    allowedActions,
    generation,
    provider: r.route?.provider,
    model: text(r.actualModel ?? r.route?.model),
    reason: text(r.reason),
    needsResponse:
      (r.state === 'applied' && !!r.postTest && !['running', 'passed'].includes(r.postTest)) ||
      [
        'waiting_approval',
        'waiting_selection',
        'waiting_tool_approval',
        'waiting_hook_approval',
        'review_blocked',
        'recovery_required',
        'waiting_handoff',
      ].includes(r.state) ||
      allowedActions.includes('answer') ||
      (!r.collected &&
        r.state === 'stopped' &&
        ((!!r.questionId && Date.parse(r.questionExpiresAt ?? '') > Date.now()) ||
          Object.values(r.team?.roles ?? {}).some(
            (t) => !!t.questionId && Date.parse(t.questionExpiresAt ?? '') > Date.now(),
          ))) ||
      !!(allowedActions.includes('retry') && Object.values(r.team?.roles ?? {}).some((t) => t.questionId)),
  }
}
export function snapshot(scope: RemoteScope, device: string, bots: ReturnType<BotService['mobileList']>) {
  const a = scope.access()
  const runs = Object.keys(a.runs)
    .map((id) => scope.store.get(id))
    .filter((run) => scope.ordinary(run, a))
    .map((run) => summary(scope, device, a.epoch, run))
    .sort((x, y) => y.createdAt.localeCompare(x.createdAt))
  const flows = scope.flows(a)
  const cursor = hashBody([device, a.epoch, runs.map((r) => r.cursor), flows, bots])
  return { cursor, flows, runs, bots }
}
export async function observation(scope: RemoteScope, id: string) {
  const writer = scope.engine.writer
  const { receipt, actual, observation } = await writer.observe(id)
  const j = writer.journal(id)
  const rows = actual.map((f, i) => {
    const op = j.operations[i]
    const planned = f.plannedEffect
    const restored =
      !!op.restored ||
      (planned && op.intent?.direction !== 'apply') ||
      !!j.groups.find((g) => g.id === op.group)?.restored
    const applied = !!op.applied || (planned && op.intent?.direction === 'apply')
    const matches = f.matches || planned
    return {
      path: f.path,
      group: f.group,
      matches,
      restored,
      before: op.before.content === null ? '없음' : sha(op.before.content),
      planned: op.content === null ? '삭제' : sha(op.content),
      current:
        restored && matches
          ? '이전 상태'
          : matches
            ? applied
              ? '교체 확인'
              : '교체 전'
            : '직접 변경 또는 확인 불가',
      restorable:
        matches && !restored && applied && (receipt.state !== 'partial' || j.selected.includes(op.group)),
    }
  })
  const blocked = new Set(rows.filter((f) => !f.matches).map((f) => f.group))
  for (const row of rows) if (blocked.has(row.group)) row.restorable = false
  return {
    id,
    version: receipt.version,
    state: receipt.state,
    postTest: receipt.postTest,
    postInput: receipt.postEvidence?.input,
    observation,
    locked: ['partial', 'preparing', 'pending', 'undoing'].includes(receipt.state),
    actual: rows,
  }
}
export async function detail(scope: RemoteScope, device: string, r: Run) {
  const { store } = scope
  const base = summary(scope, device, scope.access().epoch, r)
  const { pcOnly } = controls(scope, r)
  const review = r.review
  const tool = r.state === 'waiting_tool_approval' ? r.tool : undefined
  const receipt = r.receiptId ? await observation(scope, r.receiptId) : undefined
  let patch: string | undefined
  if (tool) patch = tool.reviewPatch
  else if (review && !r.collected) patch = readPrepared(store, r).patch
  else if (r.patchHash && !r.collected) patch = store.patch(r.id)
  if (patch && !diff(patch)) pcOnly.push('민감한 내용이 포함된 변경은 PC에서 검토하세요.')
  return {
    ...base,
    summary: text(r.summary),
    question: text(r.question),
    questionId: r.questionId,
    questionExpiresAt: r.questionExpiresAt,
    changed: r.changed,
    patch: diff(patch),
    check: check(r.check),
    winner: r.team?.winner,
    roles: Object.values(r.team?.roles ?? {}).map((t) => ({
      id: t.id,
      retryable: base.allowedActions.includes('retry') && retryable(r, t.id),
      attemptId: t.attemptId,
      state: t.state,
      provider: t.provider,
      model: text(t.model),
      summary: text(t.summary),
      reason: text(t.reason),
      question: text(t.question),
      questionId: t.questionId,
      questionExpiresAt: t.questionExpiresAt,
      patch: diff(t.patch),
      patchHash: t.patchHash,
    })),
    profiles: profiles(r),
    candidates: (r.team?.candidates ?? []).map((c) => ({
      id: c.id,
      state: c.state,
      patch: diff(c.patch) ?? '',
      check: check(c.check),
      groups: c.groups.map(({ id, paths, required }) => ({ id, paths, required })),
      reason: text(c.reason),
    })),
    reviews: (r.team?.reviews ?? []).map((t) => ({
      roleId: t.roleId,
      summary: label(t.summary),
      verdict: t.verdict,
    })),
    review: review
      ? {
          reviewHash: review.reviewHash,
          generation: review.generation,
          expiresAt: review.expiresAt,
          changed: review.changed,
          check: check(review.check),
          oursDiffersFromBase: review.oursDiffersFromBase,
        }
      : undefined,
    tool: tool
      ? {
          stage: tool.stage,
          command: tool.command.map((c) => (c === process.execPath ? 'node' : label(c))),
          fingerprint: tool.fingerprint,
          expiresAt: tool.expiresAt,
          sensitive: !!tool.sensitive || !!(patch && !diff(patch)),
        }
      : undefined,
    rejection:
      r.state === 'reject_pending' && r.rejection
        ? { id: r.rejection.id, deadline: r.rejection.deadline }
        : undefined,
    trace: r.trace?.map((t) => ({ id: t.id, state: t.state, at: t.at })),
    pcOnly,
    receipt,
  }
}

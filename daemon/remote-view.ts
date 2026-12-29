import {m8,nodeRuntime} from './rust-host.ts'
import {mobileRule} from './rust-remote.ts'
import { isPaid,toolAccess } from '../shared/contracts.ts'
import { basename } from 'node:path'
import { looksSecret, view, roleId, type Candidate, type Check, type Run } from '../shared/contracts.ts'
import { previewSelection } from './candidate-selection.ts'
import { hashBody, sha } from '../shared/local.ts'
import { policy, readPrepared, sensitivePath } from './review.ts'
import { hasOfflineRunner } from './checks.ts'
import { testRunner } from '../web/graph.js'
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
  if(r.team?.instructionHash||Object.values(r.team?.roles??{}).some(x=>x.localSteps))return false
  if (!t || (t.questionId && !(Date.parse(t.questionExpiresAt ?? '') > Date.now()))) return false
  if (r.input.graph) return !!t.identity && t.reason !== 'BRANCH_NOT_SELECTED' && localTeam(r)
  return roleId.safeParse(id).success && localTeam(r, id)
}
// Only a published local workflow started on mobile or with PC handoff may
// wake a waiting role. Sharing status later never adds this permission.
export function mobileHumanQuestions(scope: RemoteScope, r: Run) {
  const { graph, flowId, flowVersion, localInference, automation } = r.input
  if (!graph || !flowId || !flowVersion || !localInference || automation || !r.team ||
      !waitingForHuman(r) || !localTeam(r) || r.collected || r.receiptId || r.paused ||
      scope.access().runs[r.id]?.flow !== flowId+'/'+flowVersion || !scope.published(r)) return []
  return graph.nodes.flatMap(n => {
    if (n.kind !== 'Human' || !n.config.duringRun) return []
    const q = r.team?.human?.[n.id]
    const choices = n.config.choices ?? []
    if (!q || q.answer || !(Date.parse(q.expiresAt) > Date.now()) ||
        choices.some(v => label(v)!==v) || !n.config.question ||
        label(n.config.question)!==n.config.question) return []
    return [{node:n.id,questionId:q.questionId,question:label(n.config.question),choices,expiresAt:q.expiresAt,
      recipients:graph.edges.filter(e=>e.from===n.id+'.answer').map(e=>label(e.to.split('.')[0]))}]
  })
}
const controlNotes:Record<string,string>={
  human:'이 캔버스의 질문은 PC에서 답변하세요.',
  hook:'저장소 훅은 PC에서 확인하세요.',
  direct:'직접 조작과 재개는 PC에서 처리하세요.',
  paid:'유료 API 전송 본문과 비용은 PC에서 확인하고 승인하세요.',
  recipient:'최종본 전달 범위와 수신자는 PC에서 승인하세요.',
  sensitive:'테스트 또는 실행 설정 변경은 PC에서 확인하세요.',
  bot:'봇의 지침과 규칙을 유지하려면 PC 개인 봇에서 해당 규칙을 다시 실행하세요.',
  cloud:'외부 모델이 포함된 워크플로우의 질문에는 PC에서 답변하세요.',
  publish:'이 실행과 같은 워크플로우 버전을 PC에서 게시해야 답변을 보낼 수 있습니다.',
  instructions:'공통 지시와 수신자를 PC에서 다시 검토하세요.',
  steps:'추가 도구 호출과 중간 검사가 포함된 역할은 PC에서 재실행하세요.',
  local:'모델을 호출하는 원격 작업은 검증된 로컬 모델만 사용할 수 있습니다.',
  check:'PC 격리 환경에서 전부 통과한 일반 코드 수정만 휴대폰에서 적용할 수 있습니다.',
  existing:'기존 검사 실패를 유지하는 적용은 PC에서 결정하세요.',
  tests:'변경된 테스트와 실행 설정의 타당성은 PC에서 검토하세요.',
  expired:'승인 시간이 지났습니다. 최종본을 다시 준비하세요.',
  recovery:'직접 수정한 파일은 보존합니다. 충돌 유지와 잠금 해제는 PC에서 확인하세요.',
}
function rustControls(scope:RemoteScope,r:Run){
  const roles=Object.values(r.team?.roles??{})
  const review=r.state==='waiting_approval'?r.review:undefined
  const session=!!r.hostSessionId && !isPaid(r.route?.provider) && !!r.questionId &&
    !r.collected && Date.parse(r.questionExpiresAt??'')>Date.now() &&
    scope.engine.sessions.get(r.hostSessionId).head===r.id
  const check=!!review && r.input.tests.some(p=>testRunner(p)!=='node') && (
    !review.isolatedPcCheck||review.isolatedPcCheck!==testRunner(r.input.tests[0])||
    r.check.status!=='passed'||review.check.status!=='passed'||
    !hasOfflineRunner(r.input.tests)||review.policyHash!==policy())
  // Keep volatile facts local to this call. The host receives enum values and
  // current answers to predicates, never code, paths, roles or identities.
  const result=mobileRule<{actions:string[];notes:string[]}>('controls',{
    pc:view(r).allowedActions,state:r.state,human:mobileHumanQuestions(scope,r).length>0,
    waitingHuman:waitingForHuman(r),tool:toolAccess(r,'mobile').reason??'',
    reviewTool:r.tool?.stage==='review',
    toolExpired:r.state==='waiting_tool_approval'&&!!r.tool&&!(Date.parse(r.tool.expiresAt)>Date.now()),
    answer:session,localAnswer:isAllowedLocalModel(r.route?.provider,r.route?.model),
    canvas:!!r.input.graph,bot:!!r.input.automation?.botId,published:!!r.input.graph&&scope.published(r),
    local:localTeam(r),question:roles.some(t=>!!t.questionId),instructions:!!r.team?.instructionHash,
    steps:roles.some(t=>!!t.localSteps),closed:!!(r.collected||r.receiptId),
    team:!!r.team,canRetry:!!r.team && profiles(r).length>0 && Object.keys(r.team.roles).some(key=>retryable(r,key)),
    localRun:!!r.input.localInference,reviewers:roles.some(t=>t.nodeRole==='review'||['review','coverage'].includes(t.id)),
    check,existing:!!(review?.existing.length||review?.acceptExisting),
    tests:!!review&&review.changed.some(p=>sensitivePath(p)||r.input.tests.includes(p)),
    expired:!!review&&!(Date.parse(review.expiresAt)>Date.now()),
  })
  return {allowedActions:[...result.actions],pcOnly:result.notes.map(k=>controlNotes[k])}
}
export function controls(scope: RemoteScope, r: Run) {
  if(m8)return rustControls(scope,r)
  const pcOnly: string[] = []
  const actions = new Set(view(r).allowedActions.filter((a) => mobileActions.includes(a)))
  if (mobileHumanQuestions(scope,r).length) actions.add('human')
  else if (waitingForHuman(r)) pcOnly.push('이 캔버스의 질문은 PC에서 답변하세요.')
  if (r.state === 'waiting_hook_approval') pcOnly.push('저장소 훅은 PC에서 확인하세요.')
  if (r.state === 'waiting_handoff' || r.state === 'paused')
    pcOnly.push('직접 조작과 재개는 PC에서 처리하세요.')
  const access=toolAccess(r,'mobile')
  if(access.reason==='paid_pc')pcOnly.push('유료 API 전송 본문과 비용은 PC에서 확인하고 승인하세요.')
  if(access.reason==='sensitive_pc')pcOnly.push(r.tool?.stage==='review'?'최종본 전달 범위와 수신자는 PC에서 승인하세요.':'테스트 또는 실행 설정 변경은 PC에서 확인하세요.')
  if (r.state === 'waiting_tool_approval' && r.tool && Date.parse(r.tool.expiresAt) <= Date.now())
    actions.delete('decide')
  if (
    !isPaid(r.route?.provider) &&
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
  if (r.team?.instructionHash && actions.delete('retry')) pcOnly.push('공통 지시와 수신자를 PC에서 다시 검토하세요.')
  if (r.team?.instructionHash) actions.delete('comment')
  if(Object.values(r.team?.roles??{}).some(t=>t.localSteps)&&actions.delete('retry'))
    pcOnly.push('추가 도구 호출과 중간 검사가 포함된 역할은 PC에서 재실행하세요.')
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
    if (r.input.tests.some((p) => testRunner(p) !== 'node') &&
        (!r.review.isolatedPcCheck || r.review.isolatedPcCheck !== testRunner(r.input.tests[0]) ||
        r.check.status!=='passed' || r.review.check.status!=='passed' ||
        !hasOfflineRunner(r.input.tests) || r.review.policyHash!==policy())) {
      actions.delete('approve')
      pcOnly.push('PC 격리 환경에서 전부 통과한 일반 코드 수정만 휴대폰에서 적용할 수 있습니다.')
    }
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
function waitingForHuman(r: Run) {
  return (
    r.state === 'running' &&
    Object.values(r.team?.human ?? {}).some((x) => !x.answer && Date.parse(x.expiresAt) > Date.now())
  )
}
import {quietReport} from './bot-state.ts'
// Only expose counts attached to this shared run. Never query the account,
// terminal, global usage ledger or prior runs, even when an attempt is reused.
function roleTokens(role: { usage?: unknown; provider?: string; sourceAttempt?: string;attemptUsage?:import('../shared/contracts.ts').UsageTotal }) {
  const total=role.attemptUsage
  if(total&&!role.sourceAttempt){
    if(total.input_tokens==null||total.output_tokens==null)return
    return total.input_tokens+total.output_tokens
  }
  if (role.sourceAttempt || !role.usage || typeof role.usage !== 'object') return
  const u = role.usage as Record<string, unknown>
  const counts = [u.input_tokens, u.output_tokens]
  if ((role.provider === 'claude' || role.provider === 'anthropic-api') && u.cacheBasis !== 'input-detail')
    counts.push(u.cached_input_tokens ?? 0, u.cache_write_tokens ?? 0)
  let sum = 0
  for (const value of counts) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return
    sum += value
  }
  if (Number.isSafeInteger(sum)) return sum
}
export function sharedUsage(r: Run) {
  const roles = Object.values(r.team?.roles ?? {})
  const active = roles.length ? roles.filter(t => !t.sourceAttempt && t.state !== 'skipped')
    : [{ usage: r.usage, provider: r.route?.provider }]
  const known = active.map(roleTokens).filter((n): n is number => n !== undefined)
  const sum = known.reduce((a, b) => a + b, 0)
  return { count: active.length, known: known.length,
    tokens: known.length && Number.isSafeInteger(sum) ? sum : undefined }
}
function teamParents(r: Run, id: string) {
  const visible = new Set(Object.values(r.team?.roles ?? {}).map(t => t.id))
  return [...new Set((r.input.graph?.edges ?? []).filter(edge =>
    edge.to === id + '.plan' && edge.from.endsWith('.plan'))
    .map(edge => edge.from.slice(0, -5)).filter(from => visible.has(from) && from !== id))]
}
export function summary(scope: RemoteScope, device: string, epoch: string, r: Run) {
  const { allowedActions } = controls(scope, r)
  const generation = r.review?.generation ?? r.generation ?? 0
  const pcQuestions = r.state==='running' && r.team && !r.collected &&
    scope.access().runs[r.id]?.explicit && scope.ordinary(r,scope.access())
    ? scope.engine.slots.get(r.id)?.team?.live.pendingForPC() ?? [] : []
  const pcKeys=pcQuestions.map(q=>q.key)
  const cursor = hashBody([
    device,
    epoch,
    r.id,
    r.latestCursor,
    r.stateVersion,
    generation,
    r.review?.reviewHash,
    allowedActions,
    pcKeys,
  ])
  return {
    id: r.id,
    cursor,
    title: label(r.input.goal).slice(0, 160),
    usage: sharedUsage(r),
    quiet:quietReport(r),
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
    ...(pcKeys.length ? {
      pcQuestions:pcKeys,pcDeadline:pcQuestions.map(q=>q.expiresAt).sort()[0],
    } : {}),
    needsResponse:
      /^(waiting_|recovery_required|review_blocked|stopped|failed|unknown|paused|reject_pending)/.test(r.state) ||
      pcKeys.length>0 ||
      waitingForHuman(r) ||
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
    reviewDeadline:r.state==='waiting_approval'?r.review?.expiresAt:undefined,
    deadlines:[...Object.values(r.team?.human??{}).flatMap(h=>!h.answer?[h.expiresAt]:[]),
      ...Object.values(r.team?.roles??{}).flatMap(t=>t.questionId&&t.questionExpiresAt?[t.questionExpiresAt]:[]),
      ...(r.questionId&&r.questionExpiresAt?[r.questionExpiresAt]:[])].filter(t=>Date.parse(t)>Date.now()).sort(),
  }
}
export function snapshot(scope: RemoteScope, device: string, bots: ReturnType<BotService['mobileList']>) {
  const a = scope.access()
  const runs = Object.keys(a.runs)
    .map((id) => scope.store.get(id))
    .filter((run) => scope.ordinary(run, a))
    .map((run) => summary(scope, device, a.epoch, run))
    .sort((x, y) => Number(y.state==='recovery_required')-Number(x.state==='recovery_required')||
      y.createdAt.localeCompare(x.createdAt))
  const inbox=new Set(runs.filter(r=>r.needsResponse).map(r=>r.id))
  // The bot list and detail report all its pending items. Only the combined
  // inbox subtracts actions that already have a visible run card.
  const summaries=bots.map(({linkedAttention,...b})=>({...b,
    inboxPending:Math.max(0,b.pending-(linkedAttention??[]).filter(id=>inbox.has(id)).length)}))
  const flows = scope.flows(a)
  const cursor = hashBody([device, a.epoch, runs.map((r) => r.cursor), flows, summaries])
  return { cursor, flows, runs, bots:summaries }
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
      blockedBy:restored?'':receipt.backupExpiredAt?'expired':!matches?'conflict':!applied?'unwritten':
        receipt.state==='partial'&&!j.selected.includes(op.group)?'outside':
        !['applied','partially_undone','partial'].includes(receipt.state)?'unavailable':'',
      restorable:false,
    }
  })
  const blocked = new Set(rows.filter((f) => !f.matches).map((f) => f.group))
  for(const row of rows){
    if(!row.restored&&!row.blockedBy&&blocked.has(row.group))row.blockedBy='group'
    row.restorable=!row.restored&&!row.blockedBy
  }
  return {
    id,
    version: receipt.version,
    backupExpiredAt:receipt.backupExpiredAt,
    state: receipt.state,
    postTest: receipt.postTest,
    postInput: receipt.postEvidence?.input,
    observation,
    locked: ['partial', 'preparing', 'pending', 'undoing'].includes(receipt.state),
    actual: rows,
  }
}
function mobileCandidate(scope: RemoteScope, r: Run, c: Candidate, canPrepare: boolean) {
  const patch = diff(c.patch) ?? ''
  let groups = c.groups
  let selectable = false
  if (canPrepare && patch && c.state === 'passed' && (!r.team?.winner || r.team.winner === c.id)) {
    try {
      const preview = previewSelection(scope.store, r, {
        candidate: c.id, stateVersion: r.stateVersion, full: false, allGroups: true,
      })
      groups = preview.groups
      selectable = preview.selectionAllowed
    } catch {
      // An unavailable candidate must not make the whole run unreadable.
    }
  }
  const selected = r.team?.selected === c.id ? r.team.selectedGroups : undefined
  return {
    id: c.id, state: c.state, patch, selectable,
    check: check(c.check), reason: text(c.reason),
    groups: groups.map(({ id, paths, required, requires }) => ({
      id, paths, required, selected: selected?.includes(id) ?? true,
      requires: requires?.map(edge => edge.id),
    })),
  }
}
export async function detail(scope: RemoteScope, device: string, r: Run) {
  const { store } = scope
  const base = summary(scope, device, scope.access().epoch, r)
  const { pcOnly } = controls(scope, r)
  if (base.pcQuestions?.length)
    pcOnly.push('에이전트가 답변을 기다립니다. PC의 협업 흐름에서 질문과 수신자를 확인하고 답하세요.')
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
    human: base.allowedActions.includes('human') ? mobileHumanQuestions(scope,r) : [],
    question: text(r.question),
    questionId: r.questionId,
    questionExpiresAt: r.questionExpiresAt,
    changed: r.changed,
    patch: diff(patch),
    check: check(r.check),
    winner: r.team?.winner,
    roles: Object.values(r.team?.roles ?? {}).map((t) => ({
      id: t.id,
      parents: teamParents(r, t.id),
      reused: !!t.sourceAttempt,
      tokens: roleTokens(t),
      retryable: base.allowedActions.includes('retry') && retryable(r, t.id),
      attemptId: t.attemptId,
      state: t.state,
      provider: t.provider,
      model: text(t.model),
      summary: r.state==='running' && t.questionId ? undefined : text(t.summary),
      reason: text(t.reason),
      question: r.state==='running'?undefined:text(t.question),
      questionId: r.state==='running'?undefined:t.questionId,
      questionExpiresAt: r.state==='running'?undefined:t.questionExpiresAt,
      patch: diff(t.patch),
      patchHash: t.patchHash,
    })),
    profiles: profiles(r),
    candidates: (r.team?.candidates ?? []).map(c => mobileCandidate(scope,r,c,base.allowedActions.includes('prepare'))),
    reviews: (r.team?.reviews ?? []).map((t) => ({
      roleId: t.roleId,
      summary: label(t.summary),
      verdict: t.verdict,
    })),
    review: review
      ? {
          reviewHash: review.reviewHash,
          isolatedPcCheck: review.isolatedPcCheck,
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
          permission:text(tool.permission),
          recipients:tool.recipients?.map(t=>({role:label(t.role),provider:t.provider,model:text(t.model),
            attemptId:t.attemptId,scope:label(t.scope),target:text(t.target)})),
          argsHash:tool.argsHash,policyVersion:tool.policyVersion,
          command:
            tool.stage !== 'review' && r.input.tests.some((p) => testRunner(p) !== 'node')
              ? ['외부 검사기 · PC에서 확인']
              : tool.command.map((c) => (c === nodeRuntime() ? 'node' : label(c))),
          fingerprint: tool.fingerprint,
          expiresAt: tool.expiresAt,
          sensitive: !toolAccess(r,'mobile').allow || !!(patch && !diff(patch)),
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

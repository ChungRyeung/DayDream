const states = {
  needs_response: '내 응답 필요',
  waiting: '기다리는 중',
  queued: '대기 중',
  running: '실행 중',
  waiting_selection: '후보 선택',
  waiting_tool_approval: '실행 허용 요청',
  waiting_hook_approval: '훅 승인 필요',
  waiting_handoff: '직접 편집 중',
  waiting_approval: '최종 승인 필요',
  preparing: '검증 중',
  review_blocked: '검토 보류',
  paused: '일시정지',
  applying: '적용 중',
  applied: '적용 완료',
  partial: '부분 완료',
  partially_undone: '일부 되돌림',
  undone: '되돌림',
  recovery_required: '복구 필요',
  recovered_with_changes: '변경 유지',
  cancelled: '취소됨',
  cancelling: '취소 중',
  proposal_ready: '제안 완료',
  reject_pending: '반려 대기 중',
  rejected: '반려됨',
  stopped: '중지됨',
  superseded: '이전 버전',
  failed: '실패',
  unknown: '확인 필요',
  pending: '대기',
  blocked: '차단',
  change_requested: '수정 요청',
  changes_requested: '수정 요청',
  request_changes: '수정 요청',
  approve: '통과',
  approved: '승인 의견',
  BRANCH_NOT_SELECTED: '선택하지 않은 분기',
  RECHECK_REQUIRED: 'PC에서 다시 검토하세요.',
  UPSTREAM_FAILED: '선행 작업 중단',
  MIN_SUCCESS_NOT_MET: '통과한 후보 수가 부족합니다.',
  REVIEW_CHANGES_REQUESTED: '리뷰에서 수정을 요청했습니다.',
  pass: '통과',
  block: '차단',
  unreadable: '판독 실패',
  succeeded: '완료',
  success: '성공',
  completed: '완료',
  complete: '완료',
  ready: '준비 완료',
  reused: '재사용',
  skipped: '건너뜀',
  passed: '통과',
  unverified: '미검증',
  timed_out: '시간 초과',
  dispatching: '전송 중',
  needs_clarification: '답변 필요',
  snapshot: '사본 준비',
  submission_pending: '요청 전송',
  response_received: '응답 도착',
  patch_collected: '변경 수집',
  checking_base: '기준본 검사',
  checking_candidate: '후보 검사',
  check_permission: '검사 권한 확인',
  hook_permission: '훅 권한 확인',
  merging: '최종본 병합',
  waiting_local_model: '로컬 모델 대기',
  question: '질문 대기',
  checking: '검사 중',
  report_ready: '검토 완료',
  review_permission: '리뷰 전달 승인',
  done: '완료',
  team_snapshot: '협업 사본 준비',
  team_ready: '역할 배정 완료',
  final_ready: '최종본 검토 가능',
  candidate_selected: '후보 선택 완료',
  post_test_interrupted: '적용 후 검사 중단',
  post_test_running: '적용 후 검사 중',
  post_test_passed: '적용 후 검사 통과',
  post_test_failed: '적용 후 검사 실패',
  post_test_unverified: '적용 후 검사 미확인',
  flow_running: '노드 실행 중',
  flow_completed: '노드 실행 완료',
  flow_skipped: '노드 건너뜀',
  flow_failed: '노드 실패',
  graph_review_bound: '리뷰 결과 확인',
  graph_report: '검토 보고서 준비',
  graph_stopped: '워크플로우 중지',
  verification_blocked: '검증 보류',
  reply_received: '응답 수신',
  accepted: '접수 완료',
  candidate_blocked: '후보 확인 필요',
  checking_ours: '작업 폴더 검사',
  checking_final: '최종본 검사',
  decision_allow_once: '실행 허용됨',
  decision_deny: '실행 거부됨',
  choose_winner: '후보 선택 대기',
  rejection_withdrawn: '반려 철회 완료',
  backup_preparing: '백업 준비',
  write_intent: '파일 교체 준비',
  effect_confirmed: '파일 교체 확인',
  undo_accepted: '되돌리기 접수',
  recovery_preflight: '복원 가능 파일 확인 중',
  canvas_hook_permission: '훅 승인 필요',
}
const names = {
  input: '요청',
  workspace: '작업 폴더',
  choice: '사용자 답변',
  route: '조건 분기',
  fix: '구현',
  spec: '테스트 작성',
  check: '검사',
  apply: '원본 적용',
  A: '후보 A',
  B: '후보 B',
  plan: '계획',
  code: '구현',
  test: '테스트',
  review: '코드 리뷰',
  coverage: '테스트 리뷰',
  synthesis: '리뷰 종합',
  single: '단일 작업',
  combined: '통합 후보',
  'C+T': '구현 + 테스트',
  codex: 'Codex',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  'fix-and-test': '구현 + 테스트',
  'best-of-n': '후보 비교',
  'local-to-review': '로컬 검토',
  'plan-and-code': '계획 + 구현',
  canvas: '캔버스',
}
export const label = (value) => (Object.hasOwn(states, value) ? states[value] : value)
export const name = (value) => (Object.hasOwn(names, value) ? names[value] : value)
export const model = (profile) => [name(profile.provider), profile.model].filter(Boolean).join(' · ')
export function tone(state) {
  if (/fail|block|recover(y_required)?$|conflict|unknown|timeout|timed_out/.test(state)) return 'bad'
  if (/^(running|preparing|applying|dispatching|cancelling|queued)$/.test(state)) return 'live'
  if (/wait|reject_pending|pause|clarification|question|request/.test(state)) return 'ask'
  if (
    /^(pass|passed|applied|approved?|succeeded|success|ready|proposal_ready|report_ready|completed?|reused)$/.test(
      state,
    )
  )
    return 'ok'
  return 'muted'
}

export function pairingToken(input, origin) {
  try {
    const url = new URL(input)
    const token = new URLSearchParams(url.hash.slice(1)).get('pair')
    if (url.origin === origin && /^[-_a-zA-Z0-9]{43}$/.test(token)) return token
  } catch {
    /* Ignore text pasted in place of a QR link. */
  }
}

// The stream always delivers a complete authorized snapshot. Match the exact
// selected run revision in that snapshot before exposing its action controls.
export function matches(summary, detail) {
  return (
    !!summary &&
    !!detail &&
    typeof summary.cursor === 'string' &&
    !!summary.cursor &&
    Number.isInteger(summary.stateVersion) &&
    Number.isInteger(summary.generation) &&
    summary.id === detail.id &&
    summary.cursor === detail.cursor &&
    summary.state === detail.state &&
    summary.stateVersion === detail.stateVersion &&
    summary.generation === detail.generation
  )
}
export function matchesBot(summary, detail) {
  return (
    !!summary &&
    !!detail &&
    typeof summary.cursor === 'string' &&
    !!summary.cursor &&
    summary.id === detail.id &&
    summary.cursor === detail.cursor &&
    summary.paused === detail.paused
  )
}
// Server snapshots need not change when a wall-clock deadline elapses.
// Missing or invalid deadlines for time-limited decisions fail closed.
export function decisionDeadline(action, detail, ref) {
  switch (action) {
    case 'approve': return Date.parse(detail?.review?.expiresAt)
    case 'decide': return Date.parse(detail?.tool?.expiresAt)
    case 'withdraw': return Date.parse(detail?.rejection?.deadline)
    case 'answer': return Date.parse(detail?.questionExpiresAt)
    case 'human': return Date.parse(ref?.expiresAt)
    case 'retry': return ref?.questionId ? Date.parse(ref.questionExpiresAt) : Infinity
    case 'bot-retract': return Date.parse(ref?.question?.deadline)
    default: return Infinity
  }
}
export function permitted(s, action, ref) {
  if (!s.online || !s.session || !s.snapshot?.cursor || s.pending) return false
  if (!(Date.parse(s.session.device?.expiresAt) > Date.now()) ||
      !(decisionDeadline(action, s.detail, ref) > Date.now())) return false
  if (action === 'logout') return true
  if (action.startsWith('bot-')) {
    const summary = s.snapshot.bots?.find((bot) => bot.id === s.botId)
    if (!matchesBot(summary, s.bot) || !ref || !Number.isInteger(ref.version)) return false
    if (action === 'bot-toggle') return s.bot.rules.includes(ref) && (ref.enabled || !summary.paused)
    if (!s.bot.items.includes(ref) || !ref.question) return false
    if (ref.question.pcOnly && action==='bot-reply') return false
    if (action === 'bot-retract') return !!ref.question.decisionId && !!ref.question.deadline
    return (
      action === 'bot-reply' &&
      !summary.paused &&
      ref.status === 'needs_response' &&
      !ref.question.decisionId &&
      !ref.question.deadline
    )
  }
  if (action === 'run')
    return !!s.flow && s.snapshot.flows.some((f) =>
      f.id === s.flow.id && f.version === s.flow.version && f.publication === s.flow.publication)
  const summary = s.snapshot.runs.find((r) => r.id === s.runId)
  if ((summary?.state==='waiting_hook_approval'||s.detail?.state==='waiting_hook_approval') && action!=='cancel')
    return false
  if (action === 'human' && (!ref || !s.detail?.human?.includes(ref))) return false
  if (action === 'retry' && (!ref || !s.detail?.roles?.includes(ref) || ref.retryable === false)) return false
  if (action === 'approve' && (!s.detail.patch || !s.detail.review?.reviewHash ||
      s.detail.review.generation !== s.detail.generation)) return false
  return (
    matches(summary, s.detail) &&
    summary.allowedActions.includes(action) &&
    s.detail.allowedActions.includes(action)
  )
}

// One operation per group, including both sides of a move. Recovery is not
// selectable: its scope is fixed by the in-progress receipt on the PC.
export function undoGroups(receipt) {
  const eligible = new Map()
  for (const file of receipt.actual) {
    if (!file.restorable || file.restored || !file.group) continue
    if (!eligible.has(file.group)) eligible.set(file.group, { id:file.group, paths:[] })
    eligible.get(file.group).paths.push(file.path)
  }
  return [...eligible.values()]
}

export function groupSelection(groups, form) {
  const chosen = new Set(form.getAll('group'))
  for (const group of groups) if (group.required) chosen.add(group.id)
  const included = groups.filter(g => chosen.has(g.id))
  const excluded = groups.filter(g => !chosen.has(g.id))
  const dependencies = new Set(included.flatMap(g =>
    (g.requires ?? []).map(edge => typeof edge === 'string' ? edge : edge.id)))
  const missing = excluded.filter(g => dependencies.has(g.id))
  return {ids:included.map(g => g.id), excluded, missing}
}

function chosenIds(groups, form) {
  const {ids, missing} = groupSelection(groups, form)
  if (!ids.length) throw Error('한 묶음 이상 선택하세요.')
  if (missing.length) throw Error('함께 필요한 묶음도 선택하세요.')
  return ids
}

export function payload(action, r, form, ref) {
  const input = (key) => String(form.get(key) ?? '').trim()
  const required = (key) => {
    const value = input(key)
    if (!value) throw Error('필수 항목을 입력하세요.')
    return value
  }
  if (action === 'logout') return {}
  if (action === 'bot-toggle') return { version: ref.version, enabled: !ref.enabled }
  if (action === 'bot-reply') return { itemId: ref.id, version: ref.version, answer: required('answer') }
  if (action === 'bot-retract')
    return { itemId: ref.id, version: ref.version, decisionId: ref.question.decisionId }
  if (action === 'run')
    return {
      id: ref.id,
      version: ref.version,
      ...(ref.publication ? { publication: ref.publication } : {}),
      answers: Object.fromEntries(ref.questions.map((q, i) => [q.id, required('q' + i)])),
      allowSend: true,
    }
  const version = { stateVersion: r.stateVersion, cursor: r.cursor }
  switch (action) {
    case 'cancel':
    case 'proceed':
      return version
    case 'decide':
      return { ...version, fingerprint: r.tool.fingerprint, decision: ref }
    case 'prepare':
      if (ref?.groups?.length)
        return { ...version, candidate:ref.id, groupIds:chosenIds(ref.groups, form) }
      return ref ? { ...version, candidate: ref.id, allGroups: true } : version
    case 'approve':
      return {
        ...version,
        generation: r.generation,
        reviewHash: r.review.reviewHash,
        postTest: form.has('postTest'),
      }
    case 'reject':
      return { ...version, generation: r.generation }
    case 'withdraw':
      return { ...version, decisionId: r.rejection.id }
    case 'answer':
      return { ...version, questionId: r.questionId, answer: required('answer'), allowSend: true }
    case 'human': {
      const answer = required('answer')
      if (answer.length > 1024 || /[\x00-\x1f\x7f-\x9f]/.test(answer) ||
          (ref.choices.length && !ref.choices.includes(answer))) throw Error('허용된 한 줄 답변을 입력하세요.')
      return { ...version, node:ref.node, questionId:ref.questionId, answer, allowSend:true }
    }
    case 'retry':
      return {
        ...version,
        role: ref.id,
        profile: required('profile'),
        memo: ref.questionId ? required('memo') : input('memo') || undefined,
        answerId: ref.questionId,
      }
    case 'comment':
      return {
        ...version,
        role: ref.role.id,
        attemptId: ref.role.attemptId,
        patchHash: ref.role.patchHash,
        path: ref.path,
        side: ref.side,
        line: ref.line,
        text: required('text'),
      }
    case 'undo':
      return { ...version, version:r.receipt.version, observation:r.receipt.observation,
        groups:chosenIds(undoGroups(r.receipt), form) }
    case 'recover':
      return { ...version, version: r.receipt.version, observation: r.receipt.observation }
    default:
      throw Error('사용할 수 없는 동작입니다.')
  }
}

export const notices = {
  waiting: '내 응답이 필요합니다.',
  question: '개인 봇의 질문이 있습니다.',
  failed: '실행 또는 검사 결과를 확인하세요.',
  recovery: 'PC에서 복구가 필요합니다.',
  complete: '실행을 마쳤습니다.',
}
export function notificationView(snapshot) {
  return {
    bots: snapshot.bots?.map(({ id, pending, inboxPending, questions }) =>
      ({ id, pending:inboxPending??pending, questions })) ?? [],
    runs: snapshot.runs.filter(r=>!r.quiet||r.state!=='report_ready'||r.needsResponse).map(({ id, state, postTest, generation, needsResponse, pcQuestions }) => ({
      id,
      state,
      postTest,
      generation,
      needsResponse,
      ...(pcQuestions?.length ? {pcQuestions}:{}),
    })),
  }
}
export function topic(run) {
  if (run.state === 'recovery_required') return 'recovery'
  if (['failed', 'review_blocked', 'unknown'].includes(run.state)) return 'failed'
  if (run.state === 'applied' && run.postTest) {
    if (run.postTest === 'running') return
    if (run.postTest !== 'passed') return 'failed'
  }
  if (run.needsResponse) return 'waiting'
  if (['applied', 'report_ready', 'proposal_ready', 'undone', 'recovered_with_changes'].includes(run.state))
    return 'complete'
}

export function notificationChanges(previous, next) {
  // Only return generic categories to the notification layer. No task metadata
  // belongs in OS notifications or in persistent browser storage.
  if (!previous) return []
  const prior = new Map(previous.runs.map((r) => [r.id, r]))
  const changed = new Set()
  for (const r of next.runs) {
    const old = prior.get(r.id)
    const key = topic(r)
    if (key && (!old || key !== topic(old) || old.generation !== r.generation || old.state !== r.state ||
      r.pcQuestions?.some(k=>!old.pcQuestions?.includes(k))))
      changed.add(key)
  }
  const counts = new Map(previous.bots?.map((b) => [b.id, b.pending]))
  // Older hosts expose only a count. Never promote a hidden or unchanged
  // question to a new notification when another bot's state changes.
  const known = new Set(previous.bots?.flatMap((b) => b.questions ?? []))
  if (next.bots?.some((b) => b.questions?.some((q) => !known.has(q)))) changed.add('question')
  if (next.bots?.some((b) => !b.questions && b.pending > (counts.get(b.id) ?? 0))) changed.add('waiting')
  return [...changed]
}

export const e = (value) =>
  String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
export const compact = (value) => e(String(value ?? '').slice(0, 9))
export const clock = (value) =>
  value
    ? e(
        new Date(value).toLocaleString('ko-KR', {
          month: 'numeric',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }),
      )
    : '—'
export const stamp = (value) =>
  value ? e(new Date(value).toLocaleTimeString('ko-KR', { hour12: false })) : '—'
export const size = (n) =>
  n === undefined ? '—' : n >= 1024 ? (n / 1024).toFixed(1) + ' KiB' : Number(n) + ' B'
export const filename = (p) =>
  String(p ?? '')
    .split(/[\\/]/)
    .at(-1)
export const count = (value) => (value == null ? '미보고' : Number(value).toLocaleString('ko-KR'))
export const split = (value) =>
  String(value ?? '')
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean)
export const checked = (on) => (on ? ' checked' : '')
export const opt = (key, label, selected, off = false) =>
  `<option value="${e(key)}"${key === selected ? ' selected' : ''}${off ? ' disabled' : ''}>${e(label)}</option>`
export const providers = {
  codex: 'Codex',
  'openai-api': 'OpenAI API · 별도 과금',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  manual: '직접 편집',
  antigravity: 'Antigravity',
}
export const names = {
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
}
export const recipes = {
  'fix-and-test': '구현 + 테스트',
  'best-of-n': '후보 비교',
  'local-to-review': '읽기 전용 리뷰',
  'plan-and-code': '계획 + 구현',
  single: '단일 실행',
}
const labels = {
  held: '배정 보류',
  queued: '대기 중',
  running: '실행 중',
  waiting_selection: '후보 선택',
  waiting_tool_approval: '검사 허용 필요',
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
  reject_pending: '반려 보류 중',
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
  accepted: '수락됨',
  disabled: '비활성',
  executed: '실행됨',
  unobserved: '호출 미확인',
  requires_approval: '승인 필요',
  disabled_by_host: '호스트 비활성',
  native_unverified: '호출 미확인',
  timed_out: '시간 초과',
  timeout: '시간 초과',
  cancelled_late: '지연 결과 제외',
  dispatching: '전송 중',
  draft: '초안',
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
  decision_allow_once: '1회 허용',
  decision_deny: '권한 거절',
  session_observed: '세션 확인',
  waiting_local_model: '로컬 모델 대기',
}
Object.assign(labels, {
  approved: '승인',
  question: '질문 대기',
  checking: '검사 중',
  report_ready: '검토 완료',
  confirm: '확인',
  review_permission: '리뷰 전달 승인',
  deny: '거부',
})
export const label = (key) => e(Object.hasOwn(labels, key) ? labels[key] : key || '대기')
export function tone(key) {
  if (
    /fail|error|unknown|recover(y_required)?$|conflict|block|unreadable|timeout|timed_out|invalid/.test(key)
  )
    return 'bad'
  if (/^(running|dispatching|preparing|applying|cancelling)$/.test(key)) return 'live'
  if (/wait|reject_pending|request|clarification|pause/.test(key)) return 'ask'
  if (
    /^(pass|approve|approved|passed|executed|applied|proposal_ready|completed|succeeded|success|ready|reused)$/.test(
      key,
    )
  )
    return 'ok'
  return 'dim'
}
const paths = {
  bot: 'M5 7h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2V9q0-2 2-2zM12 7V3H9M8 12v2m8-2v2M1 12v3m22-3v3',
  save: 'M4 3h13l4 4v14H3V3zM8 3v6h8V3M7 21v-8h10v8',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7',
  undo: 'M8 4 3 9l5 5M3 9h12a6 6 0 0 1 0 12H9',
  redo: 'M16 4l5 5-5 5m5-5H9a6 6 0 0 0 0 12h6',
  minus: 'M5 12h14',
  fit: 'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6M9 9h6v6H9z',
  help: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM9 9a3 3 0 1 1 4 3q-1 .4-1 2m0 3v.1',
  unlink: 'M11 6l1-1a5 5 0 1 1 7 7l-1 1M6 11l-1 1a5 5 0 1 0 7 7l1-1M3 3l18 18',

  plus: 'M12 5v14M5 12h14',
  close: 'M5 5l14 14M19 5 5 19',
  send: 'M12 20V4m-7 7 7-7 7 7',
  down: 'M6 9l6 6 6-6',
  next: 'M9 6l6 6-6 6',
  left: 'M15 6l-6 6 6 6',
  code: 'M7 7l-5 5 5 5M17 7l5 5-5 5M14 4l-4 16',
  folder: 'M3 19V6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM3 11h18',
  inbox: 'M2 13l4-9h12l4 9v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-6ZM2 13h6l2 3h4l2-3h6',
  chat: 'M20 16a3 3 0 0 1-3 3H9l-6 3V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3v10ZM8 9h8m-8 4h5',
  list: 'M9 6h12M9 12h12M9 18h12M3 6h1m-1 6h1m-1 6h1',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  history: 'M3 11a9 9 0 1 1 3 8M3 5v6h6m3-4v5l4 2',
  flow: 'M9 3h6v5H9zM3 16h6v5H3zm12 0h6v5h-6zM12 8v4M6 16v-4h12v4',
  settings: 'M3 6h10m5 0h3M3 12h3m5 0h10M3 18h12m5 0h1M13 4h5v4h-5zm-7 6h5v4H6zm9 6h5v4h-5z',
  panel: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm10 0v16',
  link: 'M9 14a4 4 0 0 1 0-6l4-4a5 5 0 0 1 7 7l-2 2m-3-3a4 4 0 0 1 0 6l-4 4a5 5 0 0 1-7-7l2-2',
  play: 'M7 4l13 8-13 8z',
  tick: 'M4 12l5 5L20 6',
  pause: 'M8 5v14M16 5v14',
  stop: 'M5 5h14v14H5z',
  warn: 'M12 3 2 21h20zM12 9v5m0 3v.5',
  refresh: 'M3 12a9 9 0 0 1 15-6l2 2m0-5v5h-5m6 4a9 9 0 0 1-15 6l-2-2m0 5v-5h5',
  copy: 'M9 9h12v12H9zM5 16H3V3h13v2',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  moon: 'M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z',
  monitor: 'M3 4h18v13H3zm5 17h8m-4-4v4',
  phone: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2ZM10 5h4m-3 14h2',
  file: 'M5 3h10l4 4v14H5zM14 3v5h5M9 12h6m-6 4h4',
  branch:
    'M5 5a2 2 0 1 0 0-4 2 2 0 1 0 0 4Zm14 4a2 2 0 1 0 0-4 2 2 0 1 0 0 4ZM5 23a2 2 0 1 0 0-4 2 2 0 1 0 0 4ZM5 5v14m14-10c0 8-14 3-14 10',
  check: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM8 12l3 3 5-6',
  shield: 'M12 2 4 5v7q0 6 8 10 8-4 8-10V5ZM8 12l3 3 5-6',
  timer: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  layers: 'M2 8l10-5 10 5-10 5zM2 13l10 5 10-5M2 17l10 5 10-5',
  dot: 'M19 12a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM12 12h.1',
  spark: 'M10 4c0 6 2 9 8 9-6 0-8 2-8 8 0-6-2-8-8-8 6 0 8-3 8-9Zm9-2v6m-3-3h6',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3',
  split: 'M3 4h18v16H3zM12 4v16',
  terminal: 'M3 4h18v16H3zM6 8l4 4-4 4m6 0h6',
  grid: 'M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z',
}
export const icon = (name, n = 17) =>
  `<svg width="${n}" height="${n}" viewBox="0 0 24 24" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name] ?? paths.dot}"/></svg>`
export const logo = '<i class="daydream-mark" aria-hidden="true"></i>'
export const badge = (key) =>
  `<span class="badge ${tone(key)}">${icon({ live: 'timer', ok: 'tick', bad: 'warn', ask: 'inbox' }[tone(key)], 14)}${label(key)}</span>`
export const button = (action, text, glyph = '', css = '', attrs = '') =>
  `<button type="button" class="${css}" data-act="${action}" ${attrs}>${glyph ? icon(glyph) : ''}${e(text)}</button>`
export const ib = (action, title, glyph, attrs = '', css = '') =>
  button(action, '', glyph, 'icon ' + css, `aria-label="${e(title)}" title="${e(title)}" ${attrs}`)
export const kv = (name, value, mono = false) =>
  `<div class="kv"><span>${e(name)}</span><span${mono ? ' class="mono"' : ''}>${e(value ?? '—')}</span></div>`
export const pathInfo = (name, path) =>
  path
    ? `<div class="path"><div class="row"><b>${e(name)}</b>${ib('copy', '경로 복사', 'copy', `data-path="${e(path)}"`)}</div><code>${e(path)}</code></div>`
    : ''
export const fold = (title, body, open = false) =>
  `<details${open ? ' open' : ''}><summary>${e(title)}</summary><div class="inside">${body}</div></details>`
export const json = (value) => `<pre>${e(JSON.stringify(value, null, 2))}</pre>`
export const chip = (name, val) => `<span class="meta-chip">${icon(name, 14)}${e(val)}</span>`
export const empty = (glyph, msg) => `<div class="empty">${icon(glyph, 24)}<p>${e(msg)}</p></div>`
export const roleName = (key) => (Object.hasOwn(names, key) ? names[key] : key)
export const tasks = (r) =>
  r.team?.roles || {
    single: {
      ...r.route,
      state: r.state,
      attemptId: r.attemptId,
      summary: r.summary,
      question: r.question,
      questionId: r.questionId,
      questionExpiresAt: r.questionExpiresAt,
      skills: r.input.skills,
      files: r.input.files,
      usage: r.usage,
      actualModel: r.actualModel,
      reason: r.reason,
    },
  }
export const providerName = (role) =>
  [providers[role?.provider] || role?.provider, role?.actualModel || role?.model].filter(Boolean).join(' · ')
export const status = (r) =>
  r.state === 'waiting_tool_approval' && r.tool?.stage === 'review'
    ? 'review_permission'
    : r.questionId && r.state === 'stopped'
      ? 'needs_clarification'
      : r.state
export const postNeedsReview = (r) =>
  r.state === 'applied' && !!r.postTest && !['passed', 'running'].includes(r.postTest)
export const waiting = (r) =>
  postNeedsReview(r) ||
  /^(waiting_|recovery_required|review_blocked|stopped|failed|unknown|paused|reject_pending)/.test(r.state) ||
  (r.state === 'running' && Object.values(r.team?.roles ?? {}).some((x) => x.questionId))
export const working = (r) => ['queued', 'running', 'preparing', 'applying', 'cancelling'].includes(r.state)
export const tabLabels = ['변경', '로그', '폴더', '컨텍스트', '스킬', '훅']
export const shortcut = (tab, glyph, title, role = '') =>
  button('tab', title || tabLabels[tab], glyph, 'tiny', `data-tab="${tab}" data-role="${e(role)}"`)
export const subflowErrors = {
  SUBFLOW_SCOPE:
    '상위 흐름의 실행 범위와 파일 목록을 확인하세요. 고정한 역할에 더 넓은 권한을 줄 수 없습니다.',
  SUBFLOW_MEMBER_CHANGED: '고정한 노드의 역할이나 설정이 바뀌었습니다. 고정을 풀고 새 버전으로 저장하세요.',
  SUBFLOW_WIRING_CHANGED: '내부 배선이 달라졌습니다. 고정을 풀고 새 버전으로 저장하세요.',
  SUBFLOW_PORT_CHANGED: '공개하지 않은 포트 또는 다른 종류의 자료입니다. 고정 버전의 입출력을 확인하세요.',
  SUBFLOW_INPUT_MISSING: '하위 흐름의 공개 입력을 모두 연결하세요.',
  SUBFLOW_PARTIAL_GROUP: '이미 묶은 노드를 모두 선택하거나 먼저 고정을 풀어 주세요.',
  SUBFLOW_TASK_CHANGED: '이전 버전에서 고정한 업무 ID는 바꿀 수 없습니다.',
  SUBFLOW_TASK_LIMIT: '하위 흐름에 배정할 수 있는 역할은 최대 12개입니다.',
  SUBFLOW_BUDGET: '상위 흐름의 동시 실행 수와 요청 시간 한도를 하위 흐름에 맞춰 낮추세요.',
  SUBFLOW_LOCAL_ONLY: '이 버전은 로컬 모델만 허용합니다. 상위 흐름에서 로컬 모델만 허용을 켜세요.',
  SUBFLOW_DEPTH: '하위 흐름은 세 단계까지만 묶을 수 있습니다.',
  SUBFLOW_GRAPH_LIMIT: '노드·연결 개수 또는 좌표 범위를 확인하세요.',
  STALE_SUBFLOW_VERSION: '다른 창에서 새 버전을 저장했습니다. 닫고 다시 여세요.',
  RECURSIVE_SUBFLOW: '자신을 포함하는 버전은 만들 수 없습니다. 고정을 풀고 다시 선택하세요.',
  DUPLICATE_SUBFLOW: '상위 흐름에 이미 포함된 하위 흐름입니다.',
  DUPLICATE_TASK: '업무 ID가 중복됩니다. 새 업무에는 고유한 이름을 입력하세요.',
  NON_PORTABLE_RECIPE:
    '경로나 사용자 설정을 포함한 파일은 가져올 수 없습니다. 내보낸 레시피 원본을 사용하세요.',
  INVALID_INPUT:
    '노드·이름·업무 ID 또는 파일 형식을 확인하세요. 업무 ID에는 문자와 숫자, 점, 밑줄, 붙임표를 씁니다.',
}
export const errorText = (key) => {
  const msg = {
    ...subflowErrors,
    DIRECT_API_DISABLED: 'PC에서 별도 API 프로필을 먼저 활성화하세요.',
    DIRECT_KEY_REQUIRED: '별도 API 전용 자격을 등록하세요.',
    DIRECT_MODEL_REQUIRED: '별도 API 프로필의 모델 ID를 확인하세요.',
    DIRECT_SCOPE_DENIED: '직접 API는 PC의 새 단일 실행에서만 사용할 수 있습니다.',
    DIRECT_CONSENT_REQUIRED: '현재 전송 계획을 확인하고 별도 과금에 동의하세요.',
    DIRECT_RESULT_UNKNOWN: '요청 결과를 확인하지 못했습니다. 재시도 전에 사용량을 확인하세요.',
    DIRECT_LIMIT: '직접 API의 사용 한도나 호출 빈도를 확인하세요.',
    DIRECT_AUTH_REJECTED: '직접 API 인증에 실패했습니다. 별도 자격과 모델 접근 권한을 확인하세요.',
    DIRECT_UNEXPECTED_OUTPUT: '직접 API의 응답 형식이나 변경 범위가 일치하지 않습니다.',
    STALE_BOT_VERSION: '다른 창이나 기기에서 상태가 바뀌었습니다. 새로고침한 뒤 다시 확인하세요.',
    STALE_BOT_ITEM: '이미 처리된 항목입니다. 응답함을 새로고침하세요.',
    BOT_SLUG_TAKEN: '이미 사용 중인 별칭입니다. 새 별칭을 사용하세요.',
    BOT_MEMORY_REVIEW_PENDING: '이미 제안한 기억이 응답함에서 검토를 기다리고 있습니다.',
    OUTBOX_FULL: '미확인 요청이 많습니다. 실행 목록에서 처리 내역을 대조해 주세요.',
    DELIVERY_UNCONFIRMED: '이전 요청의 전달 여부를 알 수 없습니다. 제공자 이력과 요청 키를 확인하세요.',
    HANDOFF_RESULT_UNAVAILABLE: '직접 편집할 수정안을 확인하지 못했습니다. 작업 기록을 확인하세요.',
    NEXT_TURN_PENDING: '다음 턴이 예약되어 있어 편집권을 넘길 수 없습니다.',
    BOT_PAUSED: 'PC에서 먼저 봇을 재개하세요.',
    BOT_AUTHORITY_CHANGED: '실행 권한이 변경되었습니다. 규칙을 수정하고 새로 승인하세요.',
    BOT_PROJECT_CHANGED: '작업 폴더가 바뀌었습니다. 폴더를 확인하고 봇 설정을 다시 저장하세요.',
    BOT_PROJECT_REQUIRED: '작업 폴더의 절대 경로를 입력하세요.',
    BOT_PROJECT_PRIVATE: '개인 저장소와 분리된 작업 폴더를 지정하세요.',
    BOT_WORKSPACE_MISMATCH: '워크플로우의 작업 폴더와 봇의 작업 폴더가 같아야 합니다.',
    LOCAL_ONLY: '로컬 전용 설정을 확인하세요. 로컬 전용 흐름은 외부 이벤트와 연결할 수 없습니다.',
    BOT_FILES_STALE: '봇 파일이 변경되었습니다. 최신 버전과 다시 비교하세요.',
    BOT_FILE_CONFLICT: '봇 저장소에 외부 변경이 있습니다. 기억과 파일 탭에서 먼저 확인하세요.',
    BOT_FILE_UNSAFE: '접근 권한, 파일 형식 또는 비밀값 포함 여부를 확인하세요.',
    BOT_IMPORT_CHANGED: '가져올 파일이 바뀌었습니다. 다시 검토하세요.',
    BOT_IMPORT_PRIVATE: '인증 정보나 비공개 저장소를 포함하지 않는 폴더를 선택하세요.',
    BOT_IMPORT_LIMIT: '검사할 파일이 너무 많거나 큽니다. 가져올 폴더를 좁혀 주세요.',
    ANSWERED: '질문에 답변하여 다음 단계로 넘어갔습니다.',
    BOT_QUEUE_LIMIT: '대기 중인 회차가 많습니다. 먼저 진행 중인 업무와 질문을 확인하세요.',
    BOT_LOG_CONFLICT: '일자별 대화 기록의 외부 변경을 확인하세요.',
    BOT_ANSWER_FINAL: '철회 가능 시간이 끝났습니다.',
    BOT_ANSWER_PENDING: '이미 답변을 받아 10초 동안 보류 중입니다.',
    BOT_QUESTION_CLOSED: '이미 닫힌 질문입니다. 최신 응답함을 확인하세요.',
    BOT_ITEM_BUSY: '이 항목은 실행 중이거나 이미 처리되었습니다.',
    BOT_RULE_BUSY: '진행 중인 회차 또는 답변 대기가 있어 건너뛰었습니다.',
    BOT_RULE_PAUSED: '규칙이 꺼져 있습니다.',
    BOT_RULE_CHANGED: '수정 전 규칙의 회차입니다.',
    BOT_RULE_UNAVAILABLE: '이 규칙을 업무에 연결할 수 없습니다. 이미 대기 중인 질문이 있는지 확인하세요.',
    BOT_RULE_DUPLICATE: '이미 저장한 규칙입니다. 기존 규칙을 수정하세요.',
    BOT_CONSENT_CHANGED: '전송 대상이나 파일이 변경되었습니다. 다시 검토하세요.',
    BOT_CONTEXT_LIMIT: '전송할 역할, 스킬과 장기 기억의 길이를 줄이세요.',
    BOT_MEMORY_SCOPE: '공유 가능한 기억의 범위를 확인하세요.',
    BOT_EVENT_NOT_REPLAYABLE: '이전 조건으로 다시 실행할 수 없는 회차입니다.',
    BOT_GH_NOT_INSTALLED: 'PC에 GitHub CLI를 설치하고 로그인하세요.',
    BOT_GH_UNAVAILABLE: 'GitHub CLI를 실행할 수 없습니다. PC에서 연결을 확인하세요.',
    BOT_GH_LOGIN_OR_ACCESS: 'GitHub 로그인과 저장소 접근 권한을 확인하세요.',
    BOT_GITHUB_SOURCE_CHANGED: 'GitHub 계정이나 저장소가 바뀌었습니다. 다시 승인하세요.',
    DELIVERY_UNKNOWN: '모델의 처리 결과가 불확실합니다. 이력을 먼저 확인하세요.',
    PRECHECK_FAILED: '사전 테스트가 실패했습니다.',
    PRECHECK_TIMEOUT: '사전 테스트 제한 시간 60초를 초과했습니다.',
    NO_CHANGES: '선택한 파일에 변경이 없습니다.',
    NO_NEW_EVENTS: '새 이벤트가 없습니다.',
    NO_NEW_CONVERSATIONS: '정리할 새 대화가 없습니다.',
    DAILY_LIMIT: '오늘의 실행 한도에 도달했습니다.',
    INVALID_TIME_ZONE: '시간대를 확인하세요. 예를 들어 Asia/Seoul을 사용할 수 있습니다.',
    INVALID_CRON: '분, 시, 일, 월, 요일 순으로 Cron 식을 확인하세요.',
    INVALID_CRON_DATE: '도래할 수 없는 날짜입니다.',
    CHECKUP_READ_ONLY: '둘러보기에는 읽기 전용 흐름을 사용하세요.',
    TEST_REQUIRED: '사전 테스트에 사용할 파일을 캔버스 작업 폴더 노드에 추가하세요.',
    REMOTE_ORIGIN_INVALID: '경로나 쿼리 없이 HTTPS 주소만 입력하세요.',
    REMOTE_PORT_INVALID: '8765와 8767을 제외한 1024~65535 포트를 사용하세요.',
    REMOTE_ALREADY_ENABLED: '원격 제어를 끈 뒤 주소와 포트를 변경하세요.',
    REMOTE_LISTEN_FAILED: '이미 사용 중인 포트인지 확인하세요.',
    REMOTE_DENIED: '이 작업은 휴대폰에 공개할 수 없습니다. 원격 설정과 실행 제한을 확인하세요.',
    REMOTE_FLOW_UNAVAILABLE: '이 버전의 프로젝트와 모델 설정을 PC에서 먼저 확인하세요.',
    REMOTE_DISABLED: '휴대폰 연결을 켠 후에 QR을 발급할 수 있습니다.',
    PAIR_EXPIRED: '만료된 요청입니다. 새 QR을 발급하세요.',
    PAIR_DECIDED: '다른 창에서 처리한 요청입니다. 등록 기기를 확인하세요.',
    PAIRING_STALE: '다른 창에서 처리한 요청입니다. 등록 기기를 확인하세요.',
    DAMAGED_SUBFLOW: '하위 흐름의 기록이 손상되었습니다. 고정을 풀고 확인된 버전을 다시 불러오세요.',
    SUBFLOW_VERSION_MISSING: '고정한 하위 흐름 버전을 찾을 수 없습니다.',
    SUBFLOW_VERSION_CHANGED: '고정한 하위 흐름이 저장된 버전과 다릅니다. 다시 불러오세요.',
    ANSWER_REQUIRED: '실행 전 질문에 답하세요. 선택지가 있다면 목록에서 고르세요.',
    CONTEXT_LIMIT: '전달할 자료가 너무 많습니다. 파일, 맥락, 스킬과 훅 수를 줄이세요.',
    MEMORY_CHANGED: '고정한 기억이 바뀌었습니다. 공유 설정과 전송 자료를 다시 확인하세요.',
    MEMORY_EXPIRED: '기억을 사용할 수 있는 기간이 지났습니다. 미래의 만료 시각을 지정하세요.',
    MEMORY_UNAVAILABLE:
      '기억이 만료되었거나 이 역할에 허용되지 않았습니다. 공유 설정과 허용 역할을 확인하세요.',
    INVALID_RERUN: '이전 실행과 같은 작업 폴더에서 현재 노드를 선택하세요.',
    PARENT_NOT_AVAILABLE: '기준 실행이 진행 중이거나 기록을 사용할 수 없습니다.',
    DAMAGED_ROLE_PATCH: '이전 변경안의 내용을 검증할 수 없어 재사용을 중단했습니다.',
    DAMAGED_ROLE_EVIDENCE: '담당자 결과의 출처를 확인할 수 없어 재사용을 중단했습니다.',
    DAMAGED_CHECK_EVIDENCE: '검사 결과의 출처를 확인할 수 없어 재사용을 중단했습니다.',
    BRANCH_NOT_SELECTED: '다른 조건 경로가 선택되었습니다.',
    CONDITION_UNAVAILABLE: '조건 판정에 필요한 자료가 없습니다. 선행 결과를 확인하세요.',
    UPSTREAM_FAILED: '필요한 선행 작업에 실패했습니다.',
    MIN_SUCCESS_NOT_MET: '통과한 후보 수가 조건을 충족하지 않습니다.',
    ASSERTION_CHANGED: '새 테스트의 ID, 단언문, 기대값을 확인하세요. 기존 테스트는 보존해야 합니다.',
    RED_NOT_REPRODUCED: '계획한 단언 실패가 재현되지 않았습니다. 기준본과 새 테스트를 확인하세요.',
    REQUIRED_BRANCH_MISSING: '선택된 분기에 필수 작성 담당자가 없습니다.',
    REUSE_INPUT_CHANGED: '선행 입력이 달라 실행 결과를 재사용할 수 없습니다. 해당 담당자를 다시 실행하세요.',
    RETRY_LIMIT: '설정한 추가 수정 횟수에 도달했습니다.',
    RETRY_NOT_ALLOWED: '검사 권한, 사용자 입력 또는 오류 유형에 따라 자동 수정을 중단했습니다.',
    RETRY_OWNER_AMBIGUOUS: '수정할 담당자를 한 명으로 좁힐 수 없습니다. 직접 선택해 다시 실행하세요.',
    REPEATED_FAILURE: '동일한 변경안과 오류가 반복되어 중단했습니다.',
    TEST_ID_EXISTS: '새 테스트 ID가 기존 테스트와 같습니다. 고유한 ID를 사용하세요.',
    BASE_UNVERIFIED: '기준 테스트의 실행 결과를 확인하지 못했습니다.',
    TARGET_NOT_PASSED: '전체 회귀 검사에서 목표 테스트가 통과하지 못했습니다.',
    AUTOMATION_PAUSED: '자동화가 중지되어 다음 호출을 취소했습니다.',
    GREEN_NOT_PROVEN: '구현을 적용한 뒤 계획한 테스트의 통과를 확인하지 못했습니다.',
    SECRET_DETECTED: '인증 정보로 보이는 내용을 제거하고 다시 확인하세요.',
    INVALID_INPUT: '입력값과 필수 역할을 확인하세요.',
    INVALID_SELECTION: '상대 경로와 선택 범위를 확인하세요.',
    COMMIT_REQUIRED: '커밋이 없는 프로젝트입니다. 현재 저장본을 선택하세요.',
    ENOENT: '폴더나 파일이 없습니다. 경로를 확인하세요.',
    NOT_FOUND: '대상을 찾을 수 없습니다.',
    UNSAFE_PATH: '절대 폴더 경로와 상대 파일 경로를 확인하세요. 링크는 허용하지 않습니다.',
    LOCAL_ONLY_REQUIRED: '이 작업에는 확인된 로컬 모델만 배정할 수 있습니다.',
    LOCAL_SERVER_OFFLINE:
      '선택한 로컬 서버를 실행하고 연결을 다시 확인하세요. Ollama는 11434, LM Studio는 1234 포트를 사용합니다.',
    LOCAL_LINK_UNVERIFIED:
      'LM Studio에서 LM Link를 끈 뒤 lms link status --json으로 비활성 상태를 확인하세요.',
    LOCAL_NO_MODELS: '로컬 서버에서 사용할 수 있는 모델이 없습니다. 이미 받은 모델을 확인하세요.',
    LOCAL_AMBIGUOUS_MODEL:
      '동일한 이름의 모델이나 인스턴스가 있습니다. 고유한 이름을 지정하고 연결을 다시 확인하세요.',
    LOCAL_LOADED_MODEL_REQUIRED:
      'LM Studio에서 GGUF 모델을 로드하고 연결 확인에 표시된 인스턴스 ID를 선택하세요.',
    LOCAL_MODEL_UNVERIFIED:
      '선택한 로컬 모델을 확인할 수 없습니다. 연결을 새로 확인하고 목록에서 모델을 선택하세요.',
    LOCAL_CLOUD_ENABLED:
      'Ollama에서 클라우드 차단을 확인하지 못했습니다. OLLAMA_NO_CLOUD=1로 서버를 시작하고 다시 확인하세요.',
    LOCAL_ONLY_UNVERIFIED:
      '로컬 전용으로 검증한 모델만 선택하세요. 서버의 클라우드 연결 차단 상태도 확인하세요.',
    LOCAL_OWNER_UNVERIFIED:
      '서버 프로세스의 소유권을 확인할 수 없습니다. 공식 로컬 앱과 포트 점유 상태를 확인하세요.',
    LOCAL_PROFILE_CHANGED:
      '로컬 서버나 모델 설정이 변경되었습니다. 연결 확인 후 실행 계획을 다시 검토하세요.',
    LOCAL_CONTEXT_LIMIT:
      '모델의 문맥 길이를 초과했습니다. 입력 파일과 지시를 줄이거나 더 큰 문맥을 지원하는 모델을 선택하세요.',
    LOCAL_OUTPUT_LIMIT: '수정안이 출력 한도에서 잘렸습니다. 작업을 작은 단위로 나누고 다시 시도하세요.',
    LOCAL_STALE_PROPOSAL: '요청 당시의 자료와 현재 자료가 달라졌습니다. 입력과 실행 계획을 다시 확인하세요.',
    REGRESSION: '새로 실패한 검사가 있습니다. 실패한 테스트의 입력과 기대값, 구현을 함께 확인하세요.',
    MISSING_TEST: '기존 검사 중 결과를 찾을 수 없는 항목이 있습니다.',
    NEW_TEST_REQUIRED: '테스트 담당이 기존 사례를 유지하고 새 회귀 테스트를 추가해야 합니다.',
    REVIEW_UNVERIFIED: '검토가 끝났지만 판정이 확정되지 않았습니다. 검토 근거와 역할별 상태를 확인하세요.',
    REVIEW_CHANGES_REQUESTED:
      '필수 리뷰에서 수정이 요청됐습니다. 검토 근거를 확인하고 담당자에게 수정을 요청하세요.',
    REVIEW_BLOCKED: '필수 리뷰에서 변경을 차단했습니다. 지적된 문제를 먼저 해결하세요.',
    REVIEW_SCOPE_MISMATCH: '리뷰 결과에 기록된 파일과 실제 검토 범위가 일치하지 않습니다.',
    BUDGET_EXHAUSTED: '호출 한도에 도달했거나 필수 리뷰를 위해 남은 호출이 예약되어 있습니다.',
    CHECK_DENIED: '검사 또는 추가 전송을 허용하지 않았습니다.',
    SIBLING_NOT_RETRIED: '다른 후보를 재시도하는 동안 이 후보는 다시 호출하지 않았습니다.',
    DEPENDENCY_REQUIRED: '필수 테스트나 설정 묶음은 포함해야 합니다.',
    STALE_GROUP: '이전 후보의 변경 묶음입니다. 현재 후보에서 다시 선택하세요.',
    LOCAL_NO_EDITS: '모델이 변경된 내용을 반환하지 않았습니다. 지시를 구체화해 다시 시도하세요.',
    MODEL_REQUIRED: '설치한 모델의 정확한 ID를 입력하세요.',
    STALE_APPROVAL: '최종본이 바뀌었거나 기한이 지났습니다. 다시 준비하세요.',
    PLAN_CHANGED: '전송 자료가 바뀌었습니다. 다시 미리보세요.',
    BASE_CHANGED: '선택한 파일이 바뀌었습니다. 기준을 다시 확인하세요.',
    STALE_RUN: '더 최근 상태가 있습니다. 대상과 버전을 다시 확인하세요.',
    UNSUPPORTED_MODEL: '이 연결에서 사용할 수 없는 모델입니다.',
    CODEX_CHATGPT_LOGIN_REQUIRED: 'Codex에서 ChatGPT 계정으로 로그인한 뒤 연결을 다시 확인하세요.',
    CODEX_NOT_FOUND: 'Codex CLI 실행 파일을 찾지 못했습니다. 설치 위치와 AC_CODEX_EXE를 확인하세요.',
    CLAUDE_NOT_FOUND: 'Claude Code 실행 파일을 찾지 못했습니다. 설치 위치와 AC_CLAUDE_EXE를 확인하세요.',
    CLAUDE_LOGIN_REQUIRED: 'Claude Code에서 claude auth login으로 로그인한 뒤 연결을 다시 확인하세요.',
    LOCAL_INFERENCE_REQUIRED:
      '개인 봇·자동화·원격 실행에는 로컬 모델만 사용할 수 있습니다. Gemma 로컬 협업을 선택하거나 모든 역할을 변경하세요.',
    RESEARCH_MODEL_RESTRICTED:
      '연구·평가 전용 모델의 일반 실행을 차단했습니다. 사용 목적에 맞는 로컬 모델을 선택하세요.',
    CLAUDE_PRODUCT_SCOPE:
      'DayDream 자체 소스에는 구독 Claude Code를 사용할 수 없습니다. 해당 역할을 로컬 모델로 변경하세요.',
    CLAUDE_SUBSCRIPTION_UNCONFIRMED: 'Claude Code에서 구독 계정의 로그인 방식과 이용 권한을 확인하세요.',
    CLAUDE_AUTH_CONFLICT:
      'Claude Code의 구독 인증과 다른 인증 설정이 충돌합니다. 계정과 실행 환경을 확인하세요.',
    GEMINI_LOGIN_REQUIRED:
      '개인 무료·Google AI Pro·Ultra의 Gemini CLI 로그인은 2026년 6월 18일 종료됐습니다. 기존 조직용 Code Assist 이용 자격을 확인하세요.',
    GEMINI_INELIGIBLE:
      'Gemini CLI 계정에 사용 권한이 없습니다. 조직의 기존 Code Assist 라이선스와 Google Cloud 프로젝트 권한을 확인하세요.',
    GEMINI_CONSUMER_SUNSET:
      '개인 Google 계정의 Gemini CLI 지원이 종료됐습니다. 개인 계정만 있다면 별도의 세 AI 협업 흐름을 사용하세요.',
    GEMINI_PROJECT_REQUIRED: '조직의 Code Assist용 Google Cloud 프로젝트 설정과 권한을 확인하세요.',
    CLAUDE_INELIGIBLE: '현재 계정의 Claude Code 사용 자격과 조직의 이용 제한을 확인하세요.',
    CLAUDE_BILLING_RESTRICTED:
      'Claude Code 사용량과 과금 설정을 확인하세요. 다른 결제 방식으로 자동 전환하지 않습니다.',
    CLAUDE_RATE_LIMIT: 'Claude Code의 사용 한도에 도달했습니다. 한도 초기화 시각을 확인하세요.',
    CLOUD_UNEXPECTED_EVENT:
      'CLI에서 예상하지 못한 이벤트를 보내 중지했습니다. 세션과 실행 기록을 확인하세요.',
    GEMINI_VERSION_UNCONFIRMED: '이 연결에서 검증한 Gemini CLI는 0.74.x입니다. 설치 버전을 확인하세요.',
    GEMINI_AUTH_CONFLICT:
      'Gemini CLI의 Google 로그인과 별도 인증 설정이 충돌합니다. 프로젝트와 환경 설정을 확인하세요.',
    GEMINI_CATALOG_UNCONFIRMED:
      'Gemini CLI가 모델 목록을 확인하지 못했습니다. 로그인한 계정의 이용 권한을 확인하세요.',
    GEMINI_CONNECTION_FAILED: 'Gemini CLI가 서버에 연결하지 못했습니다. 네트워크 상태를 확인하세요.',
    CLAUDE_CONNECTION_FAILED: 'Claude Code가 서버에 연결하지 못했습니다. 네트워크 상태를 확인하세요.',
    CLOUD_PROFILE_CHANGED: '실행 파일이나 계정 연결 정보가 변경됐습니다. 전송 계획을 다시 확인하세요.',
    GEMINI_NOT_FOUND: 'Gemini CLI를 찾지 못했습니다.',
    STALE_FLOW_VERSION: '더 최근에 저장한 버전이 있습니다. 복제하거나 최신 버전을 열어 주세요.',
    FLOW_NOT_FOUND: '저장한 워크플로우를 찾을 수 없습니다.',
    FLOW_VERSION_NOT_FOUND: '해당 버전을 찾을 수 없습니다.',
    STALE_FLOW_PLAN: '작업 폴더 또는 실행 설정이 바뀌었습니다. 실행 계획을 다시 검토하세요.',
    OFFLINE: '데몬과 연결되지 않았습니다. PC 연결을 확인하세요.',
  }[key]
  return typeof msg === 'string' ? msg + '  ·  ' + key : String(key || '처리 실패')
}

// Static notices: model IDs and provider messages are never interpolated into HTML.
export function providerNotices(roles, automated = false) {
  const selected = new Set(roles.map((r) => r.provider))
  const notes = []
  if (
    roles.some(
      (r) =>
        r.provider === 'ollama' && /^(?:library\/)?qwen2\.5:3b(?:$|-instruct(?:$|-))/i.test(r.model ?? ''),
    )
  ) {
    notes.push('Qwen2.5 3B는 Qwen Research License의 비상업적 연구·평가 전용입니다. 일반 실행이 차단됩니다.')
  }
  if (selected.has('gemini'))
    notes.push(
      'Gemini CLI 개인 Google 로그인 지원이 종료됐습니다. 기존 조직 자격과 허용된 자동화 범위를 확인하세요.',
    )
  if (selected.has('claude'))
    notes.push(
      'Claude Code는 본인이 공식 CLI에 로그인한 개인 작업에만 사용하세요. 경쟁 제품 개발, 타인의 요청 처리, 구독 중계에는 사용할 수 없습니다. 계정 한도와 추가 사용료 설정을 확인하세요.',
    )
  if (selected.has('codex'))
    notes.push(
      'Codex는 본인 계정으로 실행합니다. 계정 공유, 출력 대량 수집, 경쟁 모델 개발 및 한도 우회를 금지합니다.',
    )
  if (['codex', 'claude', 'gemini'].some((p) => selected.has(p))) {
    if (automated)
      notes.push(
        '구독 계정 사용량을 소모하는 반복 실행은 차단됩니다. 자동화에는 검증된 로컬 모델만 선택하세요.',
      )
    if (selected.size > 1)
      notes.push(
        '노드 간 연결을 통해 코드와 이전 모델의 결과가 다른 제공자에게 전달될 수 있습니다. 자료의 전송 권한을 확인하세요.',
      )
  }
  return notes.length
    ? '<section class="card" aria-label="연결별 사용 조건"><b>연결별 사용 조건</b>' +
        notes.map((message) => '<p class="note">' + e(message) + '</p>').join('') +
        '</section>'
    : ''
}

import { defaultOllamaModel } from './graph.js'
import { consultation, liveMetrics, confirmTeamAnswer, dependentChoices, checkRevisionChoices, confirmCheckRevision } from './consult.js'
import { e, errorText, icon, label, providers, roleName, size, stamp, tone, pcCommand } from './ui.js'
import { kindsKO, rolesKO } from './canvas-model.js'
import { nodeState } from './canvas-stage.js'

const presets = [
  ['plan', 'ollama', defaultOllamaModel],
  ['code', 'codex'],
  ['test', 'claude'],
  ['review', 'codex'],
]
const kinds = {
  reviseCheck:['검사 중 지시 변경','list'],
  answerRole:['질문 답변','chat'],
  deferRole:['답변 보류','timer'],
  meter: ['사용량 기준', 'timer'],
  exchange:['추가 업무','layers'],
  batch:['하위 업무 묶음','layers'],
  clarification:['추가 확인 필요','chat'],
  ackBatch:['미완료 확인','tick'],
  cancelExchange:['업무 취소','stop'],
  consult: ['추가 질의', 'send'],
  advice: ['동료 답변', 'chat'],
  send: ['전달', 'send'],
  reply: ['응답', 'chat'],
  check: ['검사', 'check'],
  error: ['오류', 'warn'],
  pause: ['배정 정지', 'pause'],
  resume: ['배정 재개', 'play'],
  instruct: ['지시 등록', 'list'],
  clear: ['지시 취소', 'undo'],
  waiting: ['배정 대기', 'timer'],
  input: ['직접 입력', 'chat'],
  transfer: ['수동 전달', 'send'],
  step: ['단계', 'layers'],
}
const titles = {
  user: '나',
  host: '호스트',
  check: '검사',
  'check.final': '최종 검사',
  'workspace.integrate': '통합',
  'workspace.prepare': '병합',
  'host.plan': '계획',
}
const statusText = {
  closed: '닫힘',
  starting: '시작 중',
  exited: '종료',
  unopened: '시작 전',
  open: '열림',
  held: '보류',
  preview: '기본 배정',
}
const icons = { check: 'play', plan: 'list', code: 'code', test: 'check', review: 'shield' }
const own = (o, k) => (o && Object.hasOwn(o, k) ? o[k] : undefined)
const domain = (key) =>
  own({ fix: 'code', spec: 'test', A: 'code', B: 'code', coverage: 'review' }, key) || key
const roleTitle = (id, role) => own(rolesKO, role) || own(titles, id) || roleName(id)
const preview = presets.map(([id, provider, model]) => ({
  id,
  role: id,
  name: roleTitle(id, id),
  provider,
  model,
  state: 'preview',
}))
const sent = (x) => ['send','check','transfer','consult'].includes(x.kind) || (x.kind==='instruct'&&!!x.parent)
const isRecent = (at, now) => now - Date.parse(at) >= 0 && now - Date.parse(at) < 3000
const liveKinds = [
  'queued',
  'running',
  'paused',
  'preparing',
  'waiting_tool_approval',
  'waiting_hook_approval',
  'waiting_handoff',
  'cancelling',
]

// Keep the terminal and workflow timelines separate. A PTY being open tells
// us nothing about which workflow node, if any, is currently executing.
function manualRoles(sessions) {
  const rows = new Map(sessions.map((x) => [x.role, x]))
  return preview.map((p) => {
    const x = rows.get(p.role)
    return x
      ? { ...p, provider: x.provider, model: x.model, state: x.state === 'running' ? 'open' : x.state }
      : { ...p, state: 'unopened' }
  })
}
function runRoles(run, live, allNodes) {
  if (!run) return preview
  if (!run.team)
    return [
      {
        id: 'single',
        name: '단일 실행',
        role: 'single',
        provider: run.route?.provider,
        model: run.actualModel || run.route?.model,
        state: run.state,
      },
    ]
  const graph = run.input?.graph
  const roles = { ...run.team.roles }
  const check = graph?.nodes.find((n) => n.kind === 'Check')?.id ?? 'check'
  const checked = live?.events.findLast((x) => x.kind === 'check')
  if (!own(roles, check) && (checked || graph?.nodes.some((n) => n.kind === 'Check'))) {
    const state = run.trace?.findLast((x) => x.id === check)?.state || (checked ? 'executed' : 'queued')
    roles[check] = { nodeRole: 'check', provider: '호스트', state }
  }
  if(allNodes)for(const n of graph?.nodes || []){
    if(!own(roles,n.id))roles[n.id]={nodeRole:n.kind,provider:'호스트',state:nodeState(run,n)}
  }
  const ids = Object.keys(roles)
  // Group by planned dependency order. Do not infer order from node coordinates.
  const ordered = graph
    ? order(graph, ids)
    : ['plan', 'code', 'test', 'A', 'B', check, 'review', 'coverage', 'synthesis']
  return [...new Set([...ordered, ...ids])]
    .filter((id) => own(roles, id))
    .map((id) => {
      const r = roles[id],
        role = r.nodeRole || domain(id)
      const name =
        graph?.nodes.find((n) => n.id === id)?.label || (r.nodeRole ? roleTitle(id, role) : roleName(id))
      const state = live?.waiting?.includes(id)
        ? 'held'
        : r.sourceAttempt && r.state === 'completed'
          ? 'reused'
          : r.verdict || r.state
      return { id, name, role, provider: r.provider, model: r.actualModel || r.model, state }
    })
}
function order(graph, ids) {
  const known = new Set(ids)
  const parents = new Map(graph.nodes.map((n) => [n.id, []]))
  for (const edge of graph.edges) parents.get(edge.to.split('.')[0])?.push(edge.from.split('.')[0])
  const seen = new Set(),
    out = []
  const visit = (id) => {
    if (seen.has(id)) return
    seen.add(id)
    for (const prev of parents.get(id) || []) visit(prev)
    if (known.has(id)) out.push(id)
  }
  for (const n of graph.nodes) visit(n.id)
  return out
}
function workflowEvents(run, live) {
  const details = new Set(
    (live?.events || []).filter((x) => ['reply', 'send', 'error'].includes(x.kind)).map((x) => x.role),
  )
  const records = (run?.trace || [])
    .map((item, index) => ({
      kind: 'step',
      seq: index,
      at: item.at,
      role: item.id,
      attempt:item.attemptId,
      from: [],
      to: item.id,
      state: item.state,
      text: typeof item.detail === 'string' ? item.detail : '',
      files: [],
    }))
    .filter((x) => !details.has(x.role))
  const exchanges=(live?.events||[]).map(row=>row.roleAttempt?{...row,attempt:row.roleAttempt}:row)
  return [...records, ...exchanges].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}
const compactName = (item) =>
  item.provider === 'ollama' && item.model === defaultOllamaModel
    ? 'Gemma 4'
    : own(providers, item.provider) || item.provider || '—'
const description = (item) =>
  [item.name, item.id, own(providers, item.provider) || item.provider, item.model].filter(Boolean).join(' · ')
const belongs = (x, filter) => !filter || x.role === filter || x.to === filter || x.from.includes(filter)
function namesFor(run, members) {
  const map = new Map(Object.entries(titles))
  for (const n of run?.input?.graph?.nodes || []) map.set(n.id, n.label || own(kindsKO, n.kind) || n.id)
  for (const x of members) map.set(x.id, x.name)
  return (id) => map.get(id) || roleName(id)
}
export function flowModel({
  run,
  live,
  sessions = [],
  transfers = [],
  manual = false,
  allNodes = false,
  filter = '',
  now = Date.now(),
}) {
  if(live?.runId && live.runId!==run?.id)live=null
  const roles = manual ? manualRoles(sessions) : runRoles(run, live, allNodes)
  const names = namesFor(manual ? null : run, roles)
  const data = manual ? transfers : workflowEvents(run, live)
  const events = data.filter((x) => belongs(x, filter))
  const edges = new Map()
  const index = new Map(roles.map((x, i) => [x.id, i]))
  // Only draw handoffs reported by the host. For an unopened studio show the
  // configured stages, clearly marked preview, without any motion.
  if (!manual && !run) {
    for (let i = 1; i < roles.length; i++) edges.set(i, { start: i - 1, end: i })
  }
  for (const x of events) {
    if (!sent(x) || !index.has(x.to)) continue
    const end = index.get(x.to)
    for (const source of x.from) {
      const start = index.get(source)
      if (start === undefined || start === end) continue
      const moving = isRecent(x.at, now) && (manual || live?.active)
      edges.set(start + '-' + end, { start, end, moving, seq: x.seq })
    }
  }
  return { roles, names, events, edges: [...edges.values()], preview: !manual && !run, filter, manual }
}

export function flowDiagram(m) {
  const count = m.roles.length
  const paths = m.edges
    .map(({ start, end, moving, seq }) => {
      const a = 50 + start * 100,
        b = 50 + end * 100,
        depth = Math.min(27, 10 + 4 * Math.abs(end - start))
      const d = `M ${a} 0 C ${a} ${depth} ${b} ${depth} ${b} 4`
      return `<g class="orch-edge${moving ? ' moving' : ''}" data-orch-sequence="${e(seq)}"><title>${e(m.roles[start].name)} → ${e(m.roles[end].name)}</title><path d="${d}"/>${moving ? `<path d="${d}" class="orch-moving"/>` : ''}<path class="orch-pointer" d="M ${b} 0l-3 5h6z"/></g>`
    })
    .join('')
  const tiles = m.roles
    .map((x) => {
      const state = own(statusText, x.state)
      const detail = description(x)
      const name = e(x.name)
      const status = state || label(x.state)
      const mode = x.state === 'open' ? 'ok' : x.state === 'held' ? 'ask' : tone(x.state)
      return `<button type="button" class="orch-node orch-${mode}" data-orch-filter="${e(x.id)}" title="${e(detail)}" aria-label="${e(detail)} · ${status} · 기록 필터" aria-pressed="${m.filter === x.id}">
      <span>${icon(own(icons, x.role) || 'bot', 14)}<b>${name}</b></span>
      <strong>${e(compactName(x))}</strong>
      <small>${mode === 'ok' ? icon(x.state === 'open' ? 'dot' : 'tick', 12) : mode === 'bad' ? icon('warn', 12) : '<i></i>'}${status}</small>
    </button>`
    })
    .join('')
  return `<div class="orch-rail"><div class="orch-nodes">${tiles}</div>${paths ? `<svg viewBox="0 0 ${count * 100} 24" preserveAspectRatio="none" height="24" aria-hidden="true" class="orch-edges${m.preview ? ' preview' : ''}">${paths}</svg>` : ''}</div>`
}
function rowName(m, x) {
  const sources = [...new Set(x.from)].map(m.names)
  const target = m.names(x.to || x.role)
  const path = [sources.join(' + '), target].filter(Boolean)
  return [...new Set(path)].join(' → ')
}
export function timelineRow(m, x) {
  const [kind, symbol] = own(kinds, x.kind) || ['기록', 'list']
  const path = rowName(m, x)
  const files = x.files || []
  const text = x.text || ''
  const title = [x.provider ? own(providers, x.provider) || x.provider : '', x.model]
    .filter(Boolean)
    .join(' · ')
  const info = [
    x.attempt && '시도 '+e(x.attempt.slice(0,8)),
    x.state && label(x.state),
    title && e(title),
    files.length ? e(files.length) + (x.kind === 'check' ? '개 테스트' : '개 파일 표시') : '',
    Number.isFinite(x.bytes) ? (x.kind === 'send' ? '지시·파일 ' : '') + size(x.bytes) : '',
  ].filter(Boolean)
  const head = `<span class="orch-glyph">${icon(symbol, 14)}</span><span class="orch-message"><span class="orch-route"><b title="${e(path)}">${e(path)}</b><small>${e(kind)}</small></span>${info.length ? `<span class="orch-info">${info.join(' · ')}</span>` : ''}${text ? `<span class="orch-preview">${e(text)}</span>` : ''}</span><time>${stamp(x.at)}</time>`
  const body = `${text ? `<p>${e(text)}</p>` : ''}${files.length ? `<ul>${files.map((f) => `<li>${icon('file', 12)} ${e(f)}</li>`).join('')}</ul>` : ''}`
  return `<li class="orch-row" data-kind="${e(x.kind)}" data-event-role="${e(x.role)}" data-event-attempt="${e(x.attempt||'')}">${body ? `<details><summary>${head}</summary><div class="orch-body">${body}</div></details>` : `<div class="orch-flat">${head}</div>`}</li>`
}
const rowsKey = (x) => x.kind + '-' + x.seq + '-' + x.at + '-' + x.role
const blank = (manual, hasRun, filtered) =>
  filtered
    ? '이 역할에 기록된 활동이 없습니다.'
    : manual
      ? '터미널에서 동료에게 전달한 내용과 직접 입력한 기록이 여기에 표시됩니다.'
      : hasRun
        ? '새 활동이 기록되면 자동으로 표시됩니다.'
        : '캔버스에서 실행을 시작하거나 실행 목록에서 작업을 선택하세요.'
export function availableTarget(roles, editable, role) {
  const ready = roles.filter((x) => editable.includes(x.id))
  return editable.includes(role)
    ? role
    : ready.find((x) => x.role === role)?.id || ready[0]?.id || editable[0]
}
const reasons = {
  USAGE_HOLD: '토큰 보류 기준에 도달했습니다. 기준을 높이거나 해제한 후 재개하세요.',
  CONSULT_BUSY: '동료의 답변이 도착한 뒤 배정을 재개하세요.',
  BATCH_REVIEW_REQUIRED:'흐름·복구에서 미완료 하위 업무를 먼저 확인하세요.',
  PROVIDER_BUSY: '같은 로컬 모델 제공사가 작업 중입니다.',
  STALE_LIVE_CONTROL: '다른 곳에서 지시나 배정 상태가 바뀌었습니다. 최신 상태를 확인하세요.',
  LIVE_CONTROL_DENIED: '이 실행은 PC에서 실시간 지시를 받을 수 없습니다.',
  LIVE_CONTROL_CLOSED: '실행이 종료되었습니다.',
  ROLE_NOT_QUEUED: '이미 배정된 역할입니다. 대기 중인 역할을 선택하세요.',
}
const failure = (err) => own(reasons, err.message) || errorText(err.message)

function scaffold() {
  return `<section class="orch-pane" aria-label="협업 흐름">
    <header class="orch-head"><h3>${icon('flow', 16)}협업 흐름</h3>
      <div class="orch-source" role="group" aria-label="활동 출처"><button type="button" data-orch-channel="run">워크플로우</button><button type="button" data-orch-channel="cli">독립 CLI</button></div>
    </header>
    <div class="orch-map"><div class="orch-status"></div><div class="orch-diagram"></div><small class="orch-metrics"></small></div>
    <div class="orch-tools"><h4></h4><button type="button" data-orch-clear-filter hidden>전체 보기</button>
      <button type="button" data-orch-follow aria-pressed="true" title="최근 활동을 자동으로 표시합니다">${icon('history', 13)}최신 따라가기</button>
    </div>
    <div class="orch-disconnected" hidden role="status"></div>
    <div class="orch-list" tabindex="0" aria-label="전달 및 응답 기록"><ol></ol><p class="orch-empty"></p></div>
    <div class="orch-controls" hidden>
      <div class="orch-action"><button type="button" data-orch-pause></button><button type="button" data-orch-compose aria-expanded="false">${icon('chat', 14)}다음 지시</button></div>
      <p class="orch-note"></p>
      <div data-live-questions aria-live="polite"></div>
      <div class="orch-editor" hidden>
        <div class="orch-action"><select aria-label="다음 지시를 받을 대기 역할"></select><button type="button" data-orch-cancel>등록 취소</button></div>
        <p class="orch-pending"></p>
        <textarea aria-label="다음 호출에 전달할 지시" placeholder="다음 호출에 전달할 지시를 작성하세요" rows="2" maxlength="2048" spellcheck="false"></textarea>
        <div class="orch-action"><small>선택한 모델에 전송 · 비밀 정보 제외</small><button type="button" data-orch-submit class="primary">${icon('send', 14)}지시 등록</button></div>
      </div>
      <details data-check-revision hidden><summary>검사 중 지시 변경</summary>
        <label>재작업 범위<select data-check-scope></select></label>
        <label>새 요구사항<textarea data-check-goal rows="2" maxlength="1536"></textarea></label>
        <button type="button" data-change-check>수신자와 재실행 범위 검토</button>
      </details>
      <details class="orch-consult" hidden></details>
      <details class="orch-paid" hidden><summary>PC에서 유료 API 자문을 받아 로컬 역할에 예약</summary>
        <p>PC 터미널에서 실행하세요. 매 전송마다 내용을 확인하고 비용에 동의해야 합니다. 예약 후 배정 재개 전까지 지시를 편집하거나 취소할 수 있습니다.</p>
        <pre style="white-space:pre-wrap;overflow-wrap:anywhere"></pre>
      </details>
      <details class="orch-meter"><summary>토큰 사용량에 따라 배정 보류</summary>
        <p>이번 실행 구간의 보고된 입출력 합계가 기준에 도달하거나 사용량이 누락되면 다음 배정부터 멈춥니다. 진행 중인 호출은 계속됩니다.</p>
        <div class="orch-action"><input type="number" data-token-limit min="1" max="100000000" step="1" aria-label="누적 토큰 기준" placeholder="누적 토큰">
        <button type="button" data-meter-set>설정</button><button type="button" data-meter-off>해제</button></div>
      </details>
    </div>
    <details data-shared-rules hidden><summary></summary><ol></ol></details>
    <p class="orch-hint"></p>
  </section>`
}

export function createOrchestration({ root, get, post, toast, onEvents, pick, viewAttempt, readOnly, onUnavailable }) {
  root.innerHTML = scaffold()
  const $ = (s) => root.querySelector(s)
  const diagram = $('.orch-diagram'),
    list = $('.orch-list'),
    rows = $('ol'),
    select = $('select'),
    input = $('textarea')
  const followButton = $('[data-orch-follow]'),
    pause = $('[data-orch-pause]'),
    compose = $('[data-orch-compose]')
  const editor = $('.orch-editor'),
    submit = $('[data-orch-submit]'),
    cancel = $('[data-orch-cancel]')
  const warn = $('.orch-disconnected'),
    channels = [...root.querySelectorAll('[data-orch-channel]')]
  const drafts = new Map()
  const showConsult = consultation($('.orch-consult'), act, draft, toast)
  let run = null,
    transfers = [],
    sessions = [],
    live = null,
    manual = false,
    filter = '',
    target = '',
    follow = true,
    opened = false
  let serial = 0,
    loading = false,
    busy = false,
    closed = false,
    offline = false,
    commandError = '',
    lastGraph = '',
    lastRows = new Map()
  function following(value) {
    follow = value
    followButton.setAttribute('aria-pressed', String(follow))
    if (follow) list.scrollTop = list.scrollHeight
  }
  function resetList() {
    filter = ''
    lastRows.clear()
    rows.replaceChildren()
    following(true)
  }
  function channel(cli) {
    if (cli === manual) return
    manual = cli
    resetList()
  }
  function drawRows(m) {
    const next = new Map()
    let after = rows.firstElementChild
    for (const x of m.events) {
      const key = rowsKey(x)
      let row = lastRows.get(key)
      if (!row) {
        const template = document.createElement('template')
        template.innerHTML = timelineRow(m, x)
        row = template.content.firstElementChild
      }
      if (row !== after) rows.insertBefore(row, after)
      after = row.nextElementSibling
      next.set(key, row)
    }
    while (after) {
      const node = after
      after = node.nextElementSibling
      node.remove()
    }
    lastRows = next
    const empty = $('.orch-empty')
    empty.hidden = m.events.length > 0
    if (!empty.hidden) empty.textContent = blank(manual, !!run, filter)
    if (follow) following(true)
  }
  function choose(id) {
    target = id
    select.value = target
    input.value = drafts.get(target) || ''
  }
  function readiness() {
    const unavailable = !target || !live?.editable.includes(target)
    const locked = busy || offline || unavailable
    cancel.disabled = locked
    input.readOnly = locked
    submit.disabled = locked || !input.value.trim() || input.value.length > 2048
  }
  function controls(m) {
    const box = $('.orch-controls')
    box.hidden = manual || !live?.controllable || !!readOnly?.()
    if (box.hidden) {
      $('.orch-pending').textContent = ''
      return
    }
    const { editable, pending, paused, pausing, waiting } = live
    const held = paused || pausing
    const revision=$('[data-check-revision]')
    const choices=live.checkRevision?.options||[]
    revision.hidden=!choices.length
    if (choices.length) {
      const target=$('[data-check-scope]')
      const options=checkRevisionChoices(choices)
      if (target.dataset.snapshot!==options) target.innerHTML=target.dataset.snapshot=options
      $('[data-change-check]').disabled=busy||offline
    }
    const questions=$('[data-live-questions]')
    const questionSet=(live.questions||[]).map(q=>[q.questionId,q.resumeUntil,...(q.options||[]).map(o=>o.digest)].join('/')).join('|')+String(!!live.sharedAllowed)
    if(questions.dataset.ids!==questionSet){
      const drafts=new Map([...questions.querySelectorAll('textarea')].map(el=>[el.dataset.id,el.value]))
      questions.dataset.ids=questionSet
      questions.innerHTML=(live.questions||[]).map(q=>`<article class="card">
        <strong>${e(roleName(q.role))} · 답변 필요</strong><p>${e(q.question)}</p>
        <button type="button" data-desk="board" data-desk-question="${e(q.questionId)}" data-desk-role="${e(q.role)}">결정 보드에 기록…</button>
        <label>같은 역할에 답변 · ${e(new Date(q.expiresAt).toLocaleTimeString())}까지
          <textarea rows="2" data-id="${e(q.questionId)}" maxlength="1536">${e(drafts.get(q.questionId)||'')}</textarea></label>
        <p class="note">같은 모델에 한 번 더 요청합니다. 나중에 답하려면 보류 후 재시도하세요.</p>
        <button type="button" data-answer-role="${e(q.questionId)}">답변하고 계속</button>
        ${q.resumeCodex?`<p>Codex 대화 연결 · ${e(new Date(Math.min(Date.parse(q.resumeUntil),Date.parse(q.expiresAt))).toLocaleTimeString())}까지</p>
          <button type="button" data-resume-codex="${e(q.questionId)}">이 역할의 Codex 저장 대화 재개 및 답변 전송</button>
          <button type="button" data-disconnect-codex="${e(q.questionId)}">저장 대화 연결 해제</button>`:''}
        ${q.options?.length ? `<label>변경할 범위<select data-dependent-scope>${dependentChoices(q)}</select></label>
          <button type="button" data-dependent-role="${e(q.questionId)}">선택한 범위만 변경…</button>` : ''}
        ${live.sharedAllowed ? `<button type="button" data-share-role="${e(q.questionId)}">공통 규칙으로 변경…</button>` : ''}
        <button type="button" data-defer-role="${e(q.questionId)}">보류</button></article>`).join('')
    }
    for(const b of questions.querySelectorAll('button')) b.disabled=busy||offline
    // Keep unsent drafts tied to their original provider even if the role
    // starts executing while the user is still typing.
    const missed = target && !editable.includes(target) && !!drafts.get(target)
    const disabled = offline || busy
    const token = $('[data-token-limit]')
    const {tokenLimit,reason}=live.budget || {}
    token.placeholder = tokenLimit ? tokenLimit.toLocaleString()+' 사용 중' : '누적 토큰'
    $('.orch-meter summary').textContent = reason ? reason + ' · 기준 수정' :
      tokenLimit ? '누적 '+tokenLimit.toLocaleString()+' 토큰에서 보류' : '토큰 사용량에 따라 배정 보류'
    $('[data-meter-set]').disabled=disabled||live.consulting
    $('[data-meter-off]').disabled=disabled||live.consulting||!tokenLimit
    showConsult(live, m, disabled)
    const paid=$('.orch-paid')
    const destinations=paused&&!disabled?(live.adviceDestinations??[]):[]
    paid.hidden=!destinations.length
    paid.querySelector('pre').textContent=destinations.map(k=>pcCommand+' advise '+live.runId+' role:'+k).join('\n')
    pause.disabled = disabled || live.consulting
    pause.innerHTML = held ? icon('play', 14) + (pausing ? '정지 요청 해제' : '배정 재개') : icon('pause', 14) + '일시정지'
    pause.classList.toggle('primary', held)
    compose.disabled = disabled || (!editable.length && !missed)
    editor.hidden = !opened || (!editable.length && !missed)
    compose.setAttribute('aria-expanded', String(!editor.hidden))
    $('.orch-note').textContent = pausing
      ? '정지 중 · 실행이 끝나기를 기다리는 작업 '+live.draining.map(id=>m.names(id)||id).join(', ')
      : paused
      ? waiting.length
        ? '일시정지 · 재개 대기 ' + waiting.map(id=>m.names(id)||id).join(', ')
        : '새 모델 호출과 검사·훅 실행을 보류했습니다.'
      : editable.length
        ? '실행 중인 호출은 유지하고 다음 모델 호출부터 제어합니다.'
        : '현재 추가 지시를 받을 대기 역할이 없습니다.'
    if (editor.hidden) return
    if (missed)
      $('.orch-note').textContent = '작성 중에 해당 역할이 배정되었습니다. 초안은 전송되지 않았습니다.'
    const options = (missed ? [target, ...editable] : editable)
      .map((id) => {
        const x = m.roles.find((role) => role.id === id)
        return `<option value="${e(id)}">${e(x ? description(x) : m.names(id))}${!editable.includes(id) ? ' · 배정 완료' : own(pending, id) ? ' · 지시 있음' : ''}</option>`
      })
      .join('')
    if (select.dataset.options !== options) {
      select.innerHTML = options
      select.dataset.options = options
    }
    if (!missed && !editable.includes(target)) choose(availableTarget(m.roles, editable))
    select.value = target
    select.disabled = disabled
    const note = own(pending, target)
    $('.orch-pending').hidden = cancel.hidden = !note
    $('.orch-pending').textContent = note ? '등록된 지시 · ' + note : ''
    submit.innerHTML = icon('send', 14) + (note ? '지시 교체' : '지시 등록')
    readiness()
  }
  function render() {
    if (closed) return
    const m = flowModel({ run, live, sessions, transfers, filter, manual, allNodes:true })
    for (const b of channels)
      b.setAttribute('aria-pressed', String((b.dataset.orchChannel === 'cli') === manual))
    const connected = m.roles.filter((x) => x.state === 'open').length
    const state = manual
      ? '열린 CLI ' + connected + '개'
      : m.preview
        ? '기본 협업 구성'
        : live?.revising ? '공통 지시 반영 중' : live?.pausing ? '정지 중' : live?.paused
          ? '일시정지'
          : label(run.state)
    const extra = manual
      ? '사용자 직접 제어'
      : m.preview
        ? '실행 전'
        : offline
          ? '연결 대기'
          : live?.active
            ? '실시간 기록'
            : '실행 기록'
    $('.orch-status').innerHTML = `<span>${state}</span><small>${extra}</small>`
    $('.orch-metrics').textContent = manual ? '' : liveMetrics(run, live, m)
    const shared=$('[data-shared-rules]')
    const rules=manual ? [] : live?.sharedRules || []
    shared.hidden=!rules.length
    shared.querySelector('summary').textContent='공통 요구사항 · '+rules.length+'건'
    const list=rules.map((text,i)=>`<li class="prose"><strong>v${i+1} · ${e(live.sharedScopes?.[i]?.join(', ')||'전체')}</strong><br>${e(text)}</li>`).join('')
    if(shared.querySelector('ol').innerHTML!==list)shared.querySelector('ol').innerHTML=list
    const graph = flowDiagram(m)
    if (graph !== lastGraph) {
      const position = diagram.scrollLeft
      const focus = diagram.contains(document.activeElement)
        ? document.activeElement.dataset.orchFilter
        : null
      diagram.innerHTML = graph
      $('.orch-rail').style.minWidth = m.roles.length * 80 + 'px'
      lastGraph = graph
      diagram.scrollLeft = position
      if (focus)
        [...diagram.querySelectorAll('button')]
          .find((b) => b.dataset.orchFilter === focus)
          ?.focus({ preventScroll: true })
    }
    $('.orch-tools h4').textContent =
      (filter ? m.names(filter) : manual ? '직접 전달' : '대화와 전달') + ' · ' + m.events.length
    $('[data-orch-clear-filter]').hidden = !filter
    warn.hidden = manual || (!offline && !commandError)
    if (!offline) warn.textContent = commandError
    const hint = $('.orch-hint')
    hint.hidden = !manual && !!live?.controllable && !readOnly?.()
    hint.textContent = !manual&&readOnly?.()?'참여 창에서 현재 회차로 복귀하면 지시와 질문 응답을 사용할 수 있습니다.':manual
      ? '전달한 텍스트는 대상 CLI에서 확인 후 직접 제출하세요.'
      : '역할을 눌러 기록을 좁히고, 항목을 펼쳐 내용과 파일을 확인하세요.'
    controls(m)
    drawRows(m)
  }
  function receive(next) {
    if (next.runId !== run?.id || next.revision < (live?.revision ?? 0)) return
    live = next
    offline = false
    onEvents?.(next)
  }
  const endpoint = () => '/runs/' + encodeURIComponent(run.id) + '/live'
  async function poll(force = false) {
    if (closed || !run?.team || loading || busy || (!force && document.hidden)) return
    if (!force && live && !live.active && !liveKinds.includes(run.state)) return
    const current = serial
    loading = true
    try {
      const next = await get(endpoint())
      if (current === serial) receive(next)
    } catch (err) {
      if (current === serial) {
        offline = true
        onUnavailable?.(run?.id)
        warn.textContent = '실시간 기록 연결 실패 · ' + failure(err)
      }
    } finally {
      if (current === serial) {
        loading = false
        render()
      }
    }
  }
  async function act(action, fields = {}) {
    if (closed || busy || offline || !live?.controllable || readOnly?.()) return
    const body = { revision: live.revision, action, ...fields }
    if (action === 'instruct' || action === 'clear') {
      if (!live.editable.includes(target)) return
      body.role = target
      if (action === 'instruct') {
        body.text = input.value.trim()
        if (!body.text || input.value.length > 2048) return
      }
    }
    // A pending GET must never overwrite the result of an operator command.
    const current = ++serial
    busy = true
    commandError = ''
    loading = false
    render()
    try {
      const next = await post(endpoint(), body)
      if (current !== serial) return
      if (action === 'instruct') {
        drafts.delete(target)
        input.value = ''
      }
      receive(next)
      return true
    } catch (err) {
      if (current === serial) {
        commandError =
          err.message === 'STALE_LIVE_CONTROL' && action === 'instruct'
            ? '배정 상태가 바뀌어 지시를 보내지 않았습니다. 초안은 유지됩니다. 대상을 확인한 뒤 다시 등록하세요.'
            : failure(err)
        toast(commandError)
      }
    } finally {
      if (current === serial) {
        busy = false
        render()
        void poll(true)
      }
    }
  }
  function draft(role, text) {
    if (
      readOnly?.() ||
      closed ||
      busy ||
      offline ||
      !live?.controllable ||
      !live.editable.length ||
      !text?.trim() ||
      text.length > 2048
    )
      return false
    const id = availableTarget(runRoles(run, live), live.editable, role)
    if (drafts.get(id)) return false
    channel(false)
    opened = true
    drafts.set(id, text)
    choose(id)
    render()
    input.focus()
    return true
  }
  function update(data) {
    if (closed) return
    const id = run?.id,
      state = run?.state,
      hadTeam = !!run?.team,
      hadSessions = !!sessions.length,
      previous = transfers.at(-1)?.seq
    if ('run' in data) run = data.run
    if (data.transfers) transfers = [...data.transfers]
    if (data.sessions) sessions = [...data.sessions]
    if (run?.id !== id) {
      serial++
      loading = busy = offline = opened = false
      commandError = ''
      live = null
      drafts.clear()
      $('[data-check-goal]').value=''
      $('[data-check-revision]').open=false
      $('[data-token-limit]').value=''
      $('.orch-meter').open=false
      choose('')
      channel(!run && !!sessions.length)
      resetList()
    } else if (transfers.length && transfers.at(-1).seq !== previous && transfers.at(-1).kind === 'transfer')
      channel(true)
    else if (!run && hadSessions && !sessions.length && !transfers.length) channel(false)
    else if (!run && !hadSessions && sessions.length) channel(true)
    render()
    if (run?.id !== id || run?.state !== state || hadTeam !== !!run?.team) void poll(true)
  }
  function click(event) {
    const row=event.target.closest('[data-event-role]')
    if(!manual && row?.dataset.eventRole && run){
      const {eventRole:id,eventAttempt:attempt}=row.dataset
      if(attempt && run.team?.roles[id] && run.team.roles[id].attemptId!==attempt){
        if(viewAttempt&&run.team.attempts?.some(actor=>actor.id===id&&actor.attemptId===attempt))
          return viewAttempt(run.id,id,attempt)
        toast('이전 시도의 기록입니다. 현재 호출로 개입 대상을 바꾸지 않았습니다.')
        return
      }
      pick?.(run.id,id)
    }
    const button = event.target.closest('button')
    if (!button || button.disabled) return
    if(readOnly?.()&&button.closest('.orch-controls'))return
    const d = button.dataset
    if ('changeCheck' in d) {
      const revision=live?.checkRevision
      const option=revision?.options.find(o=>o.digest===$('[data-check-scope]').value)
      const field=$('[data-check-goal]')
      const text=field.value.trim()
      if (!text) return field.focus()
      if (!option || !confirmCheckRevision(option,text)) return
      return void act('reviseCheck',{stateVersion:revision.stateVersion,audience:option.digest,text})
        .then(sent=>{if(sent && field.value.trim()===text)field.value=''})
    }
    if(d.disconnectCodex){
      const q=live?.questions?.find(x=>x.questionId===d.disconnectCodex&&x.resumeCodex)
      if(!q||!window.confirm('이 질문에서 이전 대화를 재개할 권한을 해제합니다. Codex 자체 기록은 유지되며 답변은 새 시도로 보낼 수 있습니다. 계속할까요?'))return
      button.disabled=true
      return void post('/runs/'+live.runId+'/console',{action:'disconnectQuestion',role:q.role,attempt:q.attempt,questionId:q.questionId})
        .then(()=>toast('이전 대화와의 연결을 해제했습니다.')).catch(err=>{button.disabled=false;toast(err.message)})
    }
    if(d.answerRole || d.shareRole || d.deferRole || d.dependentRole||d.resumeCodex){
      const questionId=d.answerRole||d.shareRole||d.deferRole||d.dependentRole||d.resumeCodex
      const q=live?.questions?.find(x=>x.questionId===questionId)
      if(!q)return
      const fields={role:q.role,attempt:q.attempt,questionId}
      if(d.deferRole)return void act('deferRole',fields)
      const textarea=button.closest('article').querySelector('textarea')
      if(!textarea.value.trim())return textarea.focus()
      const text=textarea.value.trim()
      if(d.resumeCodex){
        if(!q.resumeCodex)return toast('저장 대화를 재개할 수 없습니다.')
        return void act('answerRole',{...fields,text,scope:'role',resumeCodex:true})
      }
      if(d.dependentRole) {
        const audience=button.closest('article').querySelector('[data-dependent-scope]').value
        const option=q.options?.find(o=>o.digest===audience)
        if(!option||!confirmTeamAnswer(live,text,option))return
        return void act('answerRole',{...fields,text,scope:'dependent',audience})
      }
      if(d.shareRole && !confirmTeamAnswer(live,text))return
      return void act('answerRole',{...fields,text,scope:d.shareRole?'shared':'role'})
    }
    if ('meterOff' in d) return void act('meter',{limit:0})
    if ('meterSet' in d) {
      const token=$('[data-token-limit]')
      if (!token.value || !token.reportValidity()) return token.focus()
      return void act('meter',{limit:token.valueAsNumber})
    }
    if (d.orchChannel) channel(d.orchChannel === 'cli')
    else if ('orchFilter' in d || 'orchClearFilter' in d) {
      filter = filter === d.orchFilter ? '' : d.orchFilter || ''
      if(!manual && filter)pick?.(run?.id,filter)
      following(true)
    } else if (button === followButton) following(!follow)
    else if (button === compose) {
      opened = !opened
      if (opened && live?.editable.includes(filter)) choose(filter)
    } else if (button === pause) return void act(live.paused || live.pausing ? 'resume' : 'pause')
    else if (button === submit) return void act('instruct')
    else if (button === cancel) return void act('clear')
    else return
    render()
    if (button === compose && opened) input.focus()
  }
  $('.orch-pane').addEventListener('click', click)
  list.addEventListener('scroll', () => {
    if (follow && list.scrollTop + list.clientHeight < list.scrollHeight - 8) following(false)
  })
  list.addEventListener('click', (event) => {
    if (event.target.closest('summary')) following(false)
  })
  select.addEventListener('change', () => {
    choose(select.value)
    render()
  })
  input.addEventListener('input', () => {
    drafts.set(target, input.value)
    readiness()
  })
  const timer = setInterval(() => {
    if (document.hidden) return
    if (lastGraph.includes('orch-moving')) render()
    void poll()
  }, 750)
  render()
  return {
    update,
    draft,
    focusRole(id){
      if(closed || manual || !run?.team)return
      const next=Object.hasOwn(run.team.roles,id)||run.input.graph?.nodes.some(n=>n.id===id)?id:''
      if(next!==filter){
        filter=next
        following(true)
        render()
        const tile=[...diagram.querySelectorAll('button')].find(b=>b.dataset.orchFilter===next)
        if(tile)diagram.scrollLeft=tile.offsetLeft-diagram.clientWidth/2+tile.offsetWidth/2
      }
    },
    destroy() {
      closed = true
      serial++
      clearInterval(timer)
      drafts.clear()
      root.replaceChildren()
    },
  }
}

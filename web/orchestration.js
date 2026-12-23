import { defaultOllamaModel } from './graph.js'
import { e, errorText, icon, label, providers, roleName, size, stamp, tone } from './ui.js'
import { kindsKO, rolesKO } from './canvas-model.js'

const presets = [
  ['plan', 'ollama', defaultOllamaModel],
  ['code', 'codex'],
  ['test', 'claude'],
  ['review', 'codex'],
]
const kinds = {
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
const sent = (x) => x.kind === 'send' || x.kind === 'check' || x.kind === 'transfer'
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
function runRoles(run, live) {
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
      from: [],
      to: item.id,
      state: item.state,
      text: typeof item.detail === 'string' ? item.detail : '',
      files: [],
    }))
    .filter((x) => !details.has(x.role))
  return [...records, ...(live?.events || [])].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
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
  filter = '',
  now = Date.now(),
}) {
  const roles = manual ? manualRoles(sessions) : runRoles(run, live)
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
    x.state && label(x.state),
    title && e(title),
    files.length ? e(files.length) + (x.kind === 'check' ? '개 테스트' : '개 파일 표시') : '',
    Number.isFinite(x.bytes) ? (x.kind === 'send' ? '지시·파일 ' : '') + size(x.bytes) : '',
  ].filter(Boolean)
  const head = `<span class="orch-glyph">${icon(symbol, 14)}</span><span class="orch-message"><span class="orch-route"><b title="${e(path)}">${e(path)}</b><small>${e(kind)}</small></span>${info.length ? `<span class="orch-info">${info.join(' · ')}</span>` : ''}${text ? `<span class="orch-preview">${e(text)}</span>` : ''}</span><time>${stamp(x.at)}</time>`
  const body = `${text ? `<p>${e(text)}</p>` : ''}${files.length ? `<ul>${files.map((f) => `<li>${icon('file', 12)} ${e(f)}</li>`).join('')}</ul>` : ''}`
  return `<li class="orch-row" data-kind="${e(x.kind)}">${body ? `<details><summary>${head}</summary><div class="orch-body">${body}</div></details>` : `<div class="orch-flat">${head}</div>`}</li>`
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
  STALE_LIVE_CONTROL: '다른 곳에서 지시나 배정 상태가 바뀌었습니다. 최신 상태를 확인하세요.',
  LIVE_CONTROL_DENIED: '이 실행은 PC에서 실시간 지시를 받을 수 없습니다.',
  LIVE_CONTROL_CLOSED: '실행이 종료되었습니다.',
  ROLE_NOT_QUEUED: '이미 배정된 역할입니다. 대기 중인 역할을 선택하세요.',
}
const failure = (err) => own(reasons, err.message) || errorText(err.message)

function scaffold() {
  return `<section class="orch-pane" aria-label="협업 흐름">
    <header class="orch-head"><h3>${icon('flow', 16)}협업 흐름</h3>
      <div class="orch-source" role="group" aria-label="활동 출처"><button type="button" data-orch-channel="run">워크플로우</button><button type="button" data-orch-channel="cli">직접 CLI</button></div>
    </header>
    <div class="orch-map"><div class="orch-status"></div><div class="orch-diagram"></div></div>
    <div class="orch-tools"><h4></h4><button type="button" data-orch-clear-filter hidden>전체 보기</button>
      <button type="button" data-orch-follow aria-pressed="true" title="최근 활동을 자동으로 표시합니다">${icon('history', 13)}최신 따라가기</button>
    </div>
    <div class="orch-disconnected" hidden role="status"></div>
    <div class="orch-list" tabindex="0" aria-label="전달 및 응답 기록"><ol></ol><p class="orch-empty"></p></div>
    <div class="orch-controls" hidden>
      <div class="orch-action"><button type="button" data-orch-pause></button><button type="button" data-orch-compose aria-expanded="false">${icon('chat', 14)}다음 지시</button></div>
      <p class="orch-note"></p>
      <div class="orch-editor" hidden>
        <div class="orch-action"><select aria-label="다음 지시를 받을 대기 역할"></select><button type="button" data-orch-cancel>등록 취소</button></div>
        <p class="orch-pending"></p>
        <textarea aria-label="다음 호출에 전달할 지시" placeholder="다음 호출에 전달할 지시를 작성하세요" rows="2" maxlength="2048" spellcheck="false"></textarea>
        <div class="orch-action"><small>선택한 모델에 전송 · 비밀 정보 제외</small><button type="button" data-orch-submit class="primary">${icon('send', 14)}지시 등록</button></div>
      </div>
    </div>
    <p class="orch-hint"></p>
  </section>`
}

export function createOrchestration({ root, get, post, toast, onEvents }) {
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
    box.hidden = manual || !live?.controllable
    if (box.hidden) {
      $('.orch-pending').textContent = ''
      return
    }
    const { editable, pending, paused, waiting } = live
    // Keep unsent drafts tied to their original provider even if the role
    // starts executing while the user is still typing.
    const missed = target && !editable.includes(target) && !!drafts.get(target)
    const disabled = offline || busy
    pause.disabled = disabled || (!paused && !editable.length)
    pause.innerHTML = paused ? icon('play', 14) + '배정 재개' : icon('pause', 14) + '다음 배정 일시정지'
    pause.classList.toggle('primary', paused)
    compose.disabled = disabled || (!editable.length && !missed)
    editor.hidden = !opened || (!editable.length && !missed)
    compose.setAttribute('aria-expanded', String(!editor.hidden))
    $('.orch-note').textContent = paused
      ? waiting.length
        ? '배정 보류 중 · ' + waiting.map(m.names).join(', ')
        : '다음 모델 호출부터 멈춥니다. 진행 중인 호출은 계속됩니다.'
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
    const m = flowModel({ run, live, sessions, transfers, filter, manual })
    for (const b of channels)
      b.setAttribute('aria-pressed', String((b.dataset.orchChannel === 'cli') === manual))
    const connected = m.roles.filter((x) => x.state === 'open').length
    const state = manual
      ? '열린 CLI ' + connected + '개'
      : m.preview
        ? '기본 협업 구성'
        : live?.paused
          ? '다음 배정 보류 중'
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
    hint.hidden = !manual && !!live?.controllable
    hint.textContent = manual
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
        warn.textContent = '실시간 기록 연결 실패 · ' + failure(err)
      }
    } finally {
      if (current === serial) {
        loading = false
        render()
      }
    }
  }
  async function act(action) {
    if (closed || busy || offline || !live?.controllable) return
    const body = { revision: live.revision, action }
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
    const button = event.target.closest('button')
    if (!button || button.disabled) return
    const d = button.dataset
    if (d.orchChannel) channel(d.orchChannel === 'cli')
    else if ('orchFilter' in d || 'orchClearFilter' in d) {
      filter = filter === d.orchFilter ? '' : d.orchFilter || ''
      following(true)
    } else if (button === followButton) following(!follow)
    else if (button === compose) {
      opened = !opened
      if (opened && live?.editable.includes(filter)) choose(filter)
    } else if (button === pause) return void act(live.paused ? 'resume' : 'pause')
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
    destroy() {
      closed = true
      serial++
      clearInterval(timer)
      drafts.clear()
      root.replaceChildren()
    },
  }
}

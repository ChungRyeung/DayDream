import { e, tasks, split, errorText, button, ib, json, fold, providers } from './ui.js'
import {
  fresh,
  normalize,
  detected,
  compose,
  launchPane,
  buildInput,
  launchPreview,
  defaultModelFor,
  probeRoles,
} from './launch.js'
import { intent, pendingCard } from './pc-outbox.js'
import { rail, aside, focus } from './views.js'
import { inspector } from './inspector.js'
import { runAction, roleSkills } from './actions.js'

import { canvasEditor } from './canvas.js'
import { remotePanel } from './pc-remote.js'
import { skillPanel } from './skills.js'
import { botPanel } from './bots.js'
import { createStudio } from './studio.js'
import { ttyHeaders, ttyPicker } from './tty-picker.js'

const $ = (q) => document.querySelector(q)
const ticket = location.hash.slice(1)
if (location.hash || location.search) history.replaceState(null, '', location.pathname)
const media = matchMedia('(max-width: 1023px)')
const positions = new Map()
const selections = new Map()
const shell = $('#shell'),
  modal = $('#modal'),
  notice = $('#notice'),
  banner = $('#offline')
const s = {
  runs: [],
  questions: [],
  pending: [],
  run: null,
  d: fresh(),
  role: 'code',
  tab: 0,
  mode: 0,
  filter: 'all',
  query: '',
  search: false,
  mobile: media.matches,
  section: 'main',
  hidden: localStorage.canvasPane === 'hidden',
  light: localStorage.canvasTheme === 'light',
  offline: false,
  drafts: new Map(),
  diffMode: 'role',
  detail: {},
  gray: localStorage.canvasDiff === 'gray',
  collapse: false,
  freeze: false,
}
let features = new Set()
let token = sessionStorage.canvasToken,
  busy = false,
  polling = false,
  revision = 0,
  detailId = 0,
  cacheKey = '',
  timer,
  submit
const toast = (msg) => {
  clearTimeout(timer)
  notice.textContent = msg
  timer = setTimeout(() => (notice.textContent = ''), 4000)
}
function signedOut() {
  studio.reset()
  sessionStorage.removeItem('canvasToken')
  token = null
  shell.hidden = true
  editor.hide()
  modal.close()
  banner.hidden = true
  $('#auth').hidden = false
  $('#auth-text').innerHTML =
    '이 PC에서 DayDream을 연결하세요. 프로젝트 루트에서 데몬을 시작한 뒤 새 링크를 열어 주세요.<pre>.\\daydream.cmd up\n.\\daydream.cmd ui</pre>로그인 링크는 한 번만 사용할 수 있습니다.'
}
function offline(message) {
  s.offline = !!message
  banner.hidden = !message
  banner.textContent = message ?? ''
}
async function request(path, body, record = false, interactive = []) {
  if (record && s.offline) throw Error('연결 상태와 이전 요청을 먼저 확인하세요.')
  const headers = { 'X-Canvas': token, ...ttyHeaders(path, body, interactive) }
  const key = crypto.randomUUID()
  if (body) {
    headers['Content-Type'] = 'application/json'
    headers['Idempotency-Key'] = key
  }
  const serialized = body ? JSON.stringify(body) : undefined
  const journal = record ? await intent(key, path, serialized) : null
  if (journal) {
    await request('/ui/outbox', journal)
    headers['X-Canvas-Recorded'] = '1'
  }
  let response, value
  try {
    response = await fetch('/api' + path, {
      method: body ? 'POST' : 'GET',
      keepalive: path === '/studio/close',
      headers,
      cache: 'no-store',
      redirect: 'error',
      body: serialized,
    })
    value = await response.json()
  } catch {
    offline('연결이 끊겼습니다. 기록을 다시 확인하고 있습니다.')
    throw Error('OFFLINE')
  }
  if (response.status === 401) signedOut()
  if (journal && response.status < 500 && response.status !== 401) {
    try {
      await request('/ui/outbox/ack', { key, hash: journal.hash })
    } catch {
      offline('응답은 받았지만 확인 기록을 갱신하지 못했습니다. 미확인 요청에서 확인하세요.')
    }
  }
  if (!response.ok) throw Error(value.error || String(response.status))
  return value
}
const get = (path) => request(path)
// These writes use the same durable receipts as runs, without closing the canvas editor.
const recordedEdits = new Set([
  '/flows',
  '/flows/memory/pin',
  '/flows/memory/forget',
  '/subflows',
  '/subflows/copy',
])
const post = (path, body) => request(path, body, recordedEdits.has(path))
const remote = remotePanel({ modal, dialog, get, post })
const skills = skillPanel({
  modal,
  dialog,
  post,
  write: (path, body) => request(path, body, true),
  folders: () =>
    [editor.workspace(), s.run?.input?.dir, s.d?.dir, ...s.runs.map((r) => r.input.dir)].filter(Boolean),
  toast,
})
const bots = botPanel({
  modal,
  dialog,
  get,
  post,
  write: (path, body) => request(path, body, true),
  folders: () =>
    [editor.workspace(), s.run?.input?.dir, s.d?.dir, ...s.runs.map((r) => r.input.dir)].filter(Boolean),
  async openRun(id) {
    await refresh(true)
    if (!s.runs.some((r) => r.id === id)) throw Error('연결된 실행을 찾을 수 없습니다.')
    modal.close()
    editor.hide()
    sessionStorage.acCanvas = 'focus'
    select(id)
    paint()
  },
})
const editor = canvasEditor($('#canvas'), {
  get,
  post,
  mutate,
  openStudio: () => studio.open(true),
  modal,
  dialog,
  toast,
  light: () => s.light,
  current: () => s.run,
  select: async (id) => {
    await refresh(true)
    select(id)
    paint()
  },
  focus: (id) => {
    if (id && s.run && tasks(s.run)[id]) chooseRole(id)
    paint()
  },
})
const studio = createStudio({
  root: $('#studio'),
  get,
  post,
  toast,
  runs: () => s.runs,
  current: () => s.run,
  focus: (id) => {
    editor.hide()
    sessionStorage.acCanvas = 'focus'
    select(id)
    s.mode = 2
    paint()
    $('#decision-card')?.focus()
    $('#decision-card')?.scrollIntoView({ block: 'start' })
  },
  canvas: () => (editor.isOpen() ? undefined : editor.open()),
})
async function mutate(path, body, message = '요청을 처리했습니다.', open = false, interactive = []) {
  const result = await request(path, body, true, interactive)
  modal.close()
  toast(message)
  if (open && result?.id) {
    s.runs = [result, ...s.runs.filter((r) => r.id !== result.id)]
    select(result.id)
  }
  await refresh(true)
  // Canvas launches open the graph before bringing its live sessions forward.
  if (open && interactive.length && path === '/runs' && result?.id) studio.open(true)
  return result
}
function dialog(title, html, action, fn, css = 'primary') {
  submit = fn
  modal.innerHTML = `<header class="bar"><h2 id="modal-heading">${e(title)}</h2>${ib('close', '창 닫기', 'close')}</header><div class="scroll modal-body">${html}</div><footer class="modal-foot"><span id="failure" class="bad" role="alert"></span><div class="actions">${button('close', action ? '취소' : '닫기')}${action ? button('submit', action, '', css) : ''}</div></footer>`
  if (!modal.open) modal.showModal()
  modal.querySelector('[autofocus],button[data-act=close]')?.focus()
  modal.querySelector('[autofocus]')?.focus()
}
function render(target, html) {
  if (target.dataset.initial && target._html === html) return
  const area = target.querySelector('[data-scroll]')
  if (area && area.clientHeight) {
    positions.set(area.dataset.scroll, [area.scrollTop, area.scrollLeft])
    if (positions.size > 128) positions.delete(positions.keys().next().value)
  }
  const focused = document.activeElement
  const ref = target.contains(focused) ? focused : null
  const cursor = ref && ref.selectionStart != null ? [ref.selectionStart, ref.selectionEnd] : null
  const folds = area
    ? [...area.querySelectorAll('details')].map((el) => ({
        title: el.querySelector('summary')?.textContent,
        open: el.open,
      }))
    : []
  target.innerHTML = html
  target._html = html
  target.dataset.initial = '1'
  const next = target.querySelector('[data-scroll]')
  if (area && next && next.dataset.scroll === area.dataset.scroll) {
    next.querySelectorAll('details').forEach((el, i) => {
      if (folds[i]?.title === el.querySelector('summary')?.textContent) el.open = folds[i].open
    })
  }
  if (next && positions.has(next.dataset.scroll)) {
    const [top, left] = positions.get(next.dataset.scroll)
    next.scrollTop = top
    next.scrollLeft = left
  }
  if (ref && !modal.open) {
    const replacement = ref.id
      ? document.getElementById(ref.id)
      : [...target.querySelectorAll('button,input,textarea,select')].find(
          (x) => x.tagName === ref.tagName && JSON.stringify(x.dataset) === JSON.stringify(ref.dataset),
        )
    replacement?.focus({ preventScroll: true })
    if (cursor && replacement) replacement.setSelectionRange(...cursor)
  }
}
function theme() {
  document.documentElement.classList.toggle('light', s.light)
  document.documentElement.classList.toggle('gray', s.gray)
}
function paint() {
  theme()
  normalize(s.d)
  shell.dataset.section = s.section
  if (!s.mobile) localStorage.canvasPane = s.hidden ? 'hidden' : 'visible'
  shell.classList.toggle('no-pane', s.hidden)
  render($('#rail'), rail(s))
  render($('#side'), aside(s))
  render($('#main'), s.run ? focus(s) : compose(s.d))
  render($('#pane'), s.run ? inspector(s) : launchPane(s.d, s.mobile))
  if (s.run) {
    const { role, tab, mode, diffMode } = s
    selections.set(s.run.id, { role, tab, mode, diffMode })
    sessionStorage.canvasView = JSON.stringify({ id: s.run.id, role, tab, mode, diffMode })
  }
  updateTime()
  editor.sync(s.run)
  studio.sync()
  if (s.run && !(s.mobile ? s.section !== 'pane' : s.hidden)) void detail()
}
async function detail() {
  const r = s.run,
    tab = s.tab
  if (s.freeze && tab === 1) return
  const key = [r.id, r.stateVersion, r.latestCursor, s.role, tab].join('/')
  if (cacheKey === key) return
  cacheKey = key
  const ticket = ++detailId
  const path = '/runs/' + r.id + '/'
  let data = {}
  try {
    if (tab === 0) {
      if (r.patchHash) data.patch = (await get(path + 'diff')).patch
      if (r.review && r.state === 'waiting_approval') data.final = await get(path + 'final')
    } else if (tab === 1) data.events = await get(path + 'events?after=0')
    else if (tab === 5) data.hooks = await get(path + 'hooks')
    else data.context = await get(path + 'context')
  } catch (err) {
    data.error = errorText(err.message)
  }
  if (ticket !== detailId || s.run?.id !== r.id || s.run.stateVersion !== r.stateVersion || s.tab !== tab)
    return
  if (data.error) cacheKey = ''
  s.detail = data
  render($('#pane'), inspector(s))
}
function select(id) {
  const run = s.runs.find((x) => x.id === id)
  s.run = run || null
  sessionStorage.canvasSelection = run?.id || ''
  s.section = 'main'
  s.hidden = !s.mobile && localStorage.canvasPane === 'hidden'
  s.freeze = false
  s.mode = 0
  s.diffMode = 'role'
  s.tab = run?.patchHash ? 0 : 1
  s.detail = {}
  cacheKey = ''
  detailId++
  if (run) {
    const roles = tasks(run)
    s.role =
      Object.keys(roles).find((k) => roles[k].questionId) ||
      Object.keys(roles).find((k) => roles[k].nodeRole === 'code' || ['code', 'A'].includes(k)) ||
      Object.keys(roles)[0]
    const previous = selections.get(run.id)
    if (previous && roles[previous.role]) Object.assign(s, previous)
    else if (sessionStorage.canvasView) {
      try {
        const { id, role, tab, mode, diffMode } = JSON.parse(sessionStorage.canvasView)
        if (
          id === run.id &&
          Object.hasOwn(roles, role) &&
          Number.isInteger(tab) &&
          tab >= 0 &&
          tab < 6 &&
          [0, 1, 2].includes(mode) &&
          ['role', 'candidate', 'collected', 'final'].includes(diffMode)
        )
          Object.assign(s, { role, tab, mode, diffMode })
      } catch {
        sessionStorage.removeItem('canvasView')
      }
    }
  }
}
async function readDashboard() {
  const [runs, questions, pending] = await Promise.all([
    get('/runs'),
    features.has('personal_bots') ? get('/ui/questions') : [],
    features.has('web_outbox') ? get('/ui/outbox') : [],
  ])
  return { runs, questions, pending }
}
async function showOutbox() {
  s.pending = await get('/ui/outbox')
  dialog('미확인 요청', s.pending.map((row) => pendingCard(row)).join('') || '<p>확인할 요청이 없습니다.</p>')
}
async function refresh(force = false) {
  if (!token || (!force && (polling || busy || document.hidden || modal.open))) return
  const now = ++revision
  polling = true
  try {
    const dashboard = await readDashboard()
    const { runs } = dashboard
    if (now !== revision) return
    const wasOffline = s.offline
    Object.assign(s, dashboard)
    studio.sync()
    let changed = force || wasOffline
    if (s.run) {
      const run = runs.find((x) => x.id === s.run.id)
      if (!run) {
        select()
        changed = true
      } else if (
        run.stateVersion !== s.run.stateVersion ||
        run.latestCursor !== s.run.latestCursor ||
        String(run.allowedActions) !== String(s.run.allowedActions)
      ) {
        if (!s.freeze) s.detail = {}
        s.run = run
        changed = true
      }
    }
    offline()
    if (sessionStorage.canvasPending && !modal.open) {
      const { key } = JSON.parse(sessionStorage.canvasPending)
      let result
      try {
        result = await get('/requests/' + key)
      } catch (err) {
        if (err.message !== 'REQUEST_NOT_FOUND') throw err
      }
      if (result) {
        sessionStorage.removeItem('canvasPending')
        if (result.run) select(result.run.id)
        changed = true
        toast('이전 요청의 처리 기록을 찾았습니다.')
      } else {
        dialog(
          '요청 상태 확인',
          `<p>이전 요청의 응답을 받지 못했습니다. 자동으로 재전송하지 않습니다. 기록과 실제 작업 폴더를 확인하세요.</p><code>${e(key)}</code>`,
          '확인했어요',
          () => {
            sessionStorage.removeItem('canvasPending')
            modal.close()
          },
        )
      }
    }
    if (changed) {
      if (force || wasOffline) cacheKey = ''
      paint()
    } else {
      render($('#side'), aside(s))
      if (s.run && (!cacheKey || s.tab === 3) && !(s.mobile ? s.section !== 'pane' : s.hidden)) {
        if (s.tab === 3) cacheKey = ''
        void detail()
      }
    }
  } catch (err) {
    if (now === revision && token) offline('실행 기록을 불러올 수 없습니다. ' + errorText(err.message))
  } finally {
    polling = false
  }
}
function openPane() {
  s.hidden = false
  s.section = s.mobile ? 'pane' : 'main'
}
function chooseRole(role, tab = 0, mode = 'role') {
  if (role) s.role = role === 'C+T' ? 'code' : role
  s.tab = tab
  s.diffMode = mode
  s.detail = {}
  s.freeze = false
  cacheKey = ''
  detailId++
  openPane()
}
function updateTime() {
  for (const el of document.querySelectorAll('[data-deadline]')) {
    const left = Math.max(0, Date.parse(el.dataset.deadline) - Date.now())
    el.textContent = left ? (left / 1000).toFixed(1) + '초 남음' : '철회 기한 종료'
  }
}
function projectList() {
  const projects = [...new Set(s.runs.map((r) => r.input.dir))]
  dialog(
    '최근 프로젝트',
    projects
      .map((path) => button('select-project', path, 'folder', 'wide', `data-path="${e(path)}"`))
      .join('') || '<p>실행한 프로젝트가 없습니다.</p>',
  )
}
async function probe(d, show) {
  const result = await probeRoles(d, post, show)
  detected(d, result)
  d.project = result.project
  if (show) {
    dialog(
      '제공자 연결 상태',
      '<article class="card"><b>작업본 격리 · 독립 사본</b><p>승인된 파일만 별도로 구성합니다. Git worktree는 공유 참조와 설정에 대한 쓰기 차단을 확인하지 못해 보류 중입니다.</p></article>' +
        result.profiles
          .map(
            (p) =>
              `<article class="card"><div class="row"><b>${e(providers[p.provider] || p.provider)}</b><span class="${p.available ? 'ok' : 'ask'}">${p.available ? (p.provider === 'openai-api' ? '별도 과금 · 인증 미검증' : '사용 가능') : '확인 필요'}</span></div><p>${e(p.reasons.map(errorText).join(' · '))}</p><p class="note">${p.lastReply ? '마지막 응답 · ' + e([p.lastReply.version, p.lastReply.model, p.lastReply.kind, new Date(p.lastReply.at).toLocaleString('ko-KR')].filter(Boolean).join(' · ')) : '이 프로필에서 확인한 응답 기록이 없습니다.'}</p>${fold('모델과 연결 정보', json(p))}</article>`,
          )
          .join(''),
    )
  } else {
    openPane()
    toast('현재 연결과 설치된 자료를 확인했습니다.')
  }
}
async function dispatch(el) {
  const { act, id, key, role, tab, mode, path } = el.dataset
  const d = s.d
  const required = {
    skills: 'skill_management',
    remote: 'mobile_remote',
    bots: 'personal_bots',
    cv: 'canvas',
    canvas: 'canvas',
    'canvas-run': 'canvas',
  }[act]
  if (required && !features.has(required)) throw Error('이 설치 구성에서 사용할 수 없는 기능입니다.')
  switch (act) {
    case 'studio':
      return studio.open()
    case 'refresh-detail':
      cacheKey = ''
      return detail()
    case 'outbox':
      return showOutbox()
    case 'open-request':
      modal.close()
      await refresh(true)
      select(id)
      paint()
      return
    case 'ack-request': {
      const row = s.pending.find((item) => item.key === id)
      if (!row) return showOutbox()
      dialog(
        '확인 기록 정리',
        pendingCard(row, false) +
          '<p>실제 실행·요청 기록은 그대로 두고 이 항목을 확인 목록에서만 지웁니다. 다시 전송하지 않습니다.</p>',
        '대조 완료',
        async () => {
          await post('/ui/outbox/ack', { key: row.key, hash: row.hash })
          modal.close()
          await refresh(true)
        },
      )
      return
    }
    case 'skills':
      return skills(el)
    case 'bots':
      return bots(el)
    case 'remote':
      return remote(el)
    case 'cv':
      return editor.action(el)
    case 'canvas':
      return editor.open()
    case 'canvas-run':
      return editor.open(s.run)
    case 'close':
      modal.close()
      return
    case 'submit':
      return submit?.()
    case 'copy':
      await navigator.clipboard.writeText(path)
      toast('경로를 복사했습니다.')
      return
    case 'theme':
      s.light = !s.light
      localStorage.canvasTheme = s.light ? 'light' : 'dark'
      break
    case 'gray':
      s.gray = !s.gray
      localStorage.canvasDiff = s.gray ? 'gray' : 'color'
      break
    case 'new':
    case 'select-project':
      modal.close()
      s.d = fresh()
      s.d.dir = path || ''
      s.filter = 'all'
      s.query = ''
      s.search = false
      select()
      break
    case 'projects':
      projectList()
      return
    case 'open':
      select(id)
      break
    case 'to-decision':
      $('#decision-card')?.focus()
      $('#decision-card')?.scrollIntoView({ block: 'start' })
      return
    case 'draft':
      s.section = 'main'
      break
    case 'list':
    case 'inbox':
    case 'history':
      s.filter = act === 'list' ? 'all' : act
      s.section =
        s.mobile && !(act === 'list' && s.section === 'side' && s.filter === 'all') ? 'side' : 'main'
      break
    case 'search':
      s.search = !s.search
      s.query = ''
      paint()
      if (s.search) $('#search').focus()
      return
    case 'show-pane':
      openPane()
      break
    case 'pane':
      if (s.hidden || s.mobile) openPane()
      else s.hidden = true
      break
    case 'hide-pane':
      s.hidden = !s.mobile
      s.section = 'main'
      break
    case 'mode':
      s.mode = Number(mode)
      break
    case 'role':
      chooseRole(role, tasks(s.run)[role]?.patch ? 0 : 1)
      break
    case 'candidate':
      chooseRole(
        role === 'combined'
          ? Object.keys(tasks(s.run)).find((k) => tasks(s.run)[k].nodeRole === 'code')
          : role,
        0,
        'candidate',
      )
      break
    case 'tab':
      chooseRole(role, Number(tab), role ? 'role' : s.diffMode)
      paint()
      $('#tab-' + tab)?.focus()
      return
    case 'diff-mode':
      s.diffMode = key
      break
    case 'unchanged':
      s.collapse = !s.collapse
      break
    case 'freeze':
      s.freeze = !s.freeze
      if (!s.freeze) cacheKey = ''
      break
    case 'recipe':
      if (d.recipe !== key) {
        d.recipe = key
        for (const k of Object.keys(d.roles)) if (!d.roles[k].touched) delete d.roles[k]
        if (key !== 'single') delete d.checkpoint
      }
      break
    case 'sample': {
      const info = await get('/ui/defaults')
      Object.assign(d, {
        dir: info.dir,
        files: info.files.join('\n'),
        tests: info.tests.join('\n'),
        goal: info.goal,
        project: null,
        resources: null,
        base: 'current',
        checkpoint: undefined,
      })
      toast('예제 작업을 불러왔습니다.')
      break
    }
    case 'project':
      if (!d.dir.trim()) throw Error('작업 폴더를 먼저 입력하세요.')
      d.project = await post('/project', { dir: d.dir.trim() })
      toast('폴더를 확인했습니다.')
      break
    case 'connections':
    case 'probe':
      await probe(d, act === 'connections')
      break
    case 'role-skills':
      return roleSkills(d, role, { dialog, post, paint })
    case 'preview': {
      const snapshot = structuredClone(s.d)
      if (!d.dir.trim() || !d.goal.trim() || !split(d.files).length)
        throw Error('폴더, 코드 파일과 작업 지시를 입력하세요.')
      if (
        d.recipe !== 'local-to-review' &&
        (d.recipe !== 'single' || d.scope === 'applicable') &&
        !split(d.tests).length
      )
        throw Error('검증할 .test.mjs 파일을 한 개 이상 입력하세요.')
      const info = await post('/preview', {
        dir: d.dir.trim(),
        files: split(d.files),
        tests: split(d.tests),
        base: d.base,
      })
      const body = buildInput(snapshot, info)
      const plan = await post('/plan', body)
      const planHash = plan.planHash ?? plan.context?.planHash
      if (!planHash) throw Error('전송 계획의 지문을 확인할 수 없습니다.')
      const paid = body.provider === 'openai-api'
      const picker = ttyPicker('/runs', body, plan)
      dialog(
        '전송 전 검토',
        picker.html + launchPreview(body, plan, info),
        paid ? '과금에 동의하고 1회 실행' : '확인하고 실행',
        () => {
          if (paid && !modal.querySelector('#paid-consent')?.checked)
            throw Error('별도 API 과금에 동의해야 실행할 수 있습니다.')
          return mutate(
            '/runs',
            { ...body, planHash, ...(paid ? { allowPaid: true } : {}) },
            '실행을 시작했습니다.',
            true,
            picker.selected(modal),
          )
        },
      )
      return
    }
    default:
      return runAction(s, el, { select, paint, dialog, get, post, mutate, toast })
  }
  paint()
}
document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('button[data-act]')
  if (!el || busy) return
  busy = true
  revision++
  document.body.setAttribute('aria-busy', 'true')
  const pending = setTimeout(() => {
    if (modal.open) $('#failure').textContent = '확인하는 중…'
    else toast('확인하는 중…')
  }, 500)
  try {
    if (modal.open) $('#failure').textContent = ''
    await dispatch(el)
  } catch (err) {
    const msg = errorText(err.message)
    if (modal.open) $('#failure').textContent = msg
    else toast(msg)
  } finally {
    clearTimeout(pending)
    if (notice.textContent === '확인하는 중…') notice.textContent = ''
    if (modal.open && $('#failure').textContent === '확인하는 중…') $('#failure').textContent = ''
    busy = false
    document.body.removeAttribute('aria-busy')
  }
})
modal.addEventListener('cancel', (event) => {
  if (busy) event.preventDefault()
})
modal.addEventListener('close', () => {
  submit = null
  modal.replaceChildren()
})
document.addEventListener('input', (ev) => {
  const el = ev.target
  if (el.id === 'search') {
    s.query = el.value
    if (!ev.isComposing) render($('#side'), aside(s))
    return
  }
  if (el.id === 'follow') {
    s.drafts.set(el.dataset.token, el.value)
    return
  }
  const { field, role } = el.dataset
  if (!field || modal.contains(el)) return
  const d = s.d
  const value = el.type === 'checkbox' ? el.checked : el.value
  const target = role ? d.roles[role] : d
  target[field] = value
  if (role) target.touched = true
  if (field === 'provider') {
    target.model = defaultModelFor(value)
    target.skills = ''
    target.hooks = ''
  }
  if (field === 'localOnly') {
    d.detected = false
    d.profiles = []
  }
  if (field === 'dir') {
    d.resources = null
    d.project = null
    const previousCheckpoint = d.checkpoint
    delete d.checkpoint
    if (previousCheckpoint || Object.values(d.roles).some((r) => r.skills || r.hooks)) {
      for (const role of Object.values(d.roles)) {
        role.skills = ''
        role.hooks = ''
      }
      toast('작업 폴더가 변경되어 체크포인트·스킬·훅 연결을 해제했습니다.')
      if (!ev.isComposing) paint()
    }
    $('#dir').closest('section').querySelector('.input-glyph + .note')?.remove()
  }
  if (el.matches('select,[type=checkbox]')) paint()
})
document.addEventListener('change', (ev) => {
  if (ev.target.id === 'role') {
    chooseRole(ev.target.value, s.tab)
    paint()
  }
})
document.addEventListener('keydown', (ev) => {
  if (!$('#studio').hidden) return
  if (ev.isComposing || modal.open || busy) return
  const tab = ev.target.closest('[role=tab]')
  if (tab && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) {
    ev.preventDefault()
    const next =
      ev.key === 'Home' ? 0 : ev.key === 'End' ? 5 : (s.tab + (ev.key === 'ArrowRight' ? 1 : 5)) % 6
    $('#tab-' + next).click()
  }
  if (ev.key === 'Escape' && s.mobile) {
    s.section = 'main'
    paint()
  }
})
media.addEventListener('change', () => {
  s.mobile = media.matches
  s.section = 'main'
  paint()
})
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refresh()
})
async function boot() {
  theme()
  try {
    if (/^[0-9a-f]{64}$/.test(ticket)) {
      const response = await fetch('/ui/exchange', {
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }),
      })
      if (!response.ok) return signedOut()
      const value = await response.json()
      if (!value.token) return signedOut()
      sessionStorage.canvasToken = token = value.token
    }
    if (!token) return signedOut()
    features = new Set((await get('/health')).features)
    for (const id of ['canvas', 'personal_bots', 'mobile_remote', 'skill_management'])
      document.documentElement.classList.toggle('without-' + id, !features.has(id))
    Object.assign(s, await readDashboard())
    select(sessionStorage.canvasSelection)
    paint()
    shell.hidden = false
    $('#auth').hidden = true
    if (sessionStorage.canvasPending) void refresh(true)
    setInterval(refresh, 2200)
    setInterval(updateTime, 250)
    const page = sessionStorage.acCanvas
    if (features.has('canvas') && (page === 'edit' || (page === 'run' && s.run?.input?.graph)))
      await editor.open(page === 'run' ? s.run : null).catch((err) => toast(errorText(err.message)))
  } catch (err) {
    if (!token) return signedOut()
    $('#auth-text').textContent =
      '연결할 수 없습니다. 데몬을 확인한 뒤 새로고침하세요. ' + errorText(err.message)
  }
}
void boot()

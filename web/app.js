import { isPaid, e, tasks, split, errorText, button, ib, json, fold, providers, writeControl, selectCommand } from './ui.js'
import { confirmTeamAnswer, dependentChoices } from './consult.js'
import {
  catalogNote,
  connectionScope,
  runnerSettings,
  fresh,
  normalize,
  detected,
  compose,
  launchPane,
  pricedRoles,
  buildInput,
  plannedOperations,
  launchPreview,
  defaultModelFor,
  modelAdviceRequest,
  probeRoles,
} from './launch.js'
import { intent, pendingCard, rememberPending, forgetPending, originalRequest } from './pc-outbox.js'
import { rail, aside, focus, lifecycleView, effectTitle } from './views.js'
import { inspector, historyFocus } from './inspector.js'
import { runAction, roleSkills } from './actions.js'

import { canvasEditor } from './canvas.js'
import { remotePanel } from './pc-remote.js'
import { skillPanel } from './skills.js'
import { backupPanel } from './backup-policy.js'
import { botPanel } from './bots.js'
import { createStudio } from './studio.js'
import { ttyHeaders, ttyPicker } from './tty-picker.js'
import { recentEvents, watchChanges, readSnapshot, lockExpiredDecision } from './run-events.js'
import { roleAttempts } from './attempts.js'
import { candidateAuthors } from './candidate-gate.js'
import { workbench } from './workbench.js'
import { memoryNew } from './canvas-advanced.js'
import { mayRerun,needsRulePlan } from './canvas-reply.js'
import { installUsageReminders } from './usage-report.js'
import { usageDashboard } from './usage-dashboard.js'
import { swarmPanel } from './swarm-panel.js'
import { desktopTools } from './desktop-tools.js'
import { showUpdates } from './updates.js'
import { installLocale } from './locale.js'

const $ = (q) => document.querySelector(q)
const language=installLocale(document)
const ticket = location.hash.slice(1)
const nativeRun=new URLSearchParams(location.search).get('nativeRun')
const initialView=new URLSearchParams(location.search).get('view')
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
  diffFiles: new Map(),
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
let stream, appliedCursor = 0, recent = [], dashboardTimer, clockTimer
let token = sessionStorage.canvasToken,
  busy = false,
  polling = 0,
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
  sessionStorage.removeItem('canvasToken')
  token = null
  revision++
  detailId++
  clearInterval(dashboardTimer)
  clearInterval(clockTimer)
  $('#dd-commands').close()
  usage.close()
  desk.close()
  forgetPending()
  stream?.abort()
  studio.reset()
  s.drafts.clear()
  Object.assign(s,{runs:[],questions:[],pending:[],run:null,detail:{},d:fresh(),editNotices:null,
    freeze:false,frozenRun:undefined,historyAttempt:undefined})
  s.diffFiles.clear()
  selections.clear()
  recent = []
  shell.hidden = true
  editor.hide()
  modal.close()
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close()
  notice.textContent = ''
  banner.hidden = true
  $('#auth').hidden = false
  $('#auth-text').innerHTML = document.documentElement.lang==='en'
    ? 'Open a fresh link using the PC workbench. For Windows releases, run <code>.\\DayDream.exe web</code> from the extracted folder. Each sign-in link can only be used once.'
    : 'PC 작업실에서 웹 화면을 새로 여세요. Windows 배포판은 압축을 푼 폴더에서 <code>.\\DayDream.exe web</code>을 실행하세요. 로그인 링크는 한 번만 사용할 수 있습니다.'
}
function offline(message) {
  if (!token) return
  s.offline = !!message
  banner.hidden = !message
  if (!message) return
  const en = document.documentElement.lang === 'en'
  const retry = document.createElement('button')
  retry.type = 'button'
  retry.className = 'tiny'
  retry.textContent = en ? 'Refresh status' : '상태 다시 확인'
  retry.onclick = async () => {
    if (busy || !token || modal.open) return
    retry.disabled = true
    try { await refresh(true) } finally { retry.disabled = false }
  }
  banner.replaceChildren(en ? 'Connection lost. Check pending requests before trying again. ' : message+' ', retry)
}
// Track the exact request, including batch work whose child ID changes.
// Never re-send an application or stop when the connection is uncertain.
function watchWrite(path, key) {
  if(!/^\/(runs\/[^/]+\/apply|receipts\/[^/]+\/(undo|recover)|files\/apply|file-groups\/(apply|resume|undo))$/.test(path))
    return
  const footer=modal.querySelector('.modal-foot')
  if(!modal.open||!footer)return
  const area=document.createElement('section')
  area.setAttribute('role','status')
  area.hidden=true
  footer.before(area)
  let timer, previous
  const update=async()=>{
    if(!area.isConnected)return
    try {
      const row=(await get('/writes')).find(item=>item.request===key)
      const html=writeControl(row)
      if(html!==previous) {
        area.innerHTML=html
        area.hidden=!html
        previous=html
      }
    } catch {
      // The original write and its receipt remain authoritative.
    }
    if(area.isConnected)timer=setTimeout(update,750)
  }
  timer=setTimeout(update,250)
  return ()=>{clearTimeout(timer);area.remove()}
}
async function request(path, body, record = false, interactive = [], retry, readSignal) {
  if (!token) throw Error('LOCAL_AUTH_REQUIRED')
  if (record && s.offline) throw Error('연결 상태와 이전 요청을 먼저 확인하세요.')
  const headers = { 'X-Canvas': token, ...ttyHeaders(path, body, interactive) }
  const key = retry?.key ?? crypto.randomUUID()
  if (body) {
    headers['Content-Type'] = 'application/json'
    headers['Idempotency-Key'] = key
  }
  const serialized = body ? JSON.stringify(body) : undefined
  const journal = record ? await intent(key, path, serialized) : null
  if (journal) {
    if (retry) headers['X-Canvas-Retry'] = retry.nonce
    else {
      await request('/ui/outbox', journal)
      if (!interactive.length) rememberPending(journal,serialized)
    }
    headers['X-Canvas-Recorded'] = '1'
  }
  let response, value
  const stopWatch=body&&watchWrite(path,key)
  try {
    response = await fetch('/api' + path, {
      method: body ? 'POST' : 'GET',
      keepalive: path === '/studio/close' || path === '/studio/native/close',
      headers,
      cache: 'no-store',
      redirect: 'error',
      // Never time out or retry an approval, model submission or other mutation here.
      signal: !body&&path==='/ui/resources' ? readSignal :
        path==='/studio/read' ? AbortSignal.timeout(10000) :
        !body && /^\/(?:runs\/(?:snapshot|[^/]+\/decision-state)|ui\/(?:questions|outbox|edit-notices)|health|lifecycle|backups\/notice|requests\/)/.test(path) ?
          AbortSignal.timeout(20000) : undefined,
      body: serialized,
    })
    if (response.status !== 401) value = await response.json()
  } catch {
    if (body && path!=='/studio/read') offline('연결이 끊겼습니다. 기록을 다시 확인하고 있습니다.')
    throw Error('OFFLINE')
  } finally {
    stopWatch?.()
  }
  if (response.status === 401 && token) signedOut()
  if (!token) throw Error('LOCAL_AUTH_REQUIRED')
  if (journal && response.status < 500 && response.status !== 401) {
    if (value?.error === 'RETRY_UNPROVEN') throw Error('요청 상태가 변경되었습니다. 미확인 요청을 다시 여세요.')
    forgetPending(key)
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
  '/files/apply',
  '/file-groups/apply',
  '/file-groups/resume',
  '/file-groups/undo',
  '/file-groups/stop',
  '/setting-versions',
  '/setting-defaults/bind',
  '/backups/rule',
  '/backups/change',
  '/flows',
  '/flows/memory/pin',
  '/flows/memory/forget',
  '/subflows',
  '/subflows/copy',
])
const post = (path, body) => request(path, body, recordedEdits.has(path)||
  (path==='/project/index/register'&&!!body?.confirm))
const remote = remotePanel({ modal, dialog, get, post })
let nextBackupNotice=0
const backups=backupPanel({get,post,dialog,modal,toast:(message)=>toast(message),refresh:async()=>{
  nextBackupNotice=0
  await refresh(true)
}})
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
  usageRuns:()=>s.runs,
  get,
  post,
  mutate,
  previewDraft,
  openStudio: (role) => studio.open(true,role),
  showParticipant: (role)=>studio.showRole(role),
  historyOf:(id,role)=>s.run?.id===id&&s.role===role?s.historyAttempt:undefined,
  showAttempt:(id,role,attempt)=>{
    if(!id||id!==s.run?.id)return
    studio.showRole(role)
    viewAttempt(id,role,attempt)
  },
  pick: (id,role) => {
    if(id!==s.run?.id)return
    rememberRole(role)
    studio.follow(id,role)
  },
  leave: () => studio.hide(),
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
  focus: (id, tab = 0) => {
    if (id && s.run && Object.hasOwn(tasks(s.run), id)) chooseRole(id, tab)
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
  selection: () => editor.isOpen() ? editor.selection() : s.role,
  viewAttempt,
  viewed:(id,key)=>{
    if(!id||s.run?.id!==id||s.role!==key||(!s.freeze&&!s.historyAttempt))return
    const run=s.frozenRun||s.run
    const actor=roleAttempts(run,key).find(x=>x.attemptId===(s.historyAttempt||run.team?.roles[key]?.attemptId))
    return {actor,run,frozen:s.freeze,events:s.detail.events,transfers:s.detail.transfers}
  },
  drafting: () => (editor.isOpen() && !editor.runId()) || (!s.run && hasDraft()),
  pick: (id,role) => {
    if (!s.runs.some(r=>r.id===id)) return
    if (id!==s.run?.id || (editor.isOpen() && !editor.runId())) {
      select(id)
      if (s.run.input.graph) editor.follow(s.run,editor.lastNode(id)||s.role)
      else if (editor.isOpen()) editor.hide()
      paint()
    }
    if(role) {
      rememberRole(role)
      editor.follow(s.run,role)
    }
  },
  events: data => {
    editor.events(data)
    desk.sync()
    if(!s.freeze&&(s.tab===1||s.historyAttempt)&&s.run?.id===data.runId&&s.detail.transferRevision!==data.revision){
      s.detail={...s.detail,transfers:data.events,transferRevision:data.revision}
      render($('#pane'),inspector(s))
    }
  },
  dock: on => {
    if(!on) dockDetails(false)
    editor.dock(on)
  },
  focus: (id) => {
    editor.hide()
    sessionStorage.acCanvas = 'focus'
    select(id)
    s.mode = 2
    paint()
    $('#decision-card')?.focus()
    $('#decision-card')?.scrollIntoView({ block: 'start' })
  },
  canvas: () => {
    if(editor.isOpen() && !editor.runId())return
    if(s.run?.input?.graph)return editor.follow(s.run,editor.runId()===s.run.id ? editor.selection()||s.role : s.role)
    return !s.run && hasDraft()?editor.importDraft(s.d):editor.open()
  },
})
const visibleRun=()=>editor.isOpen()&&!editor.runId()?null:s.run
const visibleRole=()=>{
  const run=visibleRun(),role=editor.isOpen()?editor.selection():s.role
  return run&&role&&Object.hasOwn(tasks(run),role)?role:''
}
const activeDir=()=>(editor.workspace()??s.run?.input?.dir??s.d.dir??'').trim()
async function jump(id,role,attempt){
  const run=s.runs.find(r=>r.id===id)
  if(!run||run.sessionState==='deleted'||run.collected)throw Error('실행 기록을 열 수 없습니다.')
  if(run.id!==s.run?.id)select(id)
  if(role&&Object.hasOwn(tasks(run),role))chooseRole(role,1)
  if(run.input.graph){
    await editor.open(run)
    editor.follow(run,role||s.role)
  }else {
    editor.hide()
    sessionStorage.acCanvas='focus'
  }
  paint()
  if(run.team)studio.showRole(role||s.role)
  else studio.hide()
  if(attempt&&role&&run.team?.roles[role]){
    showDetails(1)
    viewAttempt(id,role,attempt)
  }
  desk.sync()
  if(innerWidth<1250)desk.closeIfClean()
}
function showDetails(tab=1){
  if(!s.run)return
  if(document.body.classList.contains('dd-split'))dockDetails(true,tab)
  else {
    studio.hide()
    editor.hide()
    sessionStorage.acCanvas='focus'
    chooseRole(s.role,tab,s.diffMode,true)
    paint()
  }
}
const desk=workbench($('#workbench'),{
  manualStart:body=>request('/runs',body,true),
  refreshRuns:()=>refresh(true),
  get,post,toast,jump,reveal:()=>editor.center(),
  current:visibleRun,dir:activeDir,runs:()=>s.runs,role:visibleRole,
  available:()=>!!token&&!modal.open&&!busy,
  live:()=>studio.live(),
  pick:id=>{
    if(!visibleRun())return
    rememberRole(id)
    editor.follow(s.run,id)
    studio.follow(s.run.id,id)
  },
  async draft(data){
    if(!features.has('canvas'))throw Error('캔버스가 필요합니다.')
    if(editor.projectDraft(data)){
      studio.hide()
      desk.close()
      return true
    }
    return false
  },
  async memory(text){
    const dir=activeDir()
    if(!dir)throw Error('작업 폴더를 선택하세요.')
    dialog('결정을 프로젝트 기억으로 고정',memoryNew(),'고정하기',async()=>{
      if(dir!==activeDir())throw Error('프로젝트가 바뀌었습니다.')
      const field=id=>modal.querySelector('#cv-memo-'+id).value.trim()
      const path=field('file'),session=field('session')
      const roles=[...modal.querySelectorAll('[name="memo-role"]:checked')].map(el=>el.value)
      const until=new Date(field('until'))
      if(!roles.length||!(until.getTime()>Date.now())||!field('source')||!field('text')||(!path&&session))throw Error('내용·근거·허용 역할·기한과 선택한 세션의 근거 파일을 확인하세요.')
      await post('/flows/memory/pin',{dir,text:field('text'),source:field('source'),roles,expiresAt:until.toISOString(),
        link:path?{path,from:Number(field('from')),to:Number(field('to')),session:session||undefined}:undefined})
      modal.close()
      toast('기억을 고정했습니다. 캔버스의 설정 노드에서 연결하세요.')
    })
    $('#cv-memo-text').value=text
    $('#cv-memo-source').value='프로젝트 결정 보드'
  },
  async rerun(id,role){
    await jump(id,role)
    const r=s.run
    if(r?.input.graph&&needsRulePlan(r)&&!mayRerun(r))return editor.rulePlan(r,role)
    if(!r?.input.graph||!mayRerun(r)){
      if(r?.state==='unknown'&&r.input.graph&&!r.input.automation&&!r.input.localInference&&!r.collected&&!r.receiptId){
        if(window.confirm('원래 요청의 접수 여부를 확인할 수 없습니다. 원본과 기록을 먼저 확인하세요. 새 초안을 열고 다시 실행하면 추가 사용량이 발생할 수 있습니다.')){
          studio.hide()
          editor.replan(r)
          desk.close()
        }
        return
      }
      showDetails()
      return toast('이 실행은 부분 재실행을 지원하지 않습니다. 실행 상세에서 허용된 작업을 확인하세요.')
    }
    await editor.action({dataset:{cv:'rerun',id:role}})
  },
  exchange:()=>{studio.showExchange();if(innerWidth<1250)desk.closeIfClean()},
  details:showDetails,
  focus:()=>{studio.hide();editor.hide();sessionStorage.acCanvas='focus';paint()},
  canvas:()=>editor.summary(),
  selectNode:id=>editor.chooseNode(id),
  launch:()=>s.d,
  hasCanvas:()=>features.has('canvas'),
  step:async(act,id)=>{
    if(act==='split')return studio.showRole(id||s.role)
    if(act==='result'){
      if(!s.run)return
      studio.hide();editor.hide();sessionStorage.acCanvas='focus';s.mode=2;paint()
      $('#decision-card')?.scrollIntoView({block:'start'})
      return
    }
    if(act==='canvas'||act==='new'||act==='connections'||act==='skills')return dispatch({dataset:{act}})
    return editor.action({dataset:{cv:act,id}})
  },
})
const usage=usageDashboard($('#usage-dashboard'),{
  get,post,jump,toast,current:visibleRun,role:visibleRole,dir:activeDir,runs:()=>s.runs,
  resourceSnapshot:signal=>request('/ui/resources',undefined,false,[],undefined,signal),
  canvas:()=>editor.summary(),
  async advise(id,signals){
    const before=editor.summary()
    if(!before?.graph||before.runId||!before.graph.nodes.some(n=>n.id===id&&n.kind==='Agent'))return
    editor.chooseNode(id)
    if(editor.summary()?.graph!==before.graph||editor.selection()!==id)return
    await editor.action({dataset:{cv:'model-advice'},quotaSignals:signals})
  },
  available:()=>!!token&&!modal.open&&!busy,
})
function hasDraft(){
  return [s.d.dir,s.d.goal,s.d.files,s.d.tests].some(v=>v?.trim())
}
function dockDetails(on,tab=s.tab){
  const host=on?$('#canvas'):shell
  const pane=$('#pane')
  if(pane.parentElement!==host)host.append(pane)
  document.body.classList.toggle('dd-details',on)
  if(on && s.run){
    chooseRole(s.role,tab,s.diffMode,true)
    paint()
    requestAnimationFrame(()=>editor.center())
  }
}
function rememberRole(role) {
  if(!role || !s.run || !Object.hasOwn(tasks(s.run),role) || role===s.role) return
  chooseRole(role,document.body.classList.contains('dd-details')?s.tab:1)
  paint()
}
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
let decisionWatch
async function currentDecision(watch) {
  if (!watch) return true
  if (decisionWatch !== watch || !modal.open || modal.dataset.obsolete) return false
  if (watch.reading) return watch.reading
  const {run,action} = watch
  watch.reading = (async () => {
    let status
    try {
      status = await get('/runs/'+run.id+'/decision-state')
    } catch {
      if (watch === decisionWatch && modal.open)
        watch.notice.textContent = '현재 상태를 조회할 수 없어 결정을 보류했습니다. 연결 뒤 다시 시도하세요.'
      return false
    }
    if (watch !== decisionWatch || !modal.open) return false
    if (status.id !== run.id || s.run?.id !== run.id || status.stateVersion !== run.stateVersion ||
        status.attemptId !== run.attemptId || status.state !== run.state ||
        !status.allowedActions.includes(action) || status.generation !== run.review?.generation ||
        status.reviewHash !== run.review?.reviewHash || status.tool !== run.tool?.id ||
        status.hook !== run.hookRequest?.id || status.receiptId !== run.receiptId ||
        (watch.receiptVersion!==undefined && status.receiptVersion!==watch.receiptVersion)) {
      modal.dataset.obsolete = '1'
      watch.notice.textContent = '다른 화면에서 처리했거나 요청이 바뀌었습니다. 창을 닫고 최신 실행을 확인하세요.'
      for (const button of modal.querySelectorAll('[data-act=submit],[data-act=deny-tool],[data-act=confirm-kept]')) button.disabled = true
      return false
    }
    watch.notice.textContent = ''
    return !lockExpiredDecision(modal)
  })()
  try { return await watch.reading } finally { watch.reading = null }
}
function dialog(title, html, action, fn, css = 'primary', expires, binding) {
  if (!token) return
  decisionWatch = undefined
  delete modal.dataset.obsolete
  submit = fn
  if (expires && action) modal.dataset.expires = expires
  else delete modal.dataset.expires
  modal.innerHTML = `<header class="bar"><h2 id="modal-heading">${e(title)}</h2>${ib('close', '창 닫기', 'close')}</header><div class="scroll modal-body">${html}</div><footer class="modal-foot"><span id="failure" class="bad" role="alert"></span><div class="actions">${button('close', action ? '취소' : '닫기')}${action ? button('submit', action, '', css) : ''}</div></footer>`
  if (!modal.open) modal.showModal()
  if (binding) {
    const notice = document.createElement('span')
    notice.className = 'bad'
    notice.setAttribute('role','alert')
    modal.querySelector('.modal-foot').prepend(notice)
    decisionWatch = {...binding,notice}
  }
  lockExpiredDecision(modal)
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
const paintSwarm=swarmPanel(id=>{
  if(!s.run||!Object.hasOwn(s.run.team?.roles??{},id))return
  chooseRole(id,1)
  paint()
  studio.showRole(id)
})
function paint() {
  theme()
  normalize(s.d)
  shell.dataset.section = s.section
  if (!s.mobile) localStorage.canvasPane = s.hidden ? 'hidden' : 'visible'
  shell.classList.toggle('no-pane', s.hidden)
  render($('#rail'), rail(s))
  render($('#side'), aside(s))
  render($('#main'), s.run ? (s.historyAttempt?historyFocus(s):focus(s)) : compose(s.d))
  if(s.run?.team&&!s.historyAttempt)paintSwarm($('#focus-swarm'),{run:s.run,selected:s.role,compact:true})
  render($('#pane'), s.run ? inspector(s) : launchPane(s.d, s.mobile))
  if (s.run) {
    const { role, tab, mode, diffMode, historyAttempt } = s
    selections.set(s.run.id, { role, tab, mode, diffMode, historyAttempt })
    sessionStorage.canvasView = JSON.stringify({ id: s.run.id, role, tab, mode, diffMode, historyAttempt })
  }
  updateTime()
  editor.sync(s.run)
  studio.sync()
  desk.sync()
  if (s.run && !(s.mobile ? s.section !== 'pane' : s.hidden)) void detail()
}
async function detail() {
  const r = s.run,
    tab = s.tab
  const historical=!!s.historyAttempt
  if (s.freeze && tab === 1) return
  const key = [r.id, r.stateVersion, r.latestCursor, s.role, tab,s.diffMode,s.historyAttempt].join('/')
  if (cacheKey === key) return
  cacheKey = key
  const ticket = ++detailId
  const path = '/runs/' + r.id + '/'
  let data = {}
  try {
    if (historical) {
      // No current Git, approval or hook scans when reading an older attempt.
      const [events, live, context]=await Promise.all([
        recentEvents(get,r,recent),
        studio.live()?.runId===r.id ? studio.live() : awaitLive(path),
        tab>=3 ? get(path+'context') : undefined,
      ])
      data.events=events
      if(live?.runId===r.id){
        data.transfers=live.events
        data.transferRevision=live.revision
      }
      if(context?.runId===r.id)data.context=context
    } else if (tab === 0) {
      const scope=s.diffMode
      if (['staged','unstaged','all'].includes(scope)) {
        try { data.git=await get(path+'git/'+scope) } catch(err){data.gitError=errorText(err.message)}
      }
      if (r.patchHash) {
        const proposal = await get(path+'diff')
        if (proposal.patchHash!==r.patchHash) throw Error('STALE_SELECTION')
        data.patch = proposal.patch
      }
      if (r.review && r.state === 'waiting_approval') {
        const final = await get(path+'final')
        if (final.stateVersion!==r.stateVersion || final.reviewHash!==r.review.reviewHash ||
            final.generation!==r.review.generation) throw Error('STALE_APPROVAL')
        data.final = final
      }
    } else if (tab === 1) {
      const [events,live]=await Promise.all([
        recentEvents(get, r, recent),
        r.team&&(studio.live()||awaitLive(path)),
      ])
      data.events=events
      if(live?.runId===r.id){
        data.transfers=live.events
        data.transferRevision=live.revision
      }
    }
    else if (tab === 5) data.hooks = await get(path + 'hooks')
    else data.context = await get(path + 'context')
  } catch (err) {
    data.error = errorText(err.message)
  }
  if (ticket !== detailId || s.run?.id !== r.id || s.run.stateVersion !== r.stateVersion || s.tab !== tab || cacheKey!==key)
    return
  if (data.error) cacheKey = ''
  if (data.events) recent = data.events
  if ((tab===1||historical)&&s.detail.transferRevision>(data.transferRevision??-1)) {
    data.transfers=s.detail.transfers
    data.transferRevision=s.detail.transferRevision
  }
  s.detail = data
  render($('#pane'), inspector(s))
  if(historical)studio.sync()
}
async function awaitLive(path) {
  try { return await get(path+'live') } catch { return undefined }
}
function select(id) {
  const run = s.runs.find((x) => x.id === id)
  s.run = run || null
  sessionStorage.canvasSelection = run?.id || ''
  s.section = 'main'
  s.hidden = !s.mobile && localStorage.canvasPane === 'hidden'
  s.freeze = false
  s.frozenRun = s.historyAttempt = undefined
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
        const { id, role, tab, mode, diffMode, historyAttempt } = JSON.parse(sessionStorage.canvasView)
        if (
          id === run.id &&
          Object.hasOwn(roles, role) &&
          Number.isInteger(tab) &&
          tab >= 0 &&
          tab < 6 &&
          [0, 1, 2].includes(mode) &&
          ['role', 'candidate', 'collected', 'final','staged','unstaged','all','run'].includes(diffMode)
        )
          Object.assign(s, { role, tab, mode, diffMode, historyAttempt })
      } catch {
        sessionStorage.removeItem('canvasView')
      }
    }
    if(run.collected||run.sessionState==='deleted'||
      !run.team?.attempts?.some(a=>a.id===s.role&&a.attemptId===s.historyAttempt))s.historyAttempt=undefined
  }
}
async function readDashboard(full = false) {
  let backupNotice=s.backupNotice
  if(Date.now()>=nextBackupNotice&&features.has('backup')){
    nextBackupNotice=Date.now()+60000
    try {backupNotice=await get('/backups/notice')}catch { /* optional advisory */ }
  }
  const previous = full ? null : {runs:s.runs,cursor:s.cursor,snapshotEpoch:s.snapshotEpoch}
  const [snapshot, questions, pending, lifecycle] = await Promise.all([
    readSnapshot(get,previous),
    features.has('personal_bots') ? get('/ui/questions') : [],
    features.has('web_outbox') ? get('/ui/outbox') : [],
    features.has('pc_lifecycle') ? get('/lifecycle').catch(()=>s.lifecycle) : undefined,
  ])
  return { ...snapshot, questions, pending, backupNotice,lifecycle }
}
async function subscribe() {
  let wake
  while (token) {
    stream = new AbortController()
    try {
      await watchChanges(token, appliedCursor, (id) => {
        if (id <= appliedCursor || wake) return
        wake = setTimeout(() => {
          wake = undefined
          void refresh()
        }, 100)
      }, stream.signal)
    } catch (err) {
      if (err.message === 'LOCAL_AUTH_REQUIRED' && token) signedOut()
      // Recover a missing or invalid cursor from a fresh, authenticated snapshot.
    }
    if (!token) { clearTimeout(wake);return }
    await new Promise((resolve) => setTimeout(resolve, 1800))
    await refresh()
  }
}
async function showOutbox() {
  s.pending = await get('/ui/outbox')
  dialog('미확인 요청', s.pending.map((row) => pendingCard(row)).join('') || '<p>확인할 요청이 없습니다.</p>')
}
async function refresh(force = false) {
  if (!force && token && modal.open && decisionWatch && !busy && !document.hidden) {
    await currentDecision(decisionWatch)
    return
  }
  if (!token || (!force && (polling || busy || document.hidden || modal.open))) return
  const now = ++revision
  polling = now
  try {
    const dashboard = await readDashboard(force || s.offline)
    const { runs } = dashboard
    if (now !== revision || !token) return
    const wasOffline = s.offline
    let editNoticeChanged=false
    if(features.has('web_outbox')){
      const edits=await get('/ui/edit-notices'+(s.run?'?selected='+encodeURIComponent(s.run.id):'')).catch(()=>null)
      if(now!==revision)return
      if(edits&&edits.revision!==s.editNotices?.revision){
        editNoticeChanged=true
        s.editNotices=edits
        if(edits.rows.length)toast('제출 뒤 바뀌거나 확인이 필요한 편집 사본 '+edits.rows.length+'개 · 폴더 탭에서 확인하세요.')
      }
    }
    const before=s.lifecycle?.items?.[0]?.id
    const next=dashboard.lifecycle?.items?.[0]
    if(s.lifecycle && dashboard.lifecycle?.notify && next && next.id!==before)
      toast(effectTitle(next)+' · '+next.paths+'개 경로 · PC 적용 정책과 기록')
    const replaced = s.snapshotEpoch && dashboard.snapshotEpoch!==s.snapshotEpoch
    if (replaced) {
      recent = []
      selections.clear()
      s.diffFiles.clear()
      cacheKey = ''
      detailId++
      stream?.abort()
    }
    const botChanged = s.run && JSON.stringify(s.questions.filter(q=>q.runId===s.run.id)) !==
      JSON.stringify(dashboard.questions.filter(q=>q.runId===s.run.id))
    Object.assign(s, dashboard)
    let changed = force || wasOffline || editNoticeChanged || replaced || botChanged
    if (s.run) {
      const run = runs.find((x) => x.id === s.run.id)
      if (!run) {
        if(editor.runId())editor.hide()
        select()
        changed = true
      } else if (
        replaced || run.stateVersion !== s.run.stateVersion ||
        run.latestCursor !== s.run.latestCursor ||
        String(run.allowedActions) !== String(s.run.allowedActions)
      ) {
        if (replaced || run.collected || run.sessionState==='deleted') {
          s.freeze=false
          s.historyAttempt=s.frozenRun=undefined
        }
        if (!s.freeze && (s.tab!==1 || replaced || run.collected || run.sessionState==='deleted')) s.detail = {}
        s.run = run
        changed = true
      }
    }
    studio.sync()
    desk.sync()
    offline()
    if (sessionStorage.canvasPending && !modal.open) {
      const { key } = JSON.parse(sessionStorage.canvasPending)
      let result
      try {
        result = await get('/requests/' + key)
      } catch (err) {
        if (err.message !== 'REQUEST_NOT_FOUND') throw err
      }
      if (now !== revision || !token || modal.open) return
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
    appliedCursor = dashboard.cursor
  } catch (err) {
    if (now === revision && token) offline('실행 기록을 불러올 수 없습니다. ' + errorText(err.message))
  } finally {
    if (polling === now) polling = 0
  }
}
function openPane() {
  s.hidden = false
  s.section = s.mobile ? 'pane' : 'main'
}
function chooseCandidate(candidate) {
  const authors = candidateAuthors(s.run,candidate)
  const owner = authors.find(a=>a.id===candidate) || authors.find(a=>a.nodeRole==='code'||a.id==='code') || authors[0]
  if (!owner) throw Error('후보에 연결된 담당자가 없습니다. 실행 상태를 확인하세요.')
  chooseRole(owner.id,0,'candidate')
}
function chooseRole(role, tab = 0, mode = 'role', keepAttempt = false) {
  const preserve=keepAttempt&&s.historyAttempt&&(!role||role===s.role)
  if (role) s.role = role === 'C+T' ? 'code' : role
  s.tab = tab
  s.diffMode = mode
  s.detail = preserve ? {events:s.detail.events, transfers:s.detail.transfers, transferRevision:s.detail.transferRevision} : {}
  s.freeze = false
  s.frozenRun = undefined
  if(!preserve)s.historyAttempt = undefined
  cacheKey = ''
  detailId++
  openPane()
}
function viewAttempt(id,role,attempt,tab=1) {
  if(!id||id!==s.run?.id||!s.run.team?.roles?.[role])return
  if(attempt&&!roleAttempts(s.run,role).some(x=>x.attemptId===attempt))
    return toast('회차 기록을 찾을 수 없습니다. 새로고침 후 다시 확인하세요.')
  s.tab=tab
  s.role=role
  s.diffMode='role'
  s.historyAttempt=attempt&&attempt!==s.run.team.roles[role].attemptId?attempt:undefined
  s.frozenRun=undefined
  s.freeze=false
  const live=studio.live()
  s.detail={events:recent.filter(row=>row.runId===id),transfers:live?.runId===id?live.events:undefined}
  cacheKey=''
  detailId++
  if(editor.isOpen()&&editor.runId()===id)editor.follow(s.run,role)
  if(s.historyAttempt&&document.body.classList.contains('dd-split')&&!document.body.classList.contains('dd-details'))
    dockDetails(true,tab)
  paint()
  studio.follow(id,role)
  if(s.hidden||s.mobile&&s.section!=='pane')void detail()
}
function updateTime() {
  lockExpiredDecision(modal)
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
function keyControls(refs) {
  if (!refs.length) return ''
  return '<article class="card"><b>별도 과금 API 키 연결</b><p class="note">PC에 등록한 암호화 파일의 별칭만 표시합니다. 변경 시 이전 전송 계획은 무효화됩니다. 데몬을 다시 시작하면 연결이 해제됩니다.</p>' +
    refs.map(({ provider, aliases, revision, index }) =>
      `<div class="row"><label>${e(providers[provider])}<select aria-label="${e(providers[provider])} 키 선택"><option value="">연결 해제</option>${aliases.map((name, i) => `<option value="${i}"${i === index ? ' selected' : ''}>${e(name)}</option>`).join('')}</select></label><button type="button" data-act="key-reference" data-id="${e(provider)}" data-key="${e(revision)}">변경 적용</button></div>` +
      (aliases.length ? '' : '<p class="ask">키 폴더와 별칭 설정을 확인하세요.</p>'),
    ).join('') + '</article>'
}
async function probe(d, show) {
  const result = await probeRoles(d, post, show)
  detected(d, result)
  d.project = result.project
  if (show) {
    const refs = d.localOnly ? [] : await get('/providers/key-reference')
    dialog(
      '제공자 연결 상태',
      keyControls(refs) +
      runnerSettings(result.optionalRunners,d) +
      '<article class="card"><b>작업본 격리 · 독립 사본</b><p>승인된 파일만 별도로 구성합니다. 원본 저장소와 연결되는 Git worktree는 사용하지 않습니다.</p><p>' +
        (result.project?.privateWorktree
          ? '비공개 worktree 준비가 켜져 있습니다. 선택한 파일 중 .gitattributes가 있으면 독립 복사로 진행합니다. 임시 worktree는 AI 호출 전에 해제합니다.'
          : '실험 기능을 사용하려면 PC에서 DAYDREAM_PRIVATE_WORKTREE=1로 설정하고 데몬을 다시 시작하세요. 커밋이 있는 Git 프로젝트에서 비공개 사본으로 기준본을 준비합니다.') +
        '</p></article>' +
        result.profiles
          .map(
            (p) =>
              `<article class="card"><div class="row"><b>${e(providers[p.provider] || p.provider)}</b><span class="${p.available ? 'ok' : 'ask'}">${p.available ? (isPaid(p.provider) ? '별도 과금 · 인증 미검증' : '사용 가능') : '확인 필요'}</span></div><p>${e(p.reasons.map(errorText).join(' · '))}</p>${connectionScope(p)}<p class="note">${p.lastReply ? '마지막 응답 · ' + e([p.lastReply.version, p.lastReply.model, p.lastReply.kind, new Date(p.lastReply.at).toLocaleString('ko-KR')].filter(Boolean).join(' · ')) : '이 프로필에서 확인한 응답 기록이 없습니다.'}</p>${catalogNote(p)}${p.models?.length ? '<p class="note">'+e(p.models.join(' · '))+'</p>' : ''}${fold('모델과 연결 정보', json({version:p.version,mode:p.mode,models:p.models,modelSource:p.modelSource,support:p.support,resume:p.resume,capabilities:p.capabilities,localOnlyVerified:p.localOnlyVerified}))}</article>`,
          )
          .join(''),
    )
  } else {
    openPane()
    toast('현재 연결과 설치된 자료를 확인했습니다.')
  }
}
// Both the main composer and the separate canvas API draft use this same
// planning, consent and recorded submission path.
async function previewDraft(d, reference) {
  const snapshot = structuredClone(d)
  const ops=plannedOperations(snapshot)
  if (!d.dir.trim() || !d.goal.trim() || (!split(d.files).length && !ops.create?.length))
    throw Error('폴더, 코드 파일과 작업 지시를 입력하세요.')
  if (
    d.recipe !== 'local-to-review' &&
    (d.recipe !== 'single' || d.scope === 'applicable') &&
    !split(d.tests).length
  )
    throw Error('검증할 테스트 파일을 한 개 이상 입력하세요. 예시로 main.test.mjs, test_main.py, main.vitest.test.ts가 있습니다.')
  const info = await post('/preview', {
    dir: d.dir.trim(),
    ...ops,
    files: split(d.files),
    tests: split(d.tests),
    base: d.base,
  })
  const body = buildInput(snapshot, info)
  reference?.guard(body)
  const plan = await post('/plan', body)
  const planHash = plan.planHash ?? plan.context?.planHash
  if (!planHash) throw Error('전송 계획의 지문을 확인할 수 없습니다.')
  const paid = isPaid(body.provider)
  const picker = ttyPicker('/runs', body, plan)
  let submitted = false
  dialog(
    reference ? '단일 실행 전송 전 검토 · 제안만 받기' : '전송 전 검토',
    picker.html + (info.projectPolicy?fold('적용할 프로젝트 설정 · 버전 '+info.projectPolicy.revision,json(info.projectPolicy),true):'') + launchPreview(body, plan, info),
    paid ? '과금에 동의하고 1회 실행' : '확인하고 실행',
    async () => {
      reference?.guard(body)
      if (paid && !modal.querySelector('#paid-consent')?.checked)
        throw Error('별도 API 과금에 동의해야 실행할 수 있습니다.')
      if (paid && submitted) throw Error('DIRECT_RESULT_UNKNOWN')
      const selected = picker.selected(modal)
      submitted = true
      const result = await mutate(
        '/runs',
        { ...body, planHash, ...(paid ? { allowPaid: true } : {}) },
        '실행을 시작했습니다.',
        !reference,
        selected,
      )
      if (result?.id) reference?.remember(result.id)
      return result
    },
  )
  picker.bind(modal)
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
    'canvas-checkpoints': 'canvas',
  }[act]
  if (required && !features.has(required)) throw Error('이 설치 구성에서 사용할 수 없는 기능입니다.')
  switch (act) {
    case 'run-budget': {
      const {editBudget}=await import('./budget.js')
      return editBudget(pricedRoles(d),{dialog,modal},value=>{
        d.costPlan=value
        paint()
      })
    }
    case 'clear-budget':
      delete d.costPlan
      return paint()
    case 'project-costs': {
      const {projectCosts}=await import('./budget.js')
      if(s.run)return dialog('폴더 및 실행 비용',projectCosts(s.run,s.runs))
      return
    }
    case 'live-role':
      if(s.freeze||s.historyAttempt)viewAttempt(s.run?.id,s.role)
      if(!$('#studio').hidden)return studio.follow(s.run?.id,s.role)
      return studio.open(true,s.role)
    case 'present-attempt':
      return viewAttempt(s.run?.id,s.role,undefined,s.tab)
    case 'history-detail':
      if(!s.historyAttempt||s.historyAttempt!==id)throw Error('회차 기록을 다시 선택하세요.')
      return showDetails(s.tab)
    case 'inbox-node': {
      const r = s.run, q = r?.team?.human?.[role]
      if (r?.id!==id || !q || q.questionId!==el.dataset.question || q.answer ||
          r.state!=='running' || Date.parse(q.expiresAt)<=Date.now()) throw Error('STALE_QUESTION')
      await editor.open(r)
      editor.chooseNode(role)
      return
    }
    case 'inbox-role': {
      const r = s.run, x = r && tasks(r)[role]
      if (r?.id!==id || !x || x.questionId!==el.dataset.question) throw Error('STALE_QUESTION')
      if (r.team) return jump(id,role)
      chooseRole(role,1)
      paint()
      $('#follow')?.focus()
      return
    }
    case 'answer-live': {
      const run=s.run, agent=run?.team?.roles[role]
      if (el.dataset.question && (id!==run?.id || agent?.questionId!==el.dataset.question))
        throw Error('STALE_QUESTION')
      if(!agent?.questionId)return
      const url='/runs/'+run.id+'/live'
      const current=await get(url)
      const q=current.questions?.find(q=>q.questionId===agent.questionId&&q.attempt===agent.attemptId&&q.role===role)
      if(!q)return toast('이 질문은 실시간 응답 대상이 아닙니다. 실행 종료 후 재시도에서 답변하세요.')
      const draft='qa/'+q.questionId
      dialog('진행 중인 역할에 답변',`<p>${e(role)} · ${e(providers[agent.provider])} · ${e(agent.model||'기본 모델')}</p>
        <p class="ask prose">${e(q.question)}</p>
        <label>답변<textarea autofocus rows="5" maxlength="1536" id="qa-reply">${e(s.drafts.get(draft)||'')}</textarea></label>
        <p>${e(new Date(q.expiresAt).toLocaleTimeString())}까지 답변할 수 있습니다. 기본값은 이 담당자에게만 새 시도로 전송합니다.</p>
        <label>반영 범위<select id="qa-scope">
        <option value="role">질문한 역할에만 답변</option>${dependentChoices(q)}
        ${q.resumeCodex?'<option value="resume-codex">같은 역할의 Codex 저장 대화를 재개하고 답변 전송</option>':''}
        ${current.sharedAllowed ? '<option value="shared">공통 요구사항 변경 · 전체 역할 다시 배정</option>' : ''}</select></label>`,'답변하고 계속',async()=>{
        const text=$('#qa-reply').value.trim()
        if(!text)return $('#qa-reply').focus()
        const choice=$('#qa-scope').value
        const resumeCodex=choice==='resume-codex'
        const scope=resumeCodex?'role':['shared','role'].includes(choice)?choice:'dependent'
        const latest=await get(url)
        const active=latest.questions?.find(x=>x.questionId===q.questionId&&x.attempt===q.attempt)
        if(!active) throw Error('STALE_QUESTION')
        if(resumeCodex&&!active.resumeCodex)throw Error('저장 대화 연결이 해제되었거나 기한이 만료됐습니다.')
        const option=active.options?.find(o=>o.digest===choice)
        if(scope!=='role') {
          if(scope==='dependent'?!option:!latest.sharedAllowed)throw Error('SHARED_RULE_UNAVAILABLE')
          if(!confirmTeamAnswer(latest,text,option))return
        }
        if(resumeCodex&&!active.resumeCodex)throw Error('NATIVE_RESUME_BLOCKED')
        await post(url,{revision:latest.revision,action:'answerRole',role,attempt:q.attempt,questionId:q.questionId,text,scope,audience:option?.digest,
          ...(resumeCodex?{resumeCodex:true}:{})})
        s.drafts.delete(draft)
        modal.close()
        toast('답변을 접수했습니다. 다음 호출의 배정 상태는 협업 흐름에서 볼 수 있습니다.')
      }, 'primary', q.expiresAt)
      $('#qa-reply').oninput=ev=>s.drafts.set(draft,ev.target.value)
      return
    }
    case 'desktop-code':
    case 'desktop-shell': {
      const r=s.run, kind=act==='desktop-code'?'code':'shell'
      if(!r||r.team||r.state!=='waiting_handoff')return
      return dialog('PC 편집 사본 열기',`<p>${e(r.input.goal)}</p><p>원본과 분리된 편집 사본에서 엽니다. 직접 실행하는 명령은 PC 계정의 권한을 사용합니다. 저장한 변경은 별도로 제출하세요.</p>`,kind==='code'?'VS Code 열기':'PowerShell 열기',async()=>{
        await post('/runs/'+r.id+'/desktop',{attempt:r.attemptId,kind})
        modal.close()
      })
    }
    case 'studio':
      if(!s.run&&!editor.isOpen())await refresh(true)
      return studio.open(!!s.run?.team,editor.isOpen()?editor.selection():s.role)
    case 'refresh-detail':
      cacheKey = ''
      return detail()
    case 'outbox':
      return showOutbox()
    case 'saved-result': {
      const row=s.pending.find(item=>item.key===id)
      if(!row?.hasOriginal)return showOutbox()
      const {receipt}=await get('/requests/'+id)
      const original=row.target?.file||row.target?.group?receipt.result?.snapshot:receipt.result
      return dialog('요청 당시 기록',pendingCard(row,false)+
        (original?json(original):'<p>이전 형식의 요청에는 결과 사본이 없습니다. 영수증에서 현재 상태를 확인하세요.</p>')+
        button('outbox','미확인 요청으로 돌아가기','','tiny'))
    }
    case 'backups':
      return backups(el)
    case 'pc-files': {
      const {filePanel}=await import('./file-operations.js')
      const folders=[s.run?.input?.dir,s.d?.dir,...s.runs.map(r=>r.input.dir)].filter(Boolean)
      return filePanel(el,{get,post,dialog,modal,toast,folders:[...new Set(folders)]})
    }
    case 'open-request':
      modal.close()
      await refresh(true)
      select(id)
      paint()
      return
    case 'retry-request': {
      const row = s.pending.find(item=>item.key===id)
      if (!row) return showOutbox()
      const original = await originalRequest(row)
      return dialog('동일한 요청을 다시 보낼까요?',pendingCard(row,false) +
        '<p>이 탭의 원래 내용과 요청 키를 그대로 사용합니다. 모델 호출이나 승인 등 원래 작업의 효과가 발생할 수 있습니다.</p><details><summary>요청 내용 보기</summary><pre>'+e(JSON.stringify(original,null,2))+'</pre></details>',
        '같은 요청 한 번 전송',async()=>{
          const {key,path,hash}=row
          const {nonce}=await post('/ui/outbox/retry',{key,path,hash,confirm:true})
          await request(path,original,true,[],{key,nonce})
          modal.close()
          await refresh(true)
          toast('원래 요청의 응답을 받았습니다.')
        })
    }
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
          forgetPending(row.key)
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
      if(s.run?.input?.graph)return editor.follow(s.run,s.role)
      if(!s.run && hasDraft())
        return editor.importDraft(s.d)
      return editor.open()
    case 'canvas-run':
      return editor.open(s.run)
    case 'canvas-checkpoints':
      if (!s.run?.input?.graph || s.run.id !== el.dataset.checkpoint) throw Error('실행 기록을 다시 선택하세요.')
      await editor.open(s.run)
      return editor.action(el)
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
    case 'lifecycle':
      return dialog('PC 적용 정책과 기록',lifecycleView(await get('/lifecycle')))
    case 'effect-open':
      modal.close()
      select(id)
      break
    case 'open':
      select(id)
      break
    case 'open-context': {
      const target = s.runs.find(r => r.id === id)
      if (!target?.hostSessionId || target.hostSessionId !== s.run?.hostSessionId)
        throw Error('이 세션에서 해당 실행을 찾을 수 없습니다.')
      select(id)
      chooseRole(s.role, 3)
      break
    }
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
    case 'split-diff':
    case 'split-log':
      return dockDetails(true,el.dataset.act==='split-diff'?0:1)
    case 'hide-pane':
      if(document.body.classList.contains('dd-details'))return dockDetails(false)
      s.hidden = !s.mobile
      s.section = 'main'
      break
    case 'mode':
      s.mode = Number(mode)
      break
    case 'role':
      chooseRole(role, tasks(s.run)[role]?.patch ? 0 : 1)
      if(document.body.classList.contains('dd-details')){
        editor.follow(s.run,role)
        studio.follow(s.run.id,role)
      }
      break
    case 'first-error': {
      const row=el.closest('.candidate')?.querySelector('[data-failed-case]')
      if(!row) return
      const open=row.closest('details')
      if(open)open.open=true
      row.focus({preventScroll:true})
      row.scrollIntoView({block:'center'})
      if(!s.mobile) {
        chooseCandidate(role)
        paint()
        const current=[...document.querySelectorAll('[data-act="first-error"]')].find(b=>b.dataset.role===role)
          ?.closest('.candidate')?.querySelector('[data-failed-case]')
        if(current) {
          const panel=current.closest('details')
          if(panel)panel.open=true
          current.focus({preventScroll:true})
          current.scrollIntoView({block:'center'})
        }
      }
      return
    }
    case 'candidate':
      chooseCandidate(role)
      break
    case 'tab':
      chooseRole(role, Number(tab), role ? 'role' : s.diffMode, !role)
      paint()
      $('#tab-' + tab)?.focus()
      return
    case 'diff-mode':
      s.diffMode = key
      cacheKey = ''
      break
    case 'unchanged':
      s.collapse = !s.collapse
      break
    case 'freeze':
      s.freeze = !s.freeze
      s.frozenRun=s.freeze?s.run:undefined
      if (s.freeze) {
        detailId++
        s.detail={...s.detail,transfers:s.detail.transfers||studio.live()?.events}
      } else cacheKey = ''
      break
    case 'recipe':
      if (d.recipe !== key) {
        d.recipe = key
        for (const k of Object.keys(d.roles)) if (!d.roles[k].touched) delete d.roles[k]
        if (key !== 'single') {
          delete d.checkpoint
          delete d.pointOps
          delete d.restorePoint
          delete d.restoreTitle
        }
      }
      break
    case 'detach-point':
      delete d.checkpoint
      delete d.pointOps
      delete d.restorePoint
      delete d.restoreTitle
      toast('복원 지점을 해제했습니다. 작업 폴더의 기준 파일로 시작합니다.')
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
        pointOps: undefined,
        newPaths:'',renamePaths:'',removePaths:'',lineEdit:false,readLines:'',
        restorePoint: undefined,
        restoreTitle: undefined,
      })
      toast('예제 작업을 불러왔습니다.')
      break
    }
    case 'project-index': {
      const { pickProjectFiles } = await import('./project-index.js')
      const dir=d.dir.trim()
      return pickProjectFiles({post,dialog,modal}, d, ({files,tests})=>{
        if(s.run || s.d!==d || dir!==d.dir.trim()) throw Error('PLAN_CHANGED')
        d.files=files.join('\n')
        d.tests=tests.join('\n')
        paint()
        toast('초안에 코드 '+files.length+'개와 테스트 '+tests.length+'개를 담았습니다.')
      })
    }
    case 'project':
      if (!d.dir.trim()) throw Error('작업 폴더를 먼저 입력하세요.')
      d.project = await post('/project', { dir: d.dir.trim() })
      toast('폴더를 확인했습니다.')
      break
    case 'key-reference': {
      const value = el.closest('.row').querySelector('select').value
      await post('/providers/key-reference', { provider: id, index: value === '' ? null : Number(value), revision: key })
      await probe(d, true)
      toast(value === '' ? 'API 키 연결을 해제했습니다.' : '키 연결을 변경했습니다. 새 실행 계획을 확인하세요.')
      break
    }
    case 'connections':
    case 'probe':
      await probe(d, act === 'connections')
      break
    case 'role-skills':
      return roleSkills(d, role, { dialog, post, paint })
    case 'model-advice': {
      const {adviseModel}=await import('./model-advice.js')
      const options=modelAdviceRequest(d,role)
      const signature=JSON.stringify(options)
      return adviseModel({dialog,modal},{...options,dir:d.dir,runs:s.runs},replacement=>{
        if(s.run||d!==s.d||signature!==JSON.stringify(modelAdviceRequest(d,role)))
          throw Error('PLAN_CHANGED')
        Object.assign(d.roles[role],replacement,{touched:true})
        paint()
        toast('선택한 모델을 역할 초안에 반영했습니다.')
      })
    }
    case 'preview':
      return previewDraft(d)
    default:
      return runAction(s, el, { select, paint, dialog, get, post, mutate, toast, replan:editor.replan,rulePlan:editor.rulePlan })
  }
  paint()
}
document.addEventListener('click', async (ev) => {
  // This one action must remain available during a blocking Apply/Undo.
  // Its own operation UUID cannot target an earlier or a later round.
  const stop=ev.target.closest('button[data-write-stop]')
  if(stop&&modal.contains(stop)){
    if(stop.disabled)return
    stop.disabled=true
    try {
      await request('/writes/'+encodeURIComponent(stop.dataset.writeStop)+'/stop',{},true)
      stop.textContent=document.documentElement.lang==='en'?'Stop requested':'중단 요청 접수'
    }catch(err){
      if(stop.isConnected){
        stop.disabled=err.message==='WRITE_FINISHED'
        $('#failure').textContent=errorText(err.message)
      }
    }
    return
  }
  const el = ev.target.closest('button[data-act]')
  if (!el || busy) return
  if (['submit','deny-tool'].includes(el.dataset.act) && lockExpiredDecision(modal)) return
  busy = true
  revision++
  document.body.setAttribute('aria-busy', 'true')
  const pending = setTimeout(() => {
    if (modal.open) $('#failure').textContent = '확인하는 중…'
    else toast('확인하는 중…')
  }, 500)
  try {
    if (modal.open) $('#failure').textContent = ''
    if (modal.contains(el) && ['submit','deny-tool','confirm-kept'].includes(el.dataset.act) && decisionWatch &&
        !(await currentDecision(decisionWatch))) return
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
  if (modal.open) return
  submit = null
  const timed = modal.dataset.expires || decisionWatch
  decisionWatch = undefined
  delete modal.dataset.obsolete
  delete modal.dataset.expires
  modal.replaceChildren()
  if (timed) void refresh()
})
document.addEventListener('input', (ev) => {
  const el = ev.target
  if(el.closest('#workbench'))return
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
  if(role&&['provider','model'].includes(field)){delete target.localSteps;delete target.localCheck;delete target.localDetail}
  if(['recipe','dir'].includes(field))for(const r of Object.values(d.roles)){
    if(r){delete r.localSteps;delete r.localCheck;delete r.localDetail}
  }
  if (field==='provider'||field==='model'){delete target.effort;delete target.nativeCodex}
  if(['dir','recipe','provider','model'].includes(field)){delete d.localSteps;delete d.localCheck;delete d.localDetail}
  if (field === 'provider') {
    delete target.outputTokens
    target.model = defaultModelFor(value)
    target.skills = ''
    target.hooks = ''
  }
  if (['dir','localOnly','recipe'].includes(field)&&d.roles.single?.nativeCodex) {
    delete d.roles.single.nativeCodex
    if (!ev.isComposing) paint()
  }
  if (field === 'localOnly') {
    d.detected = false
    d.profiles = []
  }
  if (field === 'dir') {
    desk.guardDraft()
    d.resources = null
    d.project = null
    const previousCheckpoint = d.checkpoint
    d.newPaths=d.renamePaths=d.removePaths=d.readLines=''
    d.lineEdit=false
    delete d.checkpoint
    delete d.pointOps
    delete d.restorePoint
    delete d.restoreTitle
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
  if (ev.target.id === 'diff-file' && s.run && s.tab===0) {
    const {scope} = ev.target.dataset
    s.diffFiles.delete(scope)
    if (ev.target.value) s.diffFiles.set(scope,ev.target.value)
    if (s.diffFiles.size>80) s.diffFiles.delete(s.diffFiles.keys().next().value)
    render($('#pane'),inspector(s))
    $('#diff-file')?.focus({preventScroll:true})
    return
  }
  if (ev.target.id === 'log-attempt') {
    viewAttempt(s.run?.id,s.role,ev.target.value,s.tab)
    return
  }
  if (ev.target.id === 'role') {
    chooseRole(ev.target.value, s.tab)
      if(document.body.classList.contains('dd-details')){
        editor.follow(s.run,s.role)
        studio.follow(s.run.id,s.role)
      }
    paint()
  }
})
document.addEventListener('keydown', (ev) => {
  if($('#dd-commands').open)return
  if(usage.isOpen())return
  if(ev.target.closest?.('#workbench'))return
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
    const health=await get('/health')
    selectCommand(health.engine)
    features = new Set(health.features)
    desktopTools($('#dd-commands'),{
      toast,desk,editor,studio,visibleRun,visibleRole,showDetails,features,
      language,
      planning:()=>usage.planning(),
      resources:()=>usage.resources(),
      updates:()=>showUpdates({get,post,dialog,modal,toast,localOnly:()=>!!(
        editor.summary()?.graph?.localOnly || visibleRun()?.input?.localOnly || (!editor.isOpen()&&!s.run&&s.d.localOnly)
      )}),
      available:()=>!!token&&!busy&&!document.querySelector('dialog[open]:not(#dd-commands)'),
      go:act=>dispatch({dataset:{act}}),
      focus:()=>{studio.hide();editor.hide();sessionStorage.acCanvas='focus';paint()},
      get,post,
    })
    installUsageReminders(toast)
    for (const id of ['canvas', 'personal_bots', 'mobile_remote', 'skill_management'])
      document.documentElement.classList.toggle('without-' + id, !features.has(id))
    Object.assign(s, await readDashboard())
    select(nativeRun && /^[a-f0-9-]{36}$/.test(nativeRun) && s.runs.some(r=>r.id===nativeRun)
      ? nativeRun : sessionStorage.canvasSelection)
    paint()
    appliedCursor = s.cursor
    void subscribe()
    shell.hidden = false
    $('#auth').hidden = true
    if (sessionStorage.canvasPending) void refresh(true)
    dashboardTimer = setInterval(refresh, 2200)
    clockTimer = setInterval(updateTime, 250)
    const page = sessionStorage.acCanvas
    if(initialView==='swarm'&&features.has('canvas')&&!page){
      await editor.previewSwarm()
      return
    }
    if (features.has('canvas') && (page === 'edit' || (page === 'run' && s.run?.input?.graph)))
      await editor.open(page === 'run' ? s.run : null).catch((err) => toast(errorText(err.message)))
    if(page==='run' && editor.runId()===s.run?.id && s.run?.input?.graph) {
      const selected=editor.lastNode(s.run.id)||s.role
      editor.follow(s.run,selected)
      if(sessionStorage.ddDock===s.run.id) studio.open(true,selected)
    }
    if(initialView==='usage'&&features.has('focus'))document.querySelector('[data-usage-dashboard]')?.click()
  } catch (err) {
    if (!token) return signedOut()
    const en = document.documentElement.lang === 'en'
    const reload = document.createElement('button')
    reload.type = 'button'
    reload.textContent = en ? 'Retry connection' : '다시 연결'
    // The one-use ticket has already been removed from the URL. Reuse the
    // browser session and reload state without replaying the original action.
    reload.onclick = () => location.reload()
    $('#auth-text').replaceChildren(
      (en ? 'Check the local daemon. ' : 'PC에서 데몬이 실행 중인지 확인하세요. ') + errorText(err.message) + ' ', reload,
    )
  }
}
void boot()

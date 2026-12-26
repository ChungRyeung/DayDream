import * as ui from './view.js'
import { t, locale, selectLanguage } from './language.js'
import {
  pairingToken,
  matches,
  matchesBot,
  permitted,
  payload,
  notificationChanges,
  notificationView,
  notices,
  topic,
} from './state.js'

const topbar = document.querySelector('#top')
const page = document.querySelector('#page')
const dock = document.querySelector('#dock')
const modal = document.querySelector('#sheet')
const status = document.querySelector('#notice')
const s = { page: 'home', online: false }
let invitation,
  claim,
  pairingTimer,
  pairedOnce,
  pairBusy = false
let source, watchdog, reconnect, heartbeat, noticeTimer, installer, appliedCursor
let epoch = 0,
  readId = 0,
  decision,
  uncertain,
  previous,
  registration
let topics = []
let pushSettings, pushReading = 0, pushBusy = false
const prefs = 'canvas.mobile.alerts'
const reminderPrefix='daydream-status-'
let reminderTag='',reminderQueue=Promise.resolve(),ackTimer
const reminderTopics=()=>topics.filter(t=>t!=='complete'&&Object.hasOwn(notices,t)).sort()
async function getReminders(reg){
  return (await reg.periodicSync.getTags()).filter(tag=>tag.startsWith(reminderPrefix))
}
function scheduleReminders(enable){
  // Registration names contain only notification categories. Never store
  // an account, pairing identifier, command or cursor in the browser.
  reminderQueue=reminderQueue.then(async()=>{
    const reg=registration
    if(!reg?.periodicSync)return
    try{
      for(const tag of await getReminders(reg))await reg.periodicSync.unregister(tag)
      reminderTag=''
      if(enable&&s.online&&s.session){
        const active=reminderTopics()
        if(!active.length)throw Error()
        const tag=reminderPrefix+active.join('.')
        await reg.periodicSync.register(tag,{minInterval:60*60*1000})
        reminderTag=tag
      }
    }catch{
      notice('백그라운드 알림 설정을 변경할 수 없습니다. 브라우저의 사이트 권한을 확인하세요.')
    }
    if(s.page==='settings')render()
  }).catch(()=>{})
}
function acknowledge(mine){
  if(ackTimer)return
  ackTimer=setTimeout(()=>{
    ackTimer=undefined
    if(!s.online||!s.session||mine!==epoch||!appliedCursor)return
    void api('/events/bookmark',{cursor:appliedCursor},{'X-CSRF-Token':s.session.csrfToken}).catch(()=>{})
  },600)
}

// Keep the endpoint in PushManager. Never persist the user's subscription in
// app storage, or send the browser's encryption keys or auth secret to the PC.
function applicationKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{87}$/.test(value)) throw Error()
  const raw = atob(value.replaceAll('-', '+').replaceAll('_', '/') + '=')
  if (raw.length !== 65 || raw.charCodeAt(0) !== 4) throw Error()
  return Uint8Array.from(raw, (ch) => ch.charCodeAt(0))
}
function sameServer(subscription, key) {
  const registered = subscription?.options?.applicationServerKey
  if (!registered) return false
  const bytes = new Uint8Array(registered)
  return bytes.length === key.length && key.every((byte, i) => byte === bytes[i])
}
async function loadPush() {
  if (!s.online || s.page !== 'settings' || pushBusy) return
  const read = ++pushReading
  const reg = registration
  if (!reg?.pushManager || !('Notification' in window)) {
    pushSettings = { unsupported: true }
    return render()
  }
  try {
    const [pc, sub] = await Promise.all([api('/push'), reg.pushManager.getSubscription()])
    if (read !== pushReading || !s.online) return
    const key = pc.available ? applicationKey(pc.publicKey) : undefined
    pushSettings = {
      available: !!key,
      publicKey: pc.publicKey,
      canRemember: pc.canRemember, remember:pc.remember,
      topics: pc.subscribed ? pc.topics : (topics.length?[...topics]:['waiting','question','failed','recovery']),
      active: !!key && !!pc.subscribed && sameServer(sub, key) && Notification.permission === 'granted',
      existing: !!sub || !!pc.subscribed,
    }
  } catch (error) {
    if (read !== pushReading || !s.online) return
    if (error.status === 401) return expired()
    pushSettings = { failed: true }
  }
  if (s.page === 'settings') render()
}
async function unsubscribeBrowser() {
  const reg = registration ?? await navigator.serviceWorker?.getRegistration('/')
  const sub = await reg?.pushManager?.getSubscription()
  if (sub && !(await sub.unsubscribe())) throw Error()
  for (const n of (await reg?.getNotifications?.({ tag: 'daydream-push' })) ?? []) n.close()
}
async function changePush(action) {
  if (action === 'reload') return loadPush()
  if (pushBusy || !s.online || !s.session || !registration?.pushManager) return
  const mine = epoch
  const headers = { 'X-CSRF-Token': s.session.csrfToken }
  const settings = pushSettings
  if(action!=='disable'&&!settings?.topics?.length)return notice('푸시 알림 종류를 선택하거나 Web Push를 꺼 주세요.')
  const manager = registration.pushManager
  const current = () => s.online && epoch === mine
  pushBusy = true
  pushReading++
  render()
  let created
  try {
    if (action === 'disable') {
      // Revoke locally even if the PC went offline after the button press.
      const results = await Promise.allSettled([
        api('/push', { disable: true }, headers), unsubscribeBrowser(),
      ])
      if (results.some((result) => result.status === 'rejected')) throw Error()
      if (current()) notice('이 기기의 Web Push 알림을 껐습니다.')
      return
    }
    if (!settings?.available || !['enable', 'replace'].includes(action)) return
    const applicationServerKey = applicationKey(settings.publicKey)
    if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted')
      throw Error()
    if (!current()) return
    let sub = await manager.getSubscription()
    if (!current()) return
    if (sub && !sameServer(sub, applicationServerKey)) {
      // A restart may rotate the PC's key. Never replace an existing
      // subscription silently, including if the state changed in another tab.
      if (action !== 'replace' || !settings.existing || !(await sub.unsubscribe())) throw Error()
      sub = undefined
    }
    if (!current()) return
    if (!sub) {
      sub = created = await manager.subscribe({ userVisibleOnly: true, applicationServerKey })
    }
    if (!current()) throw Error()
    const result = await api('/push', { publicKey: settings.publicKey, endpoint: sub.endpoint,
      topics:settings.topics, remember:!!settings.canRemember&&!!settings.remember }, headers)
    if (!result.subscribed || result.publicKey !== settings.publicKey) throw Error()
    if (current()) notice('이 기기의 Web Push 알림을 켰습니다.')
  } catch (error) {
    if (created) await created.unsubscribe().catch(() => {})
    if (!current()) return
    if (error.status === 401) return expired()
    notice(action === 'disable'
      ? '해제 상태를 확인하세요. 필요하면 브라우저의 알림 권한을 취소하세요.'
      : '등록하지 못했습니다. 브라우저 권한과 PC 알림 설정을 확인하세요.')
  } finally {
    pushBusy = false
    if (s.online && s.page === 'settings') {
      pushSettings = undefined
      render()
      void loadPush()
    }
  }
}

function notice(message) {
  status.textContent = t(message)
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => (status.textContent = ''), 2700)
}
async function api(path, body, extra = {}) {
  const res = await fetch('/api' + path, {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: body ? { 'Content-Type': 'application/json', ...extra } : extra,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(body ? 90000 : 15000),
  })
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    throw Object.assign(Error('API'), { status: res.status, code: data?.error })
  }
  return res.json()
}
function lockForm(form, locked) {
  for (const input of form.elements) input.disabled = locked
}
function closeSheet() {
  modal.close()
  modal.replaceChildren()
  decision = undefined
  s.flow = undefined
}
function reset() {
  pushReading++
  pushSettings = undefined
  clearTimeout(ackTimer)
  ackTimer=undefined
  epoch++
  readId++
  source?.close()
  clearTimeout(watchdog)
  clearTimeout(reconnect)
  s.online = false
  s.session = s.snapshot = s.detail = s.bot = undefined
  topbar.replaceChildren()
  dock.replaceChildren()
  closeSheet()
}
function unpaired(message) {
  reset()
  scheduleReminders(false)
  clearAlerts([])
  appliedCursor = previous = uncertain = s.runId = s.botId = claim = undefined
  s.page = 'home'
  clearTimeout(pairingTimer)
  page.innerHTML = ui.welcome(message, !!invitation)
}
function expired() {
  invitation = undefined
  void unsubscribeBrowser().catch(() => {})
  unpaired(pairedOnce ? '인증이 만료되었거나 연결이 해제되었습니다. 새 QR로 다시 연결하세요.' : '')
}
function connectionLost() {
  reset()
  clearAlerts([])
  status.textContent = ''
  page.innerHTML = ui.offline(s.last)
  if (navigator.onLine) reconnect = setTimeout(connect, 3500)
}

async function pair(form) {
  if (pairBusy || claim) return
  if (!navigator.onLine) return notice('네트워크 연결을 확인하세요.')
  const data = new FormData(form)
  const token = invitation || pairingToken(data.get('link'), location.origin)
  const name = String(data.get('name')).trim()
  if (!token || !name) return notice('이 PC의 연결 주소와 기기 이름을 확인하세요.')
  pairBusy = true
  lockForm(form, true)
  invitation = undefined
  form.reset()
  try {
    claim = await api('/pairing/claim', { token, name })
    page.innerHTML = ui.welcome('', false, claim)
    await poll()
  } catch (error) {
    unpaired(
      error.status === 429
        ? '연결 요청이 많습니다. 잠시 후 새 QR로 시도하세요.'
        : '연결 요청을 확인할 수 없습니다. PC에서 새 QR을 만드세요.',
    )
  } finally {
    pairBusy = false
  }
}

async function poll() {
  if (!claim) return
  const base = '/pairing/' + encodeURIComponent(claim.id)
  const headers = { 'X-Pair-Claim': claim.claimToken }
  let status
  try {
    ;({ status } = await api(base + '/status', undefined, headers))
  } catch (error) {
    if (error.status && error.status !== 429) return unpaired('주소가 만료되었습니다. 새 QR로 연결하세요.')
    if (Date.now() >= Date.parse(claim.expiresAt)) return unpaired('연결 시간이 지났습니다.')
    pairingTimer = setTimeout(poll, 3500)
    return
  }
  if (status === 'awaiting_pc') {
    pairingTimer = setTimeout(poll, 1600)
    return
  }
  claim = undefined
  if (status !== 'approved')
    return unpaired(status === 'denied' ? 'PC에서 연결을 거부했습니다.' : '새 QR로 다시 연결하세요.')
  // Completion is one-shot, even if the response is lost. Recheck the cookie.
  try {
    await api(base + '/complete', {}, headers)
  } catch {
    /* Session check below. */
  }
  pairedOnce = true
  await connect()
}

async function askTopic(box) {
  const topic = box.name
  if (!Object.hasOwn(notices, topic)) return
  if (box.checked) {
    box.disabled = true
    try {
      if (
        !registration ||
        !('Notification' in window) ||
        (await Notification.requestPermission()) !== 'granted'
      )
        throw Error()
      if (!s.online) return
      topics = [...new Set([...topics, topic])]
    } catch {
      box.checked = false
      notice('홈 화면 설치와 브라우저 알림 권한을 확인하세요.')
    } finally {
      box.disabled = false
    }
  } else {
    topics = topics.filter((t) => t !== topic)
    clearAlerts(topics)
  }
  try {
    localStorage.setItem(prefs, JSON.stringify(topics))
  } catch {
    /* Session preference only. */
  }
  if(reminderTag)scheduleReminders(!!reminderTopics().length)
  if(s.page==='settings')render()
}
async function clearAlerts(active) {
  try {
    for (const n of (await registration?.getNotifications?.()) ?? []) {
      if (n.tag.startsWith('canvas-') && !active.includes(n.tag.slice(7))) n.close()
    }
  } catch {
    /* Permission may have been withdrawn in the operating system. */
  }
}
function notify(snapshot) {
  const next = notificationView(snapshot)
  const active = next.runs.map(topic)
  if (next.bots.some((b) => !b.questions && b.pending)) active.push('waiting')
  if (next.bots.some((b) => b.questions?.length)) active.push('question')
  clearAlerts(active)
  for (const key of notificationChanges(previous, next)) {
    if (!topics.includes(key) || !registration || snapshot.pushTopics?.includes(key)) continue
    try {
      registration
        .showNotification('DayDream', {
          body: notices[key],
          tag: 'canvas-' + key,
          icon: '/icon-192.png',
        })
        .catch(() => {})
    } catch {
      /* OS notifications never drive workflow requests. */
    }
  }
  previous = next
}

function render() {
  if (!s.online) return
  const meterOpen = page.querySelector('.meter')?.open
  topbar.innerHTML = ui.header(s.page === 'detail')
  if (s.page === 'detail') {
    page.innerHTML = s.detail
      ? ui.detail(s.detail)
      : '<p role="status" class="empty">최신 실행 정보 확인 중…</p>'
    dock.innerHTML = s.detail ? ui.actions(s.detail) : ''
  } else {
    page.innerHTML =
      s.page === 'bots'
        ? s.botId
          ? s.bot
            ? ui.bot(s.bot, s.snapshot)
            : '<p role="status" class="empty">개인 봇 확인 중…</p>'
          : ui.bots(s.snapshot)
        : s.page === 'flows'
          ? ui.flows(s.snapshot)
          : s.page === 'settings'
            ? ui.settings(s.session.device, s.last, topics, !!installer,
                {supported:!!registration?.periodicSync,active:!!reminderTag,allowed:!!reminderTopics().length},
                pushBusy ? { busy: true } : pushSettings)
            : ui.home(s.snapshot)
    dock.innerHTML = ui.nav(s.page)
  }
  const meter = page.querySelector('.meter')
  if (meter && meterOpen) meter.open = true
  for (const btn of document.querySelectorAll('[data-act]')) btn.disabled = !!s.pending
}
function navigate(view, id) {
  if (!s.online) return
  closeSheet()
  s.page = view
  s.runId = view === 'detail' ? id : undefined
  s.botId = view === 'bots' ? id : undefined
  s.detail = s.bot = undefined
  readId++
  render()
  window.scrollTo(0, 0)
  page.focus({ preventScroll: true })
  if (s.runId) loadDetail()
  if (s.botId) loadBot()
  if (view === 'settings') void loadPush()
}

async function loadBot() {
  const id = s.botId
  const serial = ++readId
  try {
    const bot = await api('/bots/' + encodeURIComponent(id))
    if (serial !== readId || s.botId !== id || !s.online) return
    if (
      !matchesBot(
        s.snapshot.bots?.find((b) => b.id === id),
        bot,
      )
    )
      return connect()
    s.bot = bot
    render()
  } catch (error) {
    if (serial !== readId || !s.online) return
    if (error.status === 401) return expired()
    if (!error.status) return connectionLost()
    navigate('bots')
    notice('봇을 열 수 없습니다. PC에서 공유 설정을 확인하세요.')
  }
}
async function loadDetail() {
  const run = s.snapshot.runs.find((r) => r.id === s.runId)
  if (!run) return navigate('home')
  const serial = ++readId
  try {
    const detail = await api('/runs/' + encodeURIComponent(run.id))
    if (serial !== readId || s.runId !== run.id || !s.online) return
    const now = s.snapshot.runs.find((r) => r.id === s.runId)
    if (!matches(now, detail)) {
      // State changed between snapshot and detail. No action until a fresh stream.
      return connect()
    }
    s.detail = detail
    render()
  } catch (error) {
    if (serial !== readId || !s.online) return
    if (error.status === 401) return expired()
    if (!error.status) return connectionLost()
    if (error.status === 409) return connect()
    navigate('home')
    notice('실행을 열 수 없습니다. PC에서 공개 범위와 상태를 확인하세요.')
  }
}
function snapshot(next) {
  const first = !s.online
  const old = s.snapshot?.cursor
  if (!next.cursor || !Array.isArray(next.runs) || !Array.isArray(next.flows)) throw Error('snapshot')
  s.last = Date.now()
  s.online = true
  s.snapshot = next
  if (first && s.page === 'settings') void loadPush()
  notify(next)
  if (old === next.cursor && !first) return
  if (
    decision &&
    (!permitted(s, decision.action, decision.ref) ||
      (decision.action === 'run' &&
        old !== next.cursor &&
        !next.flows.some((f) => JSON.stringify(f) === JSON.stringify(s.flow))))
  ) {
    closeSheet()
    if (!s.pending) notice('대상이 변경되었습니다. 최신 정보를 다시 검토하세요.')
  }
  if (s.page === 'detail') {
    const now = next.runs.find((r) => r.id === s.runId)
    if (!now) return navigate('home')
    if (matches(now, s.detail)) return
    s.detail = undefined
    render()
    loadDetail()
  } else if (s.page === 'bots' && s.botId) {
    const now = next.bots?.find((b) => b.id === s.botId)
    if (!now) return navigate('bots')
    if (matchesBot(now, s.bot)) return render()
    s.bot = undefined
    render()
    loadBot()
  } else if (first || s.page !== 'settings') render()
}
function pulse() {
  heartbeat = Date.now()
  clearTimeout(watchdog)
  watchdog = setTimeout(connectionLost, 18000)
}
async function connect() {
  if (claim || invitation || (pairBusy && !pairedOnce)) return
  reset()
  page.innerHTML = '<p class="empty" role="status">PC와 동기화하는 중…</p>'
  if (!navigator.onLine) return connectionLost()
  const mine = epoch
  try {
    const session = await api('/session')
    if (mine !== epoch) return
    pairedOnce = true
    s.session = session
    if (uncertain) {
      const key = uncertain
      try {
        const result = await api('/requests/' + encodeURIComponent(key))
        if (mine !== epoch) return
        if (result.ok) notice('PC에서 이전 요청을 확인했습니다.')
        if (result.runId) {
          s.runId = result.runId
          s.page = 'detail'
          notice('PC에서 이전 요청을 확인했습니다.')
        }
      } catch (error) {
        if (error.status !== 404) throw error
        if (mine !== epoch) return
        notice('PC에서 이전 요청을 찾지 못했습니다. 실행 상태를 먼저 확인하세요.')
      }
      uncertain = undefined
    }
    // The phone keeps only a volatile cursor. When missing the PC can use
    // the last confirmed mark for this exact cookie and sharing epoch.
    source = new EventSource('/api/events' + (appliedCursor ? '?after=' + appliedCursor : ''))
    pulse()
    source.addEventListener('ping', () => {
      if (mine === epoch) pulse()
    })
    source.onmessage = (event) => {
      if (mine !== epoch) return
      pulse()
      try {
        const next = JSON.parse(event.data)
        if (next.cursor !== event.lastEventId || !/^[a-f0-9]{64}$/.test(next.cursor)) return connectionLost()
        snapshot(next)
        if (mine === epoch) {
          appliedCursor = next.cursor
          acknowledge(mine)
        }
      } catch {
        connectionLost()
      }
    }
    source.onerror = () => {
      if (mine === epoch) connectionLost()
    }
  } catch (error) {
    if (mine !== epoch) return
    if (error.status === 401 || error.status === 403) expired()
    else connectionLost()
  }
}

function showDecision(button) {
  const { act: action, index } = button.dataset
  const r = s.detail
  let ref
  if (action === 'run') ref = s.flow = s.snapshot.flows[index]
  if (action === 'human') ref = r?.human?.[index]
  if (action === 'bot-toggle') ref = s.bot?.rules[index]
  if (action === 'bot-reply' || action === 'bot-retract') ref = s.bot?.items[index]
  if (!permitted(s, action, ref)) return notice('최신 상태를 확인하세요.')
  if (action === 'prepare' && index !== '') ref = r.candidates[index]
  if (action === 'decide') ref = index
  if (action === 'retry') ref = r.roles[index]
  if (action === 'comment')
    ref = {
      role: r.roles[index],
      path: button.dataset.path,
      side: button.dataset.side,
      line: Number(button.dataset.line),
    }
  decision = { action, ref }
  modal.innerHTML = ui.sheet(action, r, ref)
  modal.showModal()
}

async function submit(form) {
  if (!decision || s.pending) return
  const { action, ref } = decision
  if (!navigator.onLine || Date.now() - heartbeat > 18000) return connectionLost()
  if (!permitted(s, action, ref)) {
    closeSheet()
    notice('상태가 바뀌었습니다. 다시 확인하세요.')
    return connect()
  }
  let body
  try {
    body = payload(action, s.detail, new FormData(form), ref)
  } catch (error) {
    form.querySelector('#error').textContent = t(error.message)
    return
  }
  const key = crypto.randomUUID()
  const device = s.session.device.id
  const path =
    action === 'bot-toggle'
      ? '/bot-automations/' + encodeURIComponent(ref.id) + '/toggle'
      : action === 'bot-reply' || action === 'bot-retract'
        ? '/bots/' + encodeURIComponent(s.botId) + '/' + action.slice(4)
        : action === 'logout'
          ? '/logout'
          : action === 'run'
            ? '/flows/run'
            : '/runs/' + encodeURIComponent(s.runId) + '/' + action
  const headers = { 'X-CSRF-Token': s.session.csrfToken, 'Idempotency-Key': key }
  s.pending = key
  closeSheet()
  render()
  notice('PC에서 요청을 처리하고 있습니다.')
  try {
    const result = await api(path, body, headers)
    if (action === 'logout') {
      void unsubscribeBrowser().catch(() => notice('브라우저 설정에서 알림 권한도 해제하세요.'))
      notice('연결을 해제했습니다.')
      return unpaired()
    }
    if (device !== s.session?.device.id) return
    if (result.runId) {
      s.runId = result.runId
      s.page = 'detail'
    }
    notice(action === 'comment' ? '의견을 저장했습니다.' : 'PC에서 요청을 처리했습니다.')
  } catch (error) {
    if (error.status === 401) return expired()
    if (!error.status || error.status >= 500) {
      if (action !== 'logout') uncertain = key
      notice('요청 결과를 확인하고 있습니다. 자동으로 다시 보내지 않습니다.')
    } else if (
      ['LOCAL_INFERENCE_REQUIRED', 'LOCAL_ONLY_UNVERIFIED', 'RESEARCH_MODEL_RESTRICTED'].includes(error.code)
    ) {
      notice('모델 호출을 시작할 수 없습니다. PC에서 로컬 서버 상태와 모델 사용 조건을 확인하세요.')
    } else if (error.status === 403) {
      notice('현재 권한으로 요청할 수 없습니다. PC에서 확인하세요.')
    } else {
      notice('요청을 처리할 수 없습니다. 최신 상태와 입력을 확인하세요.')
    }
  } finally {
    s.pending = undefined
    if (!claim && !invitation && !document.querySelector('#pair')) connect()
  }
}
document.addEventListener('submit', (event) => {
  event.preventDefault()
  if (event.target.id === 'pair') pair(event.target)
  if (event.target.id === 'decision') submit(event.target)
})
document.addEventListener('change', (event) => {
  if(pushSettings && event.target.matches('[data-push-topic]')){
    const name=event.target.dataset.pushTopic
    pushSettings.topics=event.target.checked?[...new Set([...pushSettings.topics,name])]:
      pushSettings.topics.filter(t=>t!==name)
  }
  if(pushSettings && event.target.matches('[data-push-persist]'))pushSettings.remember=event.target.checked
  if (event.target.matches('[data-topic]')) askTopic(event.target)
  if(event.target.matches('[data-reminder]')){
    event.target.disabled=true
    scheduleReminders(event.target.checked)
  }
})
document.addEventListener('click', (event) => {
  const button = event.target.closest('button')
  if (!button || button.disabled) return
  if (button.hasAttribute('data-language')) {
    if (s.pending || modal.open || (pairBusy && !claim)) return
    selectLanguage(locale() === 'ko' ? 'en' : 'ko')
    if (s.online) return render()
    const form = page.querySelector('#pair')
    if (form || claim) {
      const data = form ? new FormData(form) : undefined
      const message = page.querySelector('[role="alert"]')?.textContent
      page.innerHTML = ui.welcome(message, !!invitation, claim)
      const fresh = page.querySelector('#pair')
      if (fresh && data) for (const field of ['link','name']) {
        if (fresh.elements[field] && data.has(field)) fresh.elements[field].value = data.get(field)
      }
    } else page.innerHTML = ui.offline(s.last)
    return
  }
  if (button.dataset.jump) {
    const target = document.getElementById(button.dataset.jump)
    target?.focus({preventScroll:true})
    target?.scrollIntoView({block:'start'})
    return
  }
  const { nav, run, act } = button.dataset
  if (nav === 'close') return closeSheet()
  if (nav === 'reload') return connect()
  if (!s.online || s.pending) return
  if (!navigator.onLine || Date.now() - heartbeat > 18000) return connectionLost()
  if (button.dataset.push) return void changePush(button.dataset.push)
  if (button.dataset.choice !== undefined && decision?.action === 'bot-reply') {
    const input = modal.querySelector('textarea[name="answer"]')
    input.value = decision.ref.question.choices[button.dataset.choice]
    return input.focus()
  }
  if (button.dataset.bot) return navigate('bots', button.dataset.bot)
  if (nav === 'install') {
    installer?.prompt()
    installer = undefined
    render()
    return
  }
  if (nav) return navigate(nav === 'back' ? 'home' : nav)
  if (run) return navigate('detail', run)
  if (act) return showDecision(button)
})
modal.addEventListener('cancel', closeSheet)
window.addEventListener('offline', () => {
  if (!claim && !document.querySelector('#pair')) connectionLost()
})
window.addEventListener('online', () => {
  if (!s.online && !document.querySelector('#pair')) connect()
})
document.addEventListener('visibilitychange', () => {
  if (
    document.visibilityState === 'visible' &&
    !claim &&
    !document.querySelector('#pair') &&
    (!s.online || Date.now() - heartbeat > 6500)
  )
    connect()
})
window.addEventListener('pageshow', (event) => {
  if (event.persisted && !claim && !document.querySelector('#pair')) connect()
})
window.addEventListener('pagehide', () => {
  if (!claim && !document.querySelector('#pair')) {
    reset()
    page.replaceChildren()
  }
})
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault()
  installer = event
  if (s.page === 'settings') render()
})

export function start(token) {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('/sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then(async(reg) => {
        registration=reg
        void loadPush()
        if(reg.periodicSync){
          reminderTag=(await getReminders(reg))[0]||''
          if(invitation||!reminderTopics().length)scheduleReminders(false)
          if(s.page==='settings')render()
        }
      })
      .catch(() => {})
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data === 'mobile-home' && !s.pending) {
        s.page = 'home'
        s.botId = s.runId = undefined
        connect()
      }
    })
  }
  try {
    if ('Notification' in window && Notification.permission === 'granted')
      topics = JSON.parse(localStorage.getItem(prefs) || '[]').filter((t) => Object.hasOwn(notices, t))
  } catch {
    /* Notifications disabled. */
  }
  if (token) {
    invitation = /^[-_a-zA-Z0-9]{43}$/.test(token) ? token : undefined
    unpaired(invitation ? '' : '올바른 연결 주소가 아닙니다.')
  } else connect()
}

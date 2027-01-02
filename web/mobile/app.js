import * as ui from './view.js'
import { t, locale, selectLanguage } from './language.js'
import {
  pairingToken,
  matches,
  matchesBot,
  decisionDeadline,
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
const mobileVersion = '1.19.0-mobile-9'
let updateNeeded=false
let invitation,
  claim,
  pairingTimer,
  pairedOnce,
  pairBusy = false
let source, watchdog, reconnect, heartbeat, noticeTimer, installer, appliedCursor
let deadlineTimer, deviceId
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
// Acknowledge the delivery notice only. If this POST or the original reply
// gets lost, the PC will show the notice in this device's next snapshot.
async function seen(key, manual = false) {
  if (!s.session || document.hidden) return
  const mine = epoch
  try {
    await api('/requests/seen', { key }, { 'X-CSRF-Token': s.session.csrfToken })
    if (manual && mine === epoch) notice('목록에서 확인 처리했습니다.')
  } catch (error) {
    if (mine !== epoch) return
    if (error.status === 401) return expired()
    if (manual) notice('표시를 갱신하지 못했습니다. 원래 요청을 다시 보내지 마세요.')
  }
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
function updateScreen(){
  if(!updateNeeded){
    updateNeeded=true
    clearTimeout(pairingTimer)
    reset()
    invitation=claim=undefined
    clearTimeout(noticeTimer)
    status.textContent=''
  }
  const en=locale()==='en'
  page.innerHTML='<div class="intro" role="alert"><h1>'+
    (en?'Update DayDream':'DayDream 업데이트 필요')+'</h1><p>'+
    (en?'This screen no longer matches your PC. Refresh, then check pending receipts before sending anything again. Request a new QR if pairing was interrupted.':
      'PC와 휴대폰 화면의 버전이 다릅니다. 새로고침한 뒤 미확인 접수부터 확인하세요. 연결 중이었다면 PC에서 새 QR을 발급하세요.')+
    '</p><button type="button" data-update>'+ (en?'Update and reload':'업데이트 및 새로고침')+'</button></div>'
  const button=page.querySelector('[data-update]')
  if(button)button.onclick=async()=>{
    button.disabled=true
    try{
      const reg=registration??await navigator.serviceWorker?.getRegistration()
      await reg?.update()
      if(reg?.installing){
        await new Promise((resolve,reject)=>{
          const next=reg.installing
          const timer=setTimeout(()=>reject(Error('update')),12000)
          const check=()=>{
            if(!['activated','redundant'].includes(next.state))return
            clearTimeout(timer)
            if(next.state==='activated')resolve()
            else reject(Error('update'))
          }
          next.addEventListener('statechange',check)
          check()
        })
      }
      location.reload()
    }catch{
      button.disabled=false
      notice(en?'Reconnect to the PC and try again.':'PC와의 연결을 확인한 뒤 다시 시도하세요.')
    }
  }
}
async function api(path, body, extra = {}) {
  if(updateNeeded)throw Object.assign(Error('API'),{status:412,code:'MOBILE_UPDATE_REQUIRED'})
  const res = await fetch('/api' + path, {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { ...(body?{'Content-Type':'application/json'}:{}), ...extra, 'X-DayDream-Mobile':mobileVersion },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(body ? 90000 : 15000),
  })
  const revision=res.headers?.get?.('x-daydream-mobile')
  if(revision&&revision!==mobileVersion){
    updateScreen()
    throw Object.assign(Error('API'),{status:412,code:'MOBILE_UPDATE_REQUIRED'})
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    if(data?.error==='MOBILE_UPDATE_REQUIRED')updateScreen()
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
  source = undefined
  clearTimeout(deadlineTimer)
  clearTimeout(watchdog)
  clearTimeout(reconnect)
  s.online = false
  s.session = s.snapshot = s.detail = s.bot = undefined
  topbar.replaceChildren()
  dock.replaceChildren()
  closeSheet()
}
function clearDevice() {
  deviceId = appliedCursor = previous = uncertain = s.runId = s.botId = s.last = s.pending = undefined
  s.page = 'home'
  status.textContent = ''
  clearTimeout(noticeTimer)
}
function unpaired(message) {
  if(updateNeeded)return updateScreen()
  reset()
  clearDevice()
  scheduleReminders(false)
  clearAlerts([])
  claim = undefined
  clearTimeout(pairingTimer)
  page.innerHTML = ui.welcome(message, !!invitation)
}
function expired() {
  invitation = undefined
  void unsubscribeBrowser().catch(() => {})
  unpaired(pairedOnce ? '인증이 만료되었거나 연결이 해제되었습니다. 새 QR로 다시 연결하세요.' : '')
}
function connectionLost() {
  if(updateNeeded)return updateScreen()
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

function reference(action, index) {
  if (action === 'run') return s.snapshot.flows[index]
  if (action === 'human') return s.detail?.human?.[index]
  if (action === 'retry') return s.detail?.roles?.[index]
  if (action === 'bot-toggle') return s.bot?.rules[index]
  if (action === 'bot-reply' || action === 'bot-retract') return s.bot?.items[index]
}
function refreshDeadlines() {
  clearTimeout(deadlineTimer)
  if (!s.session) return
  const now = Date.now()
  let next = Date.parse(s.session.device.expiresAt)
  if (!(next > now)) return expired()
  for (const btn of document.querySelectorAll('[data-act]')) {
    const { act, index } = btn.dataset
    const end = decisionDeadline(act, s.detail, reference(act, index))
    btn.disabled = !!s.pending || !(end > now)
    if (end > now) next = Math.min(next, end)
  }
  if (decision) {
    const end = Math.min(decisionDeadline(decision.action, s.detail, decision.ref),decision.retry?.plan.expires??Infinity)
    if (end > now) next = Math.min(next, end)
    else {
      closeSheet()
      notice('대상이 변경되었습니다. 최신 정보를 다시 검토하세요.')
    }
  }
  // Long-lived device grants can exceed the browser's signed timer range.
  deadlineTimer = setTimeout(refreshDeadlines, Math.min(next - now, 2_147_483_647))
}
function render() {
  if(updateNeeded)return updateScreen()
  if (!s.online) return
  const meterOpen = page.querySelector('.meter')?.open
  topbar.innerHTML = ui.header(s.page === 'detail', s.page === 'home' ? 0 : s.snapshot.unconfirmed?.length)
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
  refreshDeadlines()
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
  const priorCount = s.snapshot?.unconfirmed?.length ?? 0
  if (!next.cursor || !Array.isArray(next.runs) || !Array.isArray(next.flows)) throw Error('snapshot')
  s.last = Date.now()
  s.online = true
  s.snapshot = next
  if (first && s.page === 'settings') void loadPush()
  notify(next)
  if (old === next.cursor && !first) return
  if (!first && priorCount !== (next.unconfirmed?.length ?? 0))
    topbar.innerHTML = ui.header(s.page === 'detail', s.page === 'home' ? 0 : next.unconfirmed?.length)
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
  if(updateNeeded)return updateScreen()
  if (document.hidden || claim || invitation || (pairBusy && !pairedOnce)) return
  reset()
  page.innerHTML = '<p class="empty" role="status">PC와 동기화하는 중…</p>'
  if (!navigator.onLine) return connectionLost()
  const mine = epoch
  try {
    const session = await api('/session')
    if (mine !== epoch) return
    if (!session?.device?.id || !session.csrfToken || !(Date.parse(session.device.expiresAt) > Date.now()))
      return expired()
    // A different tab can replace the cookie while this view is suspended.
    // Its identity must not inherit the old cursor or a pending request.
    if (deviceId && deviceId !== session.device.id) clearDevice()
    deviceId = session.device.id
    pairedOnce = true
    s.session = session
    refreshDeadlines()
    if (mine !== epoch) return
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
        if (error.status !== 404 && error.status !== 403) throw error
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
  let ref = reference(action, index)
  if (action === 'run') s.flow = ref
  if (!permitted(s, action, ref)) return notice('최신 상태를 확인하세요.')
  if (action === 'prepare' && index !== '') ref = r.candidates[index]
  if (action === 'decide') ref = index
  if (action === 'comment')
    ref = {
      role: r.roles[index],
      path: button.dataset.path,
      side: button.dataset.side,
      line: Number(button.dataset.line),
    }
  decision = { action, ref }
  modal.innerHTML = ui.sheet(action, r, ref)
  if (action === 'undo' || action === 'prepare')
    ui.refreshGroupSummary(modal.querySelector('#decision'), r, ref, action)
  modal.showModal()
  refreshDeadlines()
}

async function previewRetry(form,draft) {
  const current=decision,mine=epoch
  current.reading=true
  lockForm(form,true)
  form.querySelector('[data-nav="close"]').disabled=false
  form.querySelector('#error').textContent=locale()==='en'?'Preparing the plan…':'계획을 계산하고 있습니다…'
  try{
    const plan=await api('/runs/'+encodeURIComponent(s.runId)+'/retry/preview',draft,
      {'X-CSRF-Token':s.session.csrfToken})
    if(mine!==epoch||decision!==current||document.hidden)return
    if(!permitted(s,'retry',current.ref)||plan.expires<=Date.now()||!plan.ticket||
      plan.role!==draft.role||s.detail.cursor!==draft.cursor)throw Error('STALE_RUN')
    current.retry={plan,draft}
    modal.innerHTML=ui.sheet('retry',s.detail,current.ref,current.retry)
    modal.querySelector('#sheet-title').focus({preventScroll:true})
    modal.querySelector('.scroll').scrollTop=0
    refreshDeadlines()
  }catch(err){
    if(mine!==epoch||current!==decision)return
    if(err.status===401)return expired()
    if(err.status===409||err.status===403){
      closeSheet()
      notice('상태가 바뀌었습니다. 다시 확인하세요.')
      return connect()
    }
    lockForm(form,false)
    form.querySelector('#error').textContent=locale()==='en'?'Could not prepare the plan. Nothing was sent to the model.':'계획을 불러오지 못했습니다. 모델에 전송하지 않았습니다.'
  }finally{current.reading=false}
}
async function submit(form) {
  if (!decision || s.pending || decision.reading) return
  const { action, ref } = decision
  if (!navigator.onLine || Date.now() - heartbeat > 18000) return connectionLost()
  if (!permitted(s, action, ref)) {
    closeSheet()
    notice('상태가 바뀌었습니다. 다시 확인하세요.')
    return connect()
  }
  let body
  try {
    if(action==='retry'&&decision.retry){
      const {plan,draft}=decision.retry
      if(!form.elements.consent.checked||plan.expires<=Date.now()||draft.cursor!==s.detail.cursor||
        draft.stateVersion!==s.detail.stateVersion)throw Error('상태가 바뀌었습니다. 다시 확인하세요.')
      body={...draft,ticket:plan.ticket,allowSend:true}
    }else{
      body = payload(action, s.detail, new FormData(form), ref)
      if(action==='retry')return previewRetry(form,body)
    }
    if (action.startsWith('bot-') && s.bot?.publication) body.publication = s.bot.publication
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
  const mine = epoch
  const headers = { 'X-CSRF-Token': s.session.csrfToken, 'Idempotency-Key': key,
    ...(action === 'logout' ? {} : { 'X-DayDream-Receipt': '1' }) }
  s.pending = key
  closeSheet()
  render()
  notice('PC에서 요청을 처리하고 있습니다.')
  try {
    const result = await api(path, body, headers)
    if (s.pending !== key || deviceId !== device) return
    if (mine !== epoch || document.hidden) return
    if (action === 'logout') {
      void unsubscribeBrowser().catch(() => notice('브라우저 설정에서 알림 권한도 해제하세요.'))
      unpaired()
      notice('연결을 해제했습니다.')
      return
    }
    if (result.runId) {
      s.runId = result.runId
      s.page = 'detail'
    }
    void seen(key)
    notice(action === 'comment' ? '의견을 저장했습니다.' : 'PC에서 요청을 처리했습니다.')
  } catch (error) {
    if (s.pending !== key || deviceId !== device) return
    if (mine !== epoch || document.hidden) return
    if (error.status === 401) return expired()
    if (!error.status || error.status >= 500) {
      if (action !== 'logout') uncertain = key
      notice('요청 결과를 확인하고 있습니다. 자동으로 다시 보내지 않습니다.')
    } else if (
      ['LOCAL_INFERENCE_REQUIRED', 'LOCAL_ONLY_UNVERIFIED', 'RESEARCH_MODEL_RESTRICTED'].includes(error.code)
    ) {
      notice('모델 호출을 시작할 수 없습니다. PC에서 로컬 서버 상태와 모델 사용 조건을 확인하세요.')
    } else if (error.status === 409) {
      notice('요청 상태가 바뀌었습니다. 다른 기기의 결정과 최신 실행 상태를 확인하세요.')
    } else if (error.status === 403) {
      notice('현재 권한으로 요청할 수 없습니다. PC에서 확인하세요.')
    } else {
      notice('요청을 처리할 수 없습니다. 최신 상태와 입력을 확인하세요.')
    }
  } finally {
    if (s.pending === key) {
      s.pending = undefined
      // A reply from an earlier connection must not dismiss a newly opened
      // detail or decision. The current stream carries the receipt and state.
      if (mine !== epoch && action !== 'logout' && s.online) render()
      else if (!claim && !invitation && !document.querySelector('#pair')) connect()
    }
  }
}
document.addEventListener('submit', (event) => {
  event.preventDefault()
  if (event.target.id === 'pair') pair(event.target)
  if (event.target.id === 'decision') submit(event.target)
})
document.addEventListener('change', (event) => {
  if (decision && event.target.matches('#decision input[name="group"]')) {
    const form = event.target.form
    // Confirm again if the owner changed the restoration selection.
    if (form.elements.consent) form.elements.consent.checked = false
    ui.refreshGroupSummary(form, s.detail, decision.ref, decision.action)
  }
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
  if(button.hasAttribute('data-retry-edit')&&decision?.retry){
    const {draft}=decision.retry
    decision.retry=undefined
    modal.innerHTML=ui.sheet('retry',s.detail,decision.ref)
    const fields=modal.querySelector('form').elements
    fields.profile.value=draft.profile
    fields.memo.value=draft.memo||''
    fields.profile.focus()
    return refreshDeadlines()
  }
  if (nav === 'reload') return connect()
  if (!s.online || s.pending) return
  if (!navigator.onLine || Date.now() - heartbeat > 18000) return connectionLost()
  if (button.dataset.seen) {
    const key = button.dataset.seen
    if (!s.snapshot.unconfirmed?.some(row => row.key === key)) return
    button.disabled = true
    return void seen(key, true).finally(() => { button.disabled = false })
  }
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
function suspend() {
  if (!claim && !document.querySelector('#pair')) {
    reset()
    page.replaceChildren()
    status.textContent = ''
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return suspend()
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
window.addEventListener('pagehide', suspend)
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault()
  installer = event
  if (s.page === 'settings') render()
})

export function start(token) {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('/sw.js',{updateViaCache:'none'})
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
      if(event.data?.type==='shell-version'&&event.data.version!==mobileVersion)return updateScreen()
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

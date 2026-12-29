'use strict'
const el = id => document.getElementById(id)
const text = (id, value) => { el(id).textContent = value }
const show = (id, yes) => { el(id).hidden = !yes }
const version = document.querySelector('meta[name=daydream-version]').content
const labels = {
  pending: '대기 중', queued: '대기 중', ready: '준비', running: '진행 중', question: '질문 대기',
  done: '완료', completed: '완료', succeeded: '성공', failed: '실패', review: '승인 대기',
  approved: '승인됨', applied: '적용 완료', undone: '되돌림', cancelled: '취소됨', skipped: '건너뜀',
  view: '상태 조회', control: '로컬 실행 제어', answer: '질문 응답', approve: '적용 권한', undo: '되돌리기 권한', full: '전체 제어'
}
let selectedRun = '', selectedBot = ''
let state = null, change = null, timer = null, busy = false, expired = null
let pairing = new URLSearchParams(location.hash.slice(1)).get('pair')
history.replaceState(null, '', '/')
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {})

async function api(path, data) {
  const headers = { 'X-DayDream-Mobile':version }
  if (path === 'state' && selectedRun) headers['X-DayDream-Run'] = selectedRun
  const options = { headers, cache:'no-store', credentials:'same-origin', redirect:'error' }
  if (data) {
    headers['Content-Type'] = 'application/json'
    options.method = 'POST'
    options.body = JSON.stringify(data)
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 16000)
  try {
    const response = await fetch('/api/mobile/' + path, { ...options, signal:controller.signal })
    if (response.headers.get('X-DayDream-Mobile') !== version) throw new Error('MOBILE_UPDATE_REQUIRED')
    const value = await response.json()
    if (!response.ok) throw new Error(value.error)
    return value
  } finally { clearTimeout(timeout) }
}
function dismiss() {
  change = null
  clearTimeout(expired)
  show('changes', false)
  text('diff','')
  text('digest','')
}
function clear() {
  state = null
  dismiss()
  for (const id of ['progress','question','pairing','bot','push','selector']) show(id,false)
  for (const id of ['nodes','run','prompt','code','result','botName','botState','botSchedule','botScope','history','device','pickRun','pickBot']) text(id,'')
  el('answer').value = ''
}
function options(id, rows, current) {
  const select = el(id)
  // Replacing options on every poll can close an open native phone picker.
  if (rows.length !== select.length || rows.some(([id, label], i) =>
      id !== select.options[i].value || label !== select.options[i].textContent)) {
    select.replaceChildren(...rows.map(([key, label]) => new Option(label, key)))
  }
  select.value = current
}
function renderControls(next) {
  text('device',next.device ? '기기 ' + next.device + ' · 실행 ' + next.runs.length + ' · 봇 ' + next.bots.length : '')
  selectedRun = next.run || next.unavailable || ''
  const runs = next.runs || []
  show('selector',runs.length > 1 || next.unavailable)
  options('pickRun', runs.map(r => [r.run, r.run + ' · ' + (r.scope === 'review' ? '코드 검토' : labels[r.scope] || r.scope)]), selectedRun)
  const bots = next.bots || []
  const bot = bots.find(b => b.name === selectedBot) || bots[0]
  selectedBot = bot?.name || ''
  options('pickBot', bots.map(b => [b.name, b.name + (b.enabled ? ' · 예약 중' : ' · 예약 중지') +
    (b.state ? ' · ' + (labels[b.state] || b.state) : '')]), selectedBot)
  next.bot = bot
  show('bot',Boolean(bot))
  if (bot) {
    text('botName',bot.name)
    const last = bot.state && (labels[bot.state] || bot.state)
    text('botState', [bot.enabled ? '예약 중' : '예약 중지',last && '최근 실행 ' + last,
      bot.blocked && 'PC에서 오류 확인 필요'].filter(Boolean).join(' · '))
    const nextAt = bot.enabled && bot.interval && bot.next ? '다음 확인 ' + new Date(bot.next * 1000).toLocaleString() : ''
    text('botSchedule',[bot.schedule || '수동', nextAt, bot.changed && '파일 변경 시', bot.limit && '오늘 ' + bot.used + ' / ' + bot.limit + '건'].filter(Boolean).join(' · '))
    text('botScope','이 기기 권한 · ' + ({view:'보기',run:'실행 준비',manage:'실행 준비 및 예약 중지·재개'}[bot.scope] || '보기'))
    const rows = bot.history || []
    el('history').replaceChildren(...rows.map(r => {
      const li = document.createElement('li')
      const span = document.createElement('span')
      span.textContent = labels[r.state] || r.state
      li.append(new Date(r.at*1000).toLocaleString(),span)
      return li
    }))
    show('botLog', rows.length > 0)
    show('botRun',bot.scope !== 'view')
    show('botScheduleToggle',bot.scope === 'manage' && Boolean(bot.schedule))
    text('botScheduleToggle',bot.enabled ? '예약 중지' : '기존 예약 재개')
  } else {
    for (const id of ['botName','botState','botSchedule','botScope','history']) text(id,'')
  }
  const ready = Boolean(next.push && 'PushManager' in window && 'Notification' in window && 'serviceWorker' in navigator)
  show('push',ready)
  if (ready) {
    show('topics',!next.push.subscribed)
    text('notify',next.push.subscribed ? '알림 끄기' : '이 연결에서 알림 켜기')
  }
}
function render(next) {
  if (!next.run) {
    if (next.state === 'pending') {
      const own = Boolean(el('code').textContent)
      show('pairing', own)
      text('message', own ? 'PC에서 연결 확인이 필요합니다.' : '인증 번호를 잃어버렸다면 PC에서 새 QR을 발급하세요.')
    } else {
      if (state?.run || !state) clear()
      state = next
      renderControls(next)
      text('message', next.unavailable ? '이 실행은 PC에서 확인하세요.' : next.bot ? 'PC에 연결되었습니다.' : 'PC에서 실행 또는 봇을 공유하세요.')
    }
    return
  }
  if (next.epoch !== state?.epoch) clear()
  if (JSON.stringify(next.question) !== JSON.stringify(state?.question)) el('answer').value = ''
  if (next.state !== state?.state || !next.canReview) dismiss()
  state = next
  renderControls(next)
  show('progress',true)
  show('start',next.canStart)
  show('cancel',next.canCancel)
  show('restage',next.canRestage)
  const done = next.nodes.filter(n => ['done','completed','succeeded','applied','skipped'].includes(n.state)).length
  text('message', (labels[next.state] || next.state) + ' · ' + done + ' / ' + next.nodes.length)
  text('run',next.run)
  text('scope',next.scope === 'review' ? '코드 검토' : labels[next.scope])
  el('bar').max = Math.max(1,next.nodes.length)
  el('bar').value = done
  el('nodes').replaceChildren(...next.nodes.map(n => {
    const item = document.createElement('li'), name = document.createElement('span'), status = document.createElement('span')
    name.textContent = (n.label || n.id) + (n.provider && n.provider !== '-' ? ' · ' + n.provider : '')
    status.textContent = labels[n.state] || n.state
    if (n.state === 'failed') status.className = 'error'
    if (['running','question','review'].includes(n.state)) status.className = 'live'
    item.append(name,status)
    return item
  }))
  show('review',next.canReview)
  show('question',Boolean(next.question))
  text('prompt',next.question?.text || '')
  if (next.state === 'question' && !next.question) text('message','이 질문은 PC에서 확인하세요.')
  if (next.state === 'ready' && !next.canStart) text('message','다음 단계는 PC에서 진행하세요.')
}
const notices = {
  MOBILE_DENIED:'연결이 만료되었거나 권한이 없습니다. PC에서 새 QR을 발급하세요.',
  MOBILE_UPDATE_REQUIRED:'PC의 앱이 변경되었습니다. 이 페이지를 다시 여세요.',
  PC_REQUIRED:'민감한 내용이 포함될 수 있어 PC에서만 확인할 수 있습니다.',
  INVALID_REQUEST:'입력 내용과 길이를 확인하세요. 인증 정보는 보낼 수 없습니다.',
  REFRESH_REQUIRED:'실행 상태나 권한이 변경되었습니다. 현재 상태를 다시 확인하세요.'
}
async function refresh(action) {
  if (busy || document.hidden) return
  clearTimeout(timer)
  busy = true
  const buttons = document.querySelectorAll('button,select')
  for (const button of buttons) button.disabled = true
  try {
    if (pairing) {
      const token = pairing
      pairing = null
      text('code',(await api('claim',{token})).code)
    }
    if (action) { text('result',''); await action() }
    const next = await api('state')
    if (document.hidden) clear()
    else render(next)
  } catch (err) {
    clear()
    text('message',notices[err.message] || 'PC와의 연결을 확인하세요.')
    if (action) text('result','요청을 자동으로 반복하지 않습니다. 다음 작업 전에 실행 상태를 확인하세요.')
  } finally {
    busy = false
    for (const button of buttons) button.disabled = false
    if (!document.hidden) timer = setTimeout(() => refresh(), state ? 2300 : 3200)
  }
}
const grant = () => ({run:state.run,epoch:state.epoch})
for (const [op,verb] of Object.entries({
  start:'작업 사본에서 로컬 모델로 실행을 계속할까요? 원본 적용은 별도 승인이 필요합니다.',
  cancel:'진행 중인 실행을 취소할까요?',
  restage:'현재 PC 원본을 기준으로 새 작업 사본을 만들까요? 기존 승인 권한은 이월되지 않습니다.'
})) {
  el(op).onclick = () => {
    if (!state?.run || !confirm(state.run + '\n' + verb)) return
    const input = {...grant(),request:crypto.randomUUID()}
    refresh(() => api(op,input))
  }
}
function manage(op,verb) {
  const bot = state?.bot
  if (!bot || !confirm(bot.name + ' · ' + verb)) return
  refresh(async () => {
    await api('bot',{epoch:bot.epoch,op})
    text('result',op === 'run' ? '작업 사본을 준비했습니다. PC에서 확인하세요.' : '예약 상태를 변경했습니다.')
  })
}
el('botRun').onclick = () => manage('run','PC에 새 작업 사본을 준비할까요?')
el('botScheduleToggle').onclick = () => state?.bot?.enabled ?
  manage('pause','기존 예약을 중지할까요?') : manage('resume','PC에서 지정한 기존 예약을 재개할까요?')
el('notify').onclick = () => {
  const push = state?.push
  if (!push || !confirm(push.subscribed ? '알림을 끌까요?' : '이 연결이 유지되는 동안 실행 알림을 받을까요?')) return
  const topics = Array.from(el('topics').querySelectorAll('input:checked'), input => input.value)
  if (!push.subscribed && topics.length === 0) return text('result','알림 종류를 하나 이상 선택하세요.')
  refresh(async () => {
    if (!push.subscribed && await Notification.requestPermission() !== 'granted') {
      text('result','알림 권한을 확인하세요.')
      return
    }
    const sw = await navigator.serviceWorker.ready
    const manager = sw.pushManager
    const active = await manager.getSubscription()
    if (push.subscribed) {
      await api('push',{epoch:push.epoch,disable:true})
      if (active) await active.unsubscribe()
      return
    }
    // A fresh session owns a distinct public key and endpoint binding.
    if (active) await active.unsubscribe()
    const raw = atob(push.publicKey.replace(/-/g,'+').replace(/_/g,'/') + '=')
    const applicationServerKey = Uint8Array.from(raw,c => c.charCodeAt(0))
    const sub = await manager.subscribe({userVisibleOnly:true,applicationServerKey})
    try {
      await api('push',{epoch:push.epoch,publicKey:push.publicKey,topics,endpoint:sub.endpoint})
    } catch (err) {
      await sub.unsubscribe().catch(() => {})
      throw err
    }
  })
}
el('pickRun').onchange = () => {
  if (busy || !state) return
  const id = el('pickRun').value
  if (!state.runs.some(r => r.run === id)) return
  if (el('answer').value.trim() && !confirm('입력 중인 답변을 지우고 다른 실행을 열까요?')) {
    el('pickRun').value = selectedRun
    return
  }
  selectedRun = id
  clear()
  refresh()
}
el('pickBot').onchange = () => {
  if (busy || !state) return
  selectedBot = el('pickBot').value
  text('result','')
  renderControls(state)
}
el('refresh').onclick = () => refresh()
el('dismiss').onclick = dismiss
el('review').onclick = () => refresh(async () => {
  dismiss()
  change = await api('diff',grant())
  if (document.hidden || !state) return dismiss()
  text('digest','SHA-256 · ' + change.digest)
  if (change.pcApproval) text('result','적용 범위 또는 적용 후 검사 설정을 PC에서 확인하세요.')
  text('diff',change.diff)
  show('changes',true)
  show('apply',change.canApply)
  show('undo',change.canUndo)
  el('changes').scrollIntoView({block:'start'})
  expired = setTimeout(dismiss,118000)
})
el('send').onclick = () => {
  const value = el('answer').value.trim()
  if (!value || !state?.question || !confirm('선택한 실행의 로컬 에이전트에 이 응답을 보낼까요?')) return
  const { node, attempt } = state.question
  refresh(async () => {
    await api('answer',{ ...grant(), request:crypto.randomUUID(), node, attempt, text:value })
    el('answer').value = ''
    text('result','응답을 보냈습니다.')
  })
}
for (const op of ['apply','undo']) {
  el(op).onclick = () => {
    if (!state || !change) return
    const {ticket,digest} = change
    const verb = op === 'apply' ? 'PC 원본에 적용' : 'PC 원본 변경을 되돌리기'
    if (!confirm(state.run + ' · ' + digest.slice(0,12) + '\n검토한 내용을 기준으로 ' + verb + ' 작업을 진행할까요?')) return
    refresh(async () => {
      await api(op,{ ...grant(), request:crypto.randomUUID(), ticket, digest })
      dismiss()
      text('result','작업을 완료했습니다.')
    })
  }
}
document.addEventListener('visibilitychange',() => {
  if (document.hidden) {
    clearTimeout(timer)
    if (state) clear()
  } else refresh()
})
window.addEventListener('pagehide',clear)
refresh()

'use strict'
const el = id => document.getElementById(id)
const text = (id, value) => { el(id).textContent = value }
const show = (id, yes) => { el(id).hidden = !yes }
const version = document.querySelector('meta[name=daydream-version]').content
let english = false
try { english = localStorage.getItem('dd-language') === 'en' } catch {}
const tr = (ko,en) => english ? en : ko
const staticLabels = {
  "DayDream · 원격 제어": "DayDream · Remote control",
  "새로고침": "Refresh",
  "PC에 연결하는 중…": "Connecting to the PC…",
  "미확인 요청": "Unconfirmed requests",
  "결과 확인 후 닫기": "Dismiss after checking",
  "공유된 실행": "Shared runs",
  "기기 연결": "Pair a device",
  "5분 안에 PC에서 이 번호로 연결을 확인하세요. 기기 등록은 최대 30일이며 PC 서비스 종료 시 해제됩니다.": "Confirm the number on the PC within five minutes. Pairing lasts up to 30 days or until the PC service stops.",
  "완료 노드": "Completed nodes",
  "로컬 실행 계속": "Continue locally",
  "실행 취소": "Cancel run",
  "새 작업 사본 준비": "Stage a fresh copy",
  "코드 변경 검토": "Review changes",
  "반려 철회 · 10초 이내": "Withdraw rejection within 10s",
  "PC에서 허용한 워크플로우": "PC-approved workflow",
  "현재 원본에서 새 실행 준비": "Stage run from current original",
  "비교를 시작할 역할": "Role to compare",
  "재사용 · 재실행 계획 확인": "Preview reuse and replay",
  "에이전트 질문": "Agent question",
  "인증 정보나 비밀번호는 입력하지 마세요": "Never enter passwords or credentials",
  "응답 보내기": "Send reply",
  "변경 검토": "Review changes",
  "승인 및 원본 적용": "Approve and apply",
  "원본 변경 되돌리기": "Undo changes",
  "변경 파일의 상대 경로": "Relative file path",
  "비교할 버전": "Compare version",
  "수정 후": "After",
  "수정 전": "Before",
  "줄 번호": "Line number",
  "검토 의견": "Review comment",
  "의견 등록": "Add comment",
  "변경 반려": "Reject changes",
  "검토 닫기": "Close review",
  "공유된 개인 봇": "Shared bots",
  "실행 준비": "Stage run",
  "예약 중지": "Pause schedule",
  "최근 실행": "Recent runs",
  "실행 알림": "Run notifications",
  "공유한 실행에 확인할 사항이 생기면 알려드립니다. 푸시 서비스에 작업 내용은 보내지 않습니다.": "Receive alerts when a shared run needs attention. The push service receives no task content.",
  "승인 대기": "Approval",
  "질문": "Question",
  "실패": "Failure",
  "복구": "Recovery",
  "완료": "Completion",
  "이 연결에서 알림 켜기": "Enable notifications",
  "PC에서 이 기기에 공유한 실행과 봇만 표시합니다. PC에서 기기별 공유를 취소하거나 연결을 해제할 수 있습니다.": "Only runs and bots shared with this device appear here. Revoke sharing or disconnect this device on the PC."
}
// Only static labels may be translated. Prompts, reviews and user content
// are never interpreted as translation keys or markup.
if (english) {
  document.documentElement.lang = 'en'
  const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const s = n.nodeValue.trim()
    if (Object.hasOwn(staticLabels,s)) n.nodeValue = n.nodeValue.replace(s,staticLabels[s])
  }
  for (const item of document.querySelectorAll('[placeholder],[aria-label]')) {
    for (const attr of ['placeholder','aria-label']) {
      const value = item.getAttribute(attr)
      if (Object.hasOwn(staticLabels,value)) item.setAttribute(attr,staticLabels[value])
    }
  }
}
text('language',tr('EN','한국어'))
el('language').onclick = () => {
  if (busy || pairing || el('code').textContent) return
  if (Array.from(document.querySelectorAll('textarea')).some(t => t.value.trim()) &&
      !confirm(tr('내용을 지우고 언어를 바꿀까요?','Discard drafts and switch language?'))) return
  try { localStorage.setItem('dd-language', english ? 'ko' : 'en'); location.reload() } catch {}
}
const labels = {
  workflow:tr('고정 워크플로우 · 새 실행','Pinned workflow · new run'), decide:tr('검토 의견 · 반려','Comment · reject'), reject_pending:tr('반려 철회 가능','Rejection can be withdrawn'), rejected:tr('반려 확정','Rejected'), recovery_required:tr('PC에서 복구 필요','Recovery on PC required'),
  pending: tr('대기 중','Pending'), queued: tr('대기 중','Pending'), ready: tr('준비','Ready'), running: tr('진행 중','Running'), question: tr('질문 대기','Needs a reply'),
  done: tr('완료','Done'), completed: tr('완료','Done'), succeeded: tr('성공','Succeeded'), failed: tr('실패','Failed'), review: tr('승인 대기','Awaiting approval'),
  approved: tr('승인됨','Approved'), applied: tr('적용 완료','Applied'), undone: tr('되돌림','Undone'), cancelled: tr('취소됨','Cancelled'), skipped: tr('건너뜀','Skipped'),
  view: tr('상태 조회','View status'), control: tr('로컬 실행 제어','Local controls'), answer: tr('질문 응답','Reply'), approve: tr('적용 권한','Apply'), undo: tr('되돌리기 권한','Undo'), full: tr('전체 제어','Run, review and apply')
}
let selectedRun = '', selectedBot = ''
// No prompts, workflow contents, credentials or review tickets are cached.
let pending = []
try { pending = JSON.parse(sessionStorage.getItem('dd-requests') || '[]').filter(v => /^[a-f0-9-]{36}$/.test(v)).slice(-24) } catch { pending = [] }
function rememberRequest(id, add) {
  pending = pending.filter(k => k !== id)
  if (add) pending.push(id)
  pending = pending.slice(-24)
  try { sessionStorage.setItem('dd-requests', JSON.stringify(pending)) } catch {}
}
function connection(next) {
  text('connection', next?.device ? tr('PC에 연결됨 · ','Connected · expires within ') + Math.ceil(next.expiresIn/3600) + tr('시간 이내 등록 만료','h') : tr('PC 연결 확인 중','Checking PC connection'))
  const records = new Map(next?.receipts || [])
  text('receipt',pending.map(k => k.slice(0,8)+' · '+(records.has(k) ? (records.get(k) ? tr('PC에서 처리됨','Handled on PC') : tr('접수됨 · 실행 확인 필요','Received · check the result')) : tr('미확인 · 자동 재전송 안 함','Unknown · no automatic retry'))).join(' / '))
  show('unconfirmed',Boolean(pending.length))
}
el('ack').onclick = () => { if (confirm(tr('PC의 실행과 기록을 확인했나요? 요청을 재전송하지 않습니다.','Have you checked the run and PC history? Nothing will be resubmitted.'))) { for (const id of [...pending]) rememberRequest(id,false); connection(state) } }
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
  if (data?.request) rememberRequest(data.request,true)
  try {
    const response = await fetch('/api/mobile/' + path, { ...options, signal:controller.signal })
    if (response.headers.get('X-DayDream-Mobile') !== version) throw new Error('MOBILE_UPDATE_REQUIRED')
    const value = await response.json()
    if (!response.ok) {
      if (data?.request && [400,403,412,413].includes(response.status)) rememberRequest(data.request,false)
      throw new Error(value.error)
    }
    if (data?.request) rememberRequest(data.request,false)
    return value
  } finally { clearTimeout(timeout) }
}
function dismiss() {
  for (const id of ['lineFile','lineNo','lineText']) el(id).value=''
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
  el('botInbox').replaceChildren()
  delete el('botInbox').dataset.revision
  for (const id of ['usage','nodes','run','prompt','code','result','botName','botState','botSchedule','botScope','history','device','pickRun','pickBot']) text(id,'')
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
  show('language',true)
  text('device',next.device ? tr('기기 ','Device ') + next.device + tr(' · 실행 ',' · runs ') + next.runs.length + tr(' · 봇 ',' · bots ') + next.bots.length : '')
  selectedRun = next.run || next.unavailable || ''
  const runs = next.runs || []
  show('selector',runs.length > 1 || next.unavailable)
  options('pickRun', runs.map(r => [r.run, r.run + ' · ' + (r.scope === 'review' ? tr('코드 검토','Review changes') : labels[r.scope] || r.scope)]), selectedRun)
  const bots = next.bots || []
  const bot = bots.find(b => b.name === selectedBot) || bots[0]
  selectedBot = bot?.name || ''
  options('pickBot', bots.map(b => [b.name, b.name + (b.enabled ? tr(' · 예약 중',' · scheduled') : tr(' · 예약 중지',' · paused')) +
    (b.state ? ' · ' + (labels[b.state] || b.state) : '')]), selectedBot)
  next.bot = bot
  renderBotInbox(bot)
  show('bot',Boolean(bot))
  if (bot) {
    text('botName',bot.name)
    const last = bot.state && (labels[bot.state] || bot.state)
    text('botState', [bot.enabled ? tr('예약 중','Scheduled') : tr('예약 중지','Paused'),last && tr('최근 실행 ','Latest run ') + last,
      bot.blocked && tr('PC에서 오류 확인 필요','Check the error on the PC')].filter(Boolean).join(' · '))
    const nextAt = bot.enabled && bot.interval && bot.next ? tr('다음 확인 ','Next check ') + new Date(bot.next * 1000).toLocaleString() : ''
    text('botSchedule',[bot.schedule || tr('수동','Manual'), nextAt, bot.changed && tr('파일 변경 시','When files change'), bot.limit && tr('오늘 ','Today ') + bot.used + ' / ' + bot.limit + tr('건',' runs')].filter(Boolean).join(' · '))
    text('botScope',tr('이 기기 권한 · ','This device · ') + ({view:tr('보기','View'),run:tr('실행 준비','Stage a run'),manage:tr('실행 준비 및 예약 중지·재개','Stage runs, manage shared rules and reply')}[bot.scope] || tr('보기','View')))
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
    text('botScheduleToggle',bot.enabled ? tr('예약 중지','Paused') : tr('기존 예약 재개','Resume schedule'))
  } else {
    for (const id of ['botName','botState','botSchedule','botScope','history']) text(id,'')
  }
  const ready = Boolean(next.push && 'PushManager' in window && 'Notification' in window && 'serviceWorker' in navigator)
  show('push',ready)
  if (ready) {
    configurePeriodic().catch(()=>show('periodic',false))
    show('topics',!next.push.subscribed)
    text('notify',next.push.subscribed ? tr('알림 끄기','Turn off notifications') : tr('이 연결에서 알림 켜기','Enable notifications'))
  }
}
function render(next) {
  connection(next)
  if (!next.run) {
    if (next.state === 'pending') {
      const own = Boolean(el('code').textContent)
      show('pairing', own)
      show('language',false)
      text('message', own ? tr('PC에서 연결 확인이 필요합니다.','Confirm this code on the PC.') : tr('인증 번호를 잃어버렸다면 PC에서 새 QR을 발급하세요.','If you lost the code, create another QR on the PC.'))
    } else {
      if (state?.run || !state || el('code').textContent) clear()
      state = next
      renderControls(next)
      text('message', next.unavailable ? tr('이 실행은 PC에서 확인하세요.','Check this run on the PC.') : next.bot ? tr('PC에 연결되었습니다.','Connected to the PC.') : tr('PC에서 실행 또는 봇을 공유하세요.','Share a run or bot from the PC.'))
    }
    return
  }
  if (next.epoch !== state?.epoch || next.run !== state?.run) clear()
  if (JSON.stringify(next.question) !== JSON.stringify(state?.question)) el('answer').value = ''
  if (next.state !== state?.state || !next.canReview) dismiss()
  state = next
  renderControls(next)
  show('progress',true)
  show('start',next.canStart)
  show('cancel',next.canCancel)
  show('restage',next.canRestage)
  show('withdraw',next.canWithdraw)
  show('versioned',next.canCreate)
  if (next.canCreate) {
    text('versionedId',tr('버전 ','Version ') + next.version.slice(0,12) + tr(' · PC에서 원본 적용 별도 승인',' · original changes require separate approval'))
    const branches=next.nodes.filter(n => n.branch).map(n => [n.id,n.label || n.id])
    options('branchNode',branches,branches.some(([id]) => id === el('branchNode').value) ? el('branchNode').value : branches[0]?.[0] || '')
    show('branch',Boolean(branches.length))
  }
  const done = next.nodes.filter(n => ['done','completed','succeeded','applied','skipped'].includes(n.state)).length
  text('message', (labels[next.state] || next.state) + ' · ' + done + ' / ' + next.nodes.length)
  text('run',next.run)
  text('scope',next.scope === 'review' ? tr('코드 검토','Review changes') : labels[next.scope])
  el('bar').max = Math.max(1,next.nodes.length)
  el('bar').value = done
  const [input,output] = next.tokens || []
  text('usage',input || output ? tr('입력 ','Input ') + input.toLocaleString() + tr(' · 출력 ',' · output ') + output.toLocaleString() + tr(' 토큰',' tokens') : tr('토큰 집계 대기','No reported tokens yet'))
  const title = new Map(next.nodes.map(n => [n.id,n.label || n.id]))
  el('nodes').replaceChildren(...next.nodes.map(n => {
    const item = document.createElement('li'), name = document.createElement('span'), status = document.createElement('span')
    name.textContent = (n.label || n.id) + (n.provider && n.provider !== '-' ? ' · ' + n.provider : '')
    const detail = document.createElement('small')
    detail.textContent = [n.role,n.model,(n.parents || []).map(p => title.get(p) || p).join(' + ')].filter(Boolean).join(' · ')
    if (n.parents?.length) detail.textContent = '↳ ' + detail.textContent
    name.append(detail)
    status.textContent = labels[n.state] || n.state
    if (n.state === 'failed') status.className = 'error'
    if (['running','question','review'].includes(n.state)) status.className = 'live'
    item.append(name,status)
    return item
  }))
  show('review',next.canReview)
  show('question',Boolean(next.question))
  text('prompt',next.question?.text || '')
  if (next.state === 'question' && !next.question) text('message',tr('이 질문은 PC에서 확인하세요.','Answer this question on the PC.'))
  if (next.state === 'ready' && !next.canStart) text('message',tr('다음 단계는 PC에서 진행하세요.','Continue on the PC.'))
}
const notices = {
  MOBILE_DENIED:tr('연결이 만료되었거나 권한이 없습니다. PC에서 새 QR을 발급하세요.','Pairing expired or permission denied. Create a new QR on the PC.'),
  MOBILE_UPDATE_REQUIRED:tr('PC의 앱이 변경되었습니다. 이 페이지를 다시 여세요.','The PC app changed. Reload this page.'),
  PC_REQUIRED:tr('민감한 내용이 포함될 수 있어 PC에서만 확인할 수 있습니다.','Check potentially sensitive content on the PC.'),
  INVALID_REQUEST:tr('입력 내용과 길이를 확인하세요. 인증 정보는 보낼 수 없습니다.','Check input and length. Never submit credentials.'),
  REFRESH_REQUIRED:tr('실행 상태나 권한이 변경되었습니다. 현재 상태를 다시 확인하세요.','State or permissions changed. Check the latest status.')
}
async function refresh(action) {
  if (busy || document.hidden) return
  clearTimeout(timer)
  busy = true
  const buttons = document.querySelectorAll(action || pairing ? 'button,select' : 'button')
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
    connection(null)
    text('connection',navigator.onLine ? tr('PC 연결 또는 권한 확인 필요 · 재연결 시도 중','Checking PC connection or permissions · reconnecting') : tr('오프라인 · 네트워크 연결 대기','Offline · waiting for network'))
    text('message',notices[err.message] || tr('PC와의 연결을 확인하세요.','Check your PC connection.'))
    if (action) text('result',tr('요청을 자동으로 반복하지 않습니다. 다음 작업 전에 실행 상태를 확인하세요.','No automatic retry. Check the current run before proceeding.'))
  } finally {
    busy = false
    for (const button of buttons) button.disabled = false
    if (!document.hidden) timer = setTimeout(() => refresh(), state ? 2300 : 3200)
  }
}
const grant = () => ({run:state.run,epoch:state.epoch})
el('newRun').onclick = () => {
  if (!state?.canCreate || !confirm(tr('버전 ','Version ')+state.version.slice(0,12)+tr('으로 새 실행을 준비할까요? 로컬 모델 시작은 별도로 선택합니다.',' · stage this version? Start the local model separately.'))) return
  refresh(async () => { selectedRun=(await api('new',{...grant(),digest:state.version,request:crypto.randomUUID()})).child })
}
el('branch').onclick = () => {
  const node=el('branchNode').value
  if (!state?.canCreate || !node) return
  refresh(async () => {
    const data={...grant(),node,digest:state.version}
    const plan=await api('branch-plan',data)
    if (!state || document.hidden || !confirm(tr('재사용  ','Reuse  ')+plan.reuse.join(', ')+tr('\n다시 실행  ','\nRerun  ')+plan.rerun.join(', ')+tr('\n기존 승인과 실행은 유지됩니다. 비교용 사본을 만들까요?','\nKeep the existing run and approval and create a comparison copy?'))) return
    selectedRun=(await api('branch',{...data,ticket:plan.seal,request:crypto.randomUUID()})).child
  })
}
el('withdraw').onclick=()=>{if(state?.canWithdraw) refresh(()=>api('withdraw',{...grant(),request:crypto.randomUUID()}))}
for (const op of ['reject','annotate']) el(op).onclick=()=>{
  if(!state || !change?.canDecide) return
  const payload={...grant(),ticket:change.ticket,digest:change.digest,request:crypto.randomUUID()}
  if(op==='annotate')Object.assign(payload,{node:el('lineFile').value.trim(),attempt:el('lineSide').value+':'+el('lineNo').value,text:el('lineText').value.trim()})
  if(!confirm(op==='reject'?tr('변경을 반려할까요? 10초 안에 이 기기에서 철회할 수 있습니다.','Reject this change? Withdraw on this phone within ten seconds.'):tr('이 파일과 줄에 결과를 기록할까요?','Comment on this line and file?')))return
  refresh(async()=>{await api(op,payload);dismiss()})
}
for (const [op,verb] of Object.entries({
  start:tr('작업 사본에서 로컬 모델로 실행을 계속할까요? 원본 적용은 별도 승인이 필요합니다.','Continue using local models in the work copy? Applying changes requires approval.'),
  cancel:tr('진행 중인 실행을 취소할까요?','Cancel the current run?'),
  restage:tr('현재 PC 원본을 기준으로 새 작업 사본을 만들까요? 기존 승인 권한은 이월되지 않습니다.','Prepare a new work copy from the current original? Prior approval rights do not carry over.')
})) {
  el(op).onclick = () => {
    if (!state?.run || !confirm(state.run + '\n' + verb)) return
    const input = {...grant(),request:crypto.randomUUID()}
    refresh(() => api(op,input))
  }
}
function renderBotInbox(bot) {
  const pane = el('botInbox')
  const revision = JSON.stringify([bot?.name,bot?.scope,bot?.inbox])
  if (pane.dataset.revision === revision) return
  const drafts = new Map(Array.from(pane.querySelectorAll('textarea'), t => [t.dataset.key,t.value]))
  pane.dataset.revision = revision
  pane.replaceChildren()
  const inbox = bot?.scope === 'manage' && bot.inbox
  show('botInbox',Boolean(inbox && (inbox.rules.length || inbox.questions.length || inbox.retractable?.length)))
  if (!inbox) return
  for (const item of inbox.retractable || []) {
    const button=document.createElement('button')
    button.type='button'
    button.textContent=item.slice(0,8)+tr(' · 답변 철회 · 10초 이내',' · withdraw reply within 10s')
    button.onclick=()=>manage('inbox-retract',tr('답변을 철회할까요?','Withdraw this reply?'),{item})
    pane.append(button)
  }
  for (const rule of inbox.rules) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = rule.trigger + ' · ' + rule.id.slice(0,8) + (rule.enabled ? tr(' · 규칙 중지',' · pause rule') : tr(' · 규칙 재개',' · resume rule'))
    b.onclick = () => manage(rule.enabled ? 'rule-pause' : 'rule-resume', b.textContent + tr('할까요?','?'),{item:rule.id})
    pane.append(b)
  }
  for (const question of inbox.questions) {
    const field = document.createElement('label')
    const input = document.createElement('textarea')
    const button = document.createElement('button')
    field.textContent = question.question
    input.dataset.key=bot.name + '/' + question.id
    input.value=drafts.get(input.dataset.key) || ''
    input.autocomplete='off'
    input.spellcheck=false
    input.maxLength = 300
    field.append(input)
    button.type = 'button'
    button.textContent = tr('답변 저장','Save reply')
    button.onclick = () => {
      const answer = input.value.trim()
      if (answer) manage('inbox-answer',tr('봇 업무함에 답변을 남길까요? 실행 전 PC 검토가 필요합니다.','Save this reply in the bot inbox? Review it on the PC before starting.'),{item:question.id,answer})
    }
    pane.append(field,button)
  }
}
function manage(op,verb,extra={}) {
  const bot = state?.bot
  if (!bot || !confirm(bot.name + ' · ' + verb)) return
  refresh(async () => {
    await api('bot',{epoch:bot.epoch,op,request:crypto.randomUUID(),...extra})
    text('result',op === 'inbox-retract' ? tr('답변을 철회했습니다.','Reply withdrawn.') : op === 'run' ? tr('작업 사본을 준비했습니다. PC에서 확인하세요.','Work copy ready. Check it on the PC.') : op === 'inbox-answer' ? tr('업무함에 답변을 남겼습니다.','Reply saved to the inbox.') : tr('예약 상태를 변경했습니다.','Schedule updated.'))
  })
}
el('botRun').onclick = () => manage('run',tr('PC에 새 작업 사본을 준비할까요?','Prepare a new work copy on the PC?'))
el('botScheduleToggle').onclick = () => state?.bot?.enabled ?
  manage('pause',tr('기존 예약을 중지할까요?','Pause the existing schedule?')) : manage('resume',tr('PC에서 지정한 기존 예약을 재개할까요?','Resume the schedule configured on the PC?'))
const checkTag='daydream-attention'
async function configurePeriodic() {
  const sw=await navigator.serviceWorker.ready
  if (!sw.periodicSync || Notification.permission!=='granted') return show('periodic',false)
  const on=(await sw.periodicSync.getTags()).includes(checkTag)
  text('periodic',on ? tr('주기 알림 끄기','Disable periodic checks') : tr('주기 알림 켜기','Enable periodic checks'))
  show('periodic',true)
  el('periodic').onclick=async()=>{
    try {
      if (on) await sw.periodicSync.unregister(checkTag)
      else if (confirm(tr('브라우저가 허용할 때 PC의 질문·검토 대기를 확인할까요?','Check for questions or reviews when background sync is available?'))) {
        await sw.periodicSync.register(checkTag,{minInterval:86400000})
      }
      await configurePeriodic()
    } catch {text('result',tr('이 기기에서 주기 알림을 사용할 수 없습니다.','Periodic sync unavailable on this device.'))}
  }
}
el('notify').onclick = () => {
  const push = state?.push
  if (!push || !confirm(push.subscribed ? tr('알림을 끌까요?','Disable notifications?') : tr('이 연결이 유지되는 동안 실행 알림을 받을까요?','Receive run notifications while connected?'))) return
  const topics = Array.from(el('topics').querySelectorAll('input:checked'), input => input.value)
  if (!push.subscribed && topics.length === 0) return text('result',tr('알림 종류를 하나 이상 선택하세요.','Select at least one topic.'))
  refresh(async () => {
    if (!push.subscribed && await Notification.requestPermission() !== 'granted') {
      text('result',tr('알림 권한을 확인하세요.','Check notification permissions.'))
      return
    }
    const sw = await navigator.serviceWorker.ready
    const manager = sw.pushManager
    const active = await manager.getSubscription()
    if (push.subscribed) {
      await api('push',{epoch:push.epoch,disable:true})
      if (active) await active.unsubscribe()
      await sw.periodicSync?.unregister(checkTag).catch(()=>{})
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
  if (busy || !state) { el('pickRun').value=selectedRun;return }
  const id = el('pickRun').value
  if (!state.runs.some(r => r.run === id)) return
  if (el('answer').value.trim() && !confirm(tr('입력 중인 답변을 지우고 다른 실행을 열까요?','Discard your draft reply and open the selected run?'))) {
    el('pickRun').value = selectedRun
    return
  }
  selectedRun = id
  clear()
  refresh()
}
el('pickBot').onchange = () => {
  if (busy || !state) { el('pickBot').value=selectedBot;return }
  if (Array.from(el('botInbox').querySelectorAll('textarea')).some(t => t.value.trim()) &&
      !confirm(tr('답변을 지우고 다른 봇을 열까요?','Discard replies and open another bot?'))) {
    el('pickBot').value=selectedBot
    return
  }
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
  if (change.pcApproval) text('result',tr('적용 범위 또는 적용 후 검사 설정을 PC에서 확인하세요.','Check the scope or post-apply checks on the PC.'))
  text('diff',change.diff)
  show('changes',true)
  show('apply',change.canApply)
  show('undo',change.canUndo)
  show('decision',change.canDecide)
  el('changes').scrollIntoView({block:'start'})
  expired = setTimeout(dismiss,118000)
})
el('send').onclick = () => {
  const value = el('answer').value.trim()
  if (!value || !state?.question || !confirm(tr('선택한 실행의 로컬 에이전트에 이 응답을 보낼까요?','Send this response to the selected local workflow?'))) return
  const { node, attempt } = state.question
  refresh(async () => {
    await api('answer',{ ...grant(), request:crypto.randomUUID(), node, attempt, text:value })
    el('answer').value = ''
    text('result',tr('응답을 보냈습니다.','Reply sent.'))
  })
}
for (const op of ['apply','undo']) {
  el(op).onclick = () => {
    if (!state || !change) return
    const {ticket,digest} = change
    const verb = op === 'apply' ? tr('PC 원본에 적용','apply to original files') : tr('PC 원본 변경을 되돌리기','undo original changes')
    if (!confirm(state.run + ' · ' + digest.slice(0,12) + tr('\n검토한 내용을 기준으로 ','\nBased on this review, ') + verb + tr(' 작업을 진행할까요?','?'))) return
    refresh(async () => {
      await api(op,{ ...grant(), request:crypto.randomUUID(), ticket, digest })
      dismiss()
      text('result',tr('작업을 완료했습니다.','Done.'))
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
window.addEventListener('online',()=>refresh())
refresh()

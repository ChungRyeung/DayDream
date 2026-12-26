import { label as originalLabel, name as originalName, model, tone, undoGroups, groupSelection } from './state.js'
import { locale, t } from './language.js'

const label = id => originalLabel(id) === id ? id : t(originalLabel(id))
const name = id => originalName(id) === id ? id : t(originalName(id))
const language = () => `<button type="button" class="language" data-language lang="${locale() === 'ko' ? 'en' : 'ko'}">${locale() === 'ko' ? 'EN' : '한국어'}</button>`

const e = (value) =>
  String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const short = (hash) => e(hash?.slice(0, 12) || t('없음'))
const clock = (value) =>
  value
    ? new Date(value).toLocaleString(locale(), {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : '—'
const stamp = (value) => new Date(value).toLocaleTimeString(locale(), { hour12: false })
const paths = {
  back: 'M14 5l-7 7 7 7',
  next: 'M10 5l7 7-7 7',
  home: 'M3 10l9-7 9 7v10H3zM10 20v-6h4v6',
  bots: 'M5 7h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2V9q0-2 2-2zM12 7V3H9M8 12v2m8-2v2M1 12v3m22-3v3',
  flows: 'M3 4h6v6H3zM15 14h6v6h-6zM6 10v4q0 3 3 3h6M17 4v6m-3-3h6',
  phone: 'M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2zM11 18h2',
  bell: 'M4 17h16l-2-4V9a6 6 0 0 0-12 0v4zM10 20a2.5 2.5 0 0 0 4 0M12 3V2',
  run: 'M7 4l13 8-13 8z',
  close: 'M6 6l12 12M6 18L18 6',
  reload: 'M19 6a9 9 0 1 0 1 9M20 2v6h-6',
  good: 'M5 12l5 5 9-10',
  files: 'M5 3h9l5 5v13H5zM14 3v5h5M9 12h6m-6 4h5',
  ask: 'M3 4h18v13H9l-6 4zM8 9h8m-8 4h4',
}
const icon = (id) =>
  `<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[id]}"/></svg>`
const mark = `<img class="mark" src="/icon-192.png" alt="" width="34" height="34" />`
const pill = (state) => `<span class="pill ${tone(state)}">${e(label(state))}</span>`
const empty = (text) => `<p class="empty">${text}</p>`
const row = (k, v) => `<div class="kv"><span>${k}</span><b>${v}</b></div>`
const list = (values) => values.map((v) => `<li>${e(v)}</li>`).join('')
const callout = (content) => `<div class="callout">${content}</div>`
const goto = (route, title) =>
  `<button class="icon" data-nav="${route}" aria-label="${title}">${icon(route === 'settings' ? 'bell' : route)}</button>`
const btn = (action, title, style = '', index = '') =>
  `<button class="${style}" data-act="${action}" data-index="${index}">${title}</button>`
const textEntry = (key, max, required) =>
  `<textarea name="${key}" maxlength="${max}" rows="3" ${required ? 'required' : ''} autocomplete="off" spellcheck="false"></textarea>`
const check = (key, text, opts = 'required') =>
  `<label class="consent"><input type="checkbox" name="${key}" ${opts}/><span>${text}</span></label>`
const confirm = (text) => check('consent', text)
const caption = (title, count) =>
  `<h2>${title} ${count == null ? '' : `<span class="count">${count}</span>`}</h2>`

export function welcome(message = '', invite = false, claim = null) {
  return `<section class="intro">
    ${language()}${mark}<p class="eyebrow">DayDream</p>
    <h1>${claim ? t('두 화면의 숫자를 확인하세요') : invite ? t('이 휴대폰을 연결할까요?') : t('내 PC와 연결하기')}</h1>
    ${message ? `<p class="ask" role="alert">${e(t(message))}</p>` : ''}
    ${
      claim
        ? `<div class="code">${e(claim.code)}</div>
        <p>${locale()==='en' ? 'Allow pairing on the PC only if the code matches and the name is ' + e(claim.name) : 'PC에 같은 숫자와 ‘' + e(claim.name) + '’이 표시되면 PC에서 연결을 허용하세요.'}</p>
        <p class="meta">${locale()==='en' ? 'Expires ' + clock(claim.expiresAt) : clock(claim.expiresAt)+'까지 기다립니다.'}</p>`
        : `<p>${invite ? t('PC에서 확인할 기기 이름을 입력하세요.') : t('PC의 원격 제어 화면이나 daydream.cmd pair에서 연결용 QR을 만든 뒤 휴대폰 카메라로 스캔하세요.')}</p>
      <form id="pair" method="post" autocomplete="off">
        ${invite ? '' : `<label>${t('QR 주소를 복사한 경우')}<input type="password" name="link" placeholder="${t('연결용 주소 붙여넣기')}" required autocomplete="off" /></label>`}
        <label>${t('기기 이름')}<input name="name" maxlength="60" required value="${t('내 휴대폰')}" /></label>
        <button class="primary" type="submit">${t('PC에 연결 요청')}</button>
      </form>
      <p class="meta">${t('연결 주소는 5분 동안 한 번만 사용할 수 있습니다. 주소나 대조 코드를 공유하지 마세요.')}</p>`
    }
  </section>`
}

export function offline(last) {
  return `<div class="intro">${language()}${mark}<h1>${t('연결 확인 중')}</h1>
    <p>${last ? t('마지막 동기화 ') + stamp(last) + t(' · 읽기 전용') : t('PC와 연결할 수 없습니다.')}</p>
    <p class="meta">${t('다시 연결되면 실행 상태와 권한을 확인합니다. 요청은 자동으로 재전송하지 않습니다.')}</p>
    <button data-nav="reload">${icon('reload')} ${t('연결 다시 확인')}</button>
  </div>`
}
export function header(detail, pending = 0) {
  return `<div class="bar">${detail ? goto('back', t('뒤로')) + '<b>'+t('실행 상세')+'</b>' : mark + '<b>DayDream</b>'}
   ${pending ? `<button class="status" data-nav="home">${t('접수')} ${e(pending)}</button>`
     : `<span class="status"><i></i> ${t('PC 연결됨')}</span>`}${language()}${detail ? goto('reload', t('다시 확인')) : goto('settings', t('알림 설정'))}</div>`
}
export function nav(page) {
  return `<div class="nav">${[
    ['home', t('홈')],
    ['flows', t('워크플로우')],
    ['bots', t('개인 봇')],
    ['settings', t('내 기기')],
  ]
    .map(
      ([id, title]) =>
        `<button data-nav="${id}" ${page === id ? 'aria-current="page"' : ''}>${icon(id === 'settings' ? 'phone' : id)}${title}</button>`,
    )
    .join('')}</div>`
}

function countTokens(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString(locale()) : '—'
}
function usagePanel(runs) {
  const visible = runs.filter(r => Number.isSafeInteger(r.usage?.tokens) && r.usage.tokens >= 0)
  const total = visible.reduce((sum, r) => sum + r.usage.tokens, 0)
  const partial = visible.length !== runs.length || visible.some(r => r.usage.known < r.usage.count)
  const peak = Math.max(1, ...visible.map(r => r.usage.tokens))
  if (!runs.length) return ''
  return `<details class="meter">
    <summary>${t('공유 실행 토큰')} · ${countTokens(visible.length ? total : undefined)}
      <small>${visible.length}/${runs.length} ${partial ? t('일부 보고') : t('보고됨')}</small>
    </summary>
    <p class="meta">${t('공유된 실행의 현재 시도만 집계합니다. 재사용과 미보고는 제외합니다. 계정 한도와 다를 수 있습니다.')}</p>
    ${visible.sort((a,b) => b.usage.tokens-a.usage.tokens).slice(0,5).map(r =>
      `<button data-run="${e(r.id)}" class="meter-run"><span>${e(r.title)}</span>
        <strong>${countTokens(r.usage.tokens)}</strong>
        <progress max="${peak}" value="${r.usage.tokens}"></progress></button>`).join('')}
    </details>`
}
function teamMap(r) {
  const roles = r.roles ?? []
  if (!roles.length) return r.usage?.tokens != null ? row(t('보고된 토큰'),countTokens(r.usage.tokens)) : ''
  const done = roles.filter(role => role.reused || ['completed','succeeded','reused','skipped','done'].includes(role.state)).length
  const visible = new Set(roles.map(role => role.id))
  const peak = Math.max(1,...roles.map(role => Number.isSafeInteger(role.tokens) ? role.tokens : 0))
  return `<article class="team-map">
    <div class="row"><h2>${t('스웜')} · ${done}/${roles.length} ${t('처리됨')}</h2>
      <small>${countTokens(r.usage?.tokens)} ${t('보고된 토큰')}</small></div>
    <progress max="${roles.length}" value="${done}"></progress>
    ${roles.map((role,i) => {
      const parents = (role.parents ?? []).filter(p => visible.has(p))
      const key = name(role.id)
      const tokens = role.reused ? t('재사용') : countTokens(role.tokens)
      return `<button class="meter-run" data-jump="member-${i}">
        <span>${parents.map(p=>e(name(p))).join(' + ')}${parents.length?' → ':''}<b>${e(key)}</b></span>
        ${pill(role.state)}
        <small>${e(model(role))}</small><small>${tokens}</small>
        ${!role.reused && Number.isSafeInteger(role.tokens) && role.tokens >= 0 ? `<progress max="${peak}" value="${role.tokens}"></progress>` : ''}
        </button>`
    }).join('')}
  </article>`
}
export function diffStats(patch) {
  let added = 0, removed = 0, hunk = false
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@ ')) hunk = true
    else if (line.startsWith('diff --git ')) hunk = false
    else if (hunk && line.startsWith('+')) added++
    else if (hunk && line.startsWith('-')) removed++
  }
  return { added, removed }
}
function reviewSummary(r) {
  const {added, removed} = diffStats(r.patch ?? '')
  return `<div class="review-summary">
    <strong>${(r.review?.changed ?? r.changed ?? []).length} ${t('파일')}</strong>
    ${r.patch ? `<b>+${added}</b><b>−${removed}</b>` : ''}
    ${pill((r.review?.check ?? r.check)?.status ?? 'unverified')}
  </div>`
}

function tile(r) {
  return `<button class="tile" data-run="${e(r.id)}">
    <span class="stack">
      <span class="line">${pill(r.state)}<small>${clock(r.createdAt)}</small></span>
      <strong>${e(r.title)}</strong>
      ${r.reviewDeadline?'<small>'+(locale()==='en'?'Approval due ':'승인 기한 ')+clock(r.reviewDeadline)+'</small>':''}
      ${(r.deadlines??[]).map((t,i)=>'<small>질문 '+(i+1)+' · '+clock(t)+'까지</small>').join('')}
      ${r.pcQuestions?.length ? `<small class="ask">에이전트 질문 ${e(r.pcQuestions.length)}건 · PC에서 답변 · ${clock(r.pcDeadline)}까지</small>` : ''}
      <span class="meta">${e(r.project)} · ${e(model(r) || name(r.recipe))}</span>
      ${r.phase && label(r.phase) !== label(r.state) ? `<small class="phase">${e(label(r.phase))}</small>` : ''}
    </span>${icon('next')}</button>`
}
function receipts(s) {
  const names = {
    launch:['실행','Start'], approve:['적용 승인','Apply approval'], decide:['도구 결정','Tool decision'],
    reject:['반려','Reject'], withdraw:['철회','Withdraw'], cancel:['중지','Cancel'], retry:['재시도','Retry'],
    prepare:['검토 준비','Prepare'], answer:['답변','Answer'], human:['질문 응답','Answer'],
    comment:['의견','Comment'], proceed:['계속','Continue'], undo:['되돌리기','Undo'], recover:['복구','Recover'],
    'bot-toggle':['자동화 변경','Automation'], 'bot-reply':['봇 답변','Bot reply'], 'bot-retract':['답변 철회','Retract reply'],
  }
  const cards = (s.unconfirmed ?? []).map(item => {
    const run = item.runId && s.runs.find(r => r.id === item.runId)
    const bot = item.botId && s.bots?.find(b => b.id === item.botId)
    if (!run && !bot) return ''
    const action = names[item.action]?.[locale() === 'en' ? 1 : 0] ?? t('접수')
    return `<article>
      <div class="row"><strong>${e(action)}</strong><small>${e(clock(item.at))}</small></div>
      <p>${e(run ? run.title : bot.name)}</p>
      <div class="row">
        <button data-${run ? 'run' : 'bot'}="${e(run ? run.id : bot.id)}">${t('상태 보기')}</button>
        <button data-seen="${e(item.key)}">${t('확인했어요')}</button>
      </div></article>`
  }).filter(Boolean)
  if (!cards.length) return ''
  return `<section>${caption(t('이 기기의 미확인 요청'),cards.length)}
    <p class="meta">${t('PC에 접수된 기록입니다. 실제 결과는 상태 보기에서 확인하세요. 확인 처리는 이 목록에만 반영됩니다.')}</p>
    ${cards.join('')}</section>`
}
export function home(s) {
  const waiting = s.bots?.map(b=>({...b,pending:b.inboxPending??b.pending})).filter(b=>b.pending) ?? []
  const needs = s.runs.filter((r) => r.needsResponse)
  const other = s.runs.filter((r) => !r.needsResponse)
  return `<div class="row"><h1>${t('실행 현황')}</h1>
   <button class="primary" data-nav="flows">${icon('run')}${t('새 실행')}</button></div>
   ${receipts(s)}
   ${usagePanel(s.runs)}
   ${s.replay?.length ? section(t('동기화한 실행 기록 · ') + s.replay.length + t('건'), s.replay.map((t) =>
     row(stamp(t.at), e(short(t.runId)) + ' ' + pill(t.state))).join('')) : ''}
    <section class="inbox">${caption(t('내 응답 필요'), needs.length+waiting.reduce((n,b)=>n+b.pending,0))}
   ${needs.map(tile).join('')+waiting.map(botTile).join('') || empty(t('지금은 응답할 요청이 없습니다.'))}</section>
   <section>${caption(t('다른 실행'), other.length)}
   ${other.map(tile).join('') || empty(t('PC에서 공개한 실행이 여기에 표시됩니다.'))}</section>`
}
function botTile(b) {
  return `<button class="tile" data-bot="${e(b.id)}">
  ${icon('bots')}<span class="stack">
    <span class="line"><strong>${e(b.name)}</strong>${b.paused ? pill('paused') : ''}</span>
    <span class="meta">${e(b.pending)}${locale()==='en'?' awaiting reply':'건 응답 필요'} · ${e(b.active)}${locale()==='en'?' active':'건 진행 중'}</span>
  </span>${icon('next')}</button>`
}
export function bots(s) {
  return `<h1>${t('개인 봇')}</h1>
 <p class="hint">${t('PC에서 공유한 봇의 질문에 답하고 자동화를 켜거나 끌 수 있습니다. 모델 호출에는 PC에서 검증한 로컬 모델만 사용합니다.')}</p>
 <section>${s.bots?.map(botTile).join('') || empty(t('PC에서 개인 봇의 휴대폰 공유를 켜세요.'))}</section>`
}
function guidedQuestion(q, editable=false){
  if(!q?.guidance)return ''
  return '<p>'+(locale()==='en'?'Reason · ':'확인이 필요한 이유 · ')+e(q.guidance.blocked)+'</p>'+
    q.choices.map((value,i)=>{
      const answer=e((i===0?t('추천 · '):'')+value)
      const pick=editable?`<button type="button" class="wide" data-choice="${i}">${answer}</button>`:`<b>${answer}</b>`
      return pick+'<p class="meta">'+e(q.guidance.impacts[i])+'</p>'
    }).join('')
}
export function bot(b, snapshot) {
  // Compute counts only from the exact items the phone may display.
  const recent = b.items.filter((i) => Date.parse(i.createdAt) >= Date.now() - 7 * 86400000)
  const counts = (items) => items.length + '건 중 현재 완료 ' +
    items.filter((i) => i.status === 'done').length + t('건')
  const cards = b.items.map((item, i) => {
    const q = item.question
    const canReply = !b.paused && item.status === 'needs_response' && q && !q.pcOnly && !q.decisionId
    const run = item.runId && snapshot.runs.find((r) => r.id === item.runId)
    return `<article>
  <div class="row">${pill(item.status)}<small>${clock(item.createdAt)}</small></div>
  <h3>${e(item.title)}</h3>
  ${item.text ? `<p>${e(item.text)}</p>` : ''}
  ${item.criteria ? `<p class="meta">완료 조건 · ${e(item.criteria)}</p>` : ''}
  ${item.reason ? `<p class="ask">${e(label(item.reason))}</p>` : ''}
  ${item.response ? `<p>${e(item.response)}</p>` : ''}
  ${q ? callout(e(q.text)) : ''}
  ${guidedQuestion(q)}
  ${item.answer ? `<p>내 답변 · ${e(item.answer)}</p>` : ''}
  ${
    q?.decisionId && q.deadline
      ? btn('bot-retract', t('답변 철회 · ') + stamp(q.deadline) + t('까지'), 'wide', i)
      : canReply
        ? btn('bot-reply', t('답변하기'), 'primary wide', i)
        : ''
  }
  ${item.status === 'needs_response' && !q && !run ? `<p class="meta">${t('PC에서 연결된 실행과 공유 권한을 확인하세요.')}</p>` : ''}
  ${run ? `<button class="wide" data-run="${e(run.id)}">연결된 실행 · ${e(label(run.state))} ${icon('next')}</button>` : ''}
  </article>`
  })
  // Keep button indices bound to the server order even when a delayed answer
  // moves to the top for withdrawal.
  const active = cards.filter((_, i) => b.items[i].status !== 'done' && !b.items[i].question?.decisionId)
  const held = cards.filter((_, i) => b.items[i].question?.decisionId)
  const items = [...held, ...active]
  const done = cards.filter((_, i) => b.items[i].status === 'done' && !b.items[i].question?.decisionId)
  const rules = b.rules.map(
    (rule, i) => `<article>
   <div class="row"><h3>${e(rule.name)}</h3><span class="pill ${rule.enabled ? 'ok' : 'muted'}">${rule.enabled ? t('켜짐') : t('꺼짐')}</span></div>
   ${rule.enabled && rule.nextAt && !b.paused ? row(t('다음 회차'), clock(rule.nextAt)) : ''}
   ${rule.enabled || !b.paused ? btn('bot-toggle', rule.enabled ? t('자동화 끄기') : t('자동화 켜기'), 'wide', i) : ''}
 </article>`,
  )
  return `<button class="icon" data-nav="bots" aria-label="개인 봇 목록">${icon('back')}</button>
 <div class="row"><h1>${e(b.name)}</h1>${b.paused ? pill('paused') : icon('bots')}</div>
 <p class="hint">${e(b.pending)}${locale()==='en'?' awaiting reply':'건 응답 필요'} · ${e(b.active)}${locale()==='en'?' active':'건 진행 중'}</p>
 ${b.items.length ? section(t('공유 업무 통계'), row(t('최근 7일 생성'), counts(recent)) +
   row(t('전체'), counts(b.items)) + row(t('진행 중'), b.active + t('건')) +
   row(t('대기 중'), b.items.filter((i) => i.status === 'waiting').length + t('건'))) : ''}
 ${b.paused ? callout(t('PC에서 봇을 재개할 때까지 기존 자동화를 끌 수만 있습니다.')) : ''}
 <section>${caption(t('응답함'), items.length)}${items.join('') || empty(t('표시할 항목이 없습니다.'))}</section>
 <section>${caption(t('자동화'), rules.length)}${rules.join('') || empty(t('PC에서 자동화를 설정하세요.'))}</section>
 ${done.length ? section(t('완료된 항목 · ') + done.length, done.join('')) : ''}`
}

export function flows(s) {
  return `<h1>${t('워크플로우')}</h1>
     <p class="hint">${t('PC에서 게시한 워크플로우 중 모든 분기와 하위 흐름에 검증된 로컬 모델을 쓰는 버전만 시작할 수 있습니다. 구독형 CLI 작업은 PC에서 시작하세요.')}</p>
     ${
       s.flows
         .map(
           (f, i) => `<article>
       <div class="row"><span class="meta">${e(f.project)}</span><span class="version">v${e(f.version)}</span></div>
       <h2>${e(f.name)}</h2><p>${e(f.goal)}</p>
       <p class="meta">${e(f.models.join(' · '))}</p>
       ${btn('run', icon('run') + (f.questions.length ? t('질문 확인 후 시작') : t('실행 검토')), 'wide', i)}
     </article>`,
         )
         .join('') || empty(t('공개된 워크플로우가 없습니다. PC에서 먼저 게시하세요.'))
     }`
}
function webPush(push) {
  if (!push || push.busy)
    return `<p role="status" class="meta">${t('Web Push 설정을 불러오는 중…')}</p>`
  const reload = `<button class="wide" data-push="reload">${t('다시 확인')}</button>`
  if (push.unsupported)
    return `<p class="meta">${t('이 브라우저에서는 Web Push를 사용할 수 없습니다. 홈 화면에 추가한 앱에서 다시 확인하세요.')}</p>`
  if (push.failed)
    return `<p class="meta">${t('PC와 기기의 알림 연결을 확인하지 못했습니다.')}</p>` + reload
  const disable = `<button class="wide" data-push="disable">${t('Web Push 끄기')}</button>`
  if (!push.available)
    return `<p class="meta">${t('PC에서 DAYDREAM_WEB_PUSH_CONTACT를 설정하고 데몬을 다시 시작하면 등록할 수 있습니다.')}</p>` +
      (push.existing ? disable : '') + reload
  return `<p>${locale()==='en'?'On this device · ':'이 기기에서 '}${push.active ? t('사용 중') : t('꺼짐')}</p>
    <p class="meta">${t('이 기기에서 Web Push로 받는 종류는 연결 중 알림과 주기 알림에서 제외합니다. 구독 주소가 PC에 전달되고, 알림에는 ‘PC에 새 알림이 있습니다’만 표시합니다.')}</p>
    ${Object.entries({waiting:t('응답 요청'),question:t('개인 봇 질문'),failed:t('실패와 보류'),recovery:t('복구 필요'),complete:t('완료')})
      .map(([id,title])=>check('push-'+id,title,'data-push-topic="'+id+'" '+(push.topics?.includes(id)?'checked':''))).join('')}
    ${push.canRemember?check('persist',t('PC 재시작 후에도 유지 · Windows 사용자 보호 저장'),'data-push-persist '+(push.remember?'checked':'')):
      `<small>${t('PC를 다시 시작하면 재등록이 필요합니다.')}</small>`}
    ${push.active ? `<button class="wide primary" data-push="enable">${t('푸시 설정 저장')}</button>`+disable : push.existing
      ? `<p class="meta">${t('기존 연결이 만료되었거나 PC와 일치하지 않습니다. 재등록하면 이전 구독이 교체될 수 있습니다.')}</p><button class="wide primary" data-push="replace">${t('Web Push 재등록')}</button>` + disable
      : `<button class="wide primary" data-push="enable">${t('이 기기에 Web Push 등록')}</button>`}`
}
export function settings(device, last, topics, install, reminder = {}, push) {
  return `<h1>${t('내 기기')}</h1>
    <article><div class="row"><h2>${e(device.name)}</h2>${icon('phone')}</div>
      ${row(t('인증 만료'), clock(device.expiresAt))}${row(t('마지막 동기화'), stamp(last))}
      ${btn('logout', t('이 휴대폰 연결 해제'), 'wide danger')}
    </article>
    <article><h2>${t('알림 설정')}</h2><p>${t('PC와 연결 중에 선택한 상태만 알려 드립니다. 코드와 파일명은 표시하지 않습니다.')}</p>
    ${Object.entries({
      waiting: t('응답 요청'),
      question: t('개인 봇 질문'),
      failed: t('실패와 보류'),
      recovery: t('복구 필요'),
      complete: t('완료'),
    })
      .map(([id, title]) => check(id, title, 'data-topic ' + (topics.includes(id) ? 'checked' : '')))
      .join('')}
    <h3>${t('주기적 확인')}</h3>
    ${reminder.supported?
      check('reminder',t('응답이 필요한 상태를 주기적으로 확인'),'data-reminder '+(reminder.active?'checked':'')+
        (!reminder.active&&!reminder.allowed?' disabled':''))+
      `<p class="meta">${t('응답 요청·봇 질문·실패·복구 중 선택한 항목을 확인합니다. 실행 시각은 브라우저가 정하며 즉시 알림은 보장되지 않습니다.')}</p>`
      :`<p class="meta">${t('이 브라우저는 주기적 동기화를 제공하지 않습니다. PC에서 별도 HTTPS 알림을 설정할 수 있습니다.')}</p>`}
    </article>
    <article><h2>${t('앱을 닫은 동안 · Web Push')}</h2>${webPush(push)}</article>
    <article><h2>${t('홈 화면에 추가')}</h2>
    ${install ? `<button class="wide" data-nav="install">${t('앱 설치')}</button>` : `<p>${t('브라우저의 공유 또는 메뉴에서 ‘홈 화면에 추가’를 선택하세요. 설치한 앱이 별도로 열리면 새 QR 주소로 연결하세요.')}</p>`}</article>`
}

const section = (title, inside, open = false) =>
  `<details ${open ? 'open' : ''}><summary>${title}</summary>${inside}</details>`
export function diff(text, roleIndex) {
  if (!text) return empty(t('표시할 변경 내용이 없습니다.'))
  let oldPath, newPath, old, next
  const lines = text.split('\n').map((line) => {
    if (line.startsWith('diff --git ')) oldPath = newPath = old = next = undefined
    if (old == null && line.startsWith('--- a/')) oldPath = line.slice(6).split('\t')[0]
    if (old == null && line.startsWith('+++ b/')) newPath = line.slice(6).split('\t')[0]
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
    if (hunk) {
      old = Number(hunk[1])
      next = Number(hunk[2])
    }
    if (old == null || !['+', '-', ' '].includes(line[0])) return `<span class="hunk">${e(line)}</span>`
    const removed = line[0] === '-',
      added = line[0] === '+'
    const path = removed ? oldPath : newPath
    const n = removed ? old : next
    if (!added) old++
    if (!removed) next++
    const cls = added ? 'add' : removed ? 'del' : ''
    const content = `<small>${n}</small><code>${e(line)}</code>`
    return roleIndex != null && path && (removed || added)
      ? `<button class="${cls}" data-act="comment" data-index="${roleIndex}" data-side="${removed ? 'old' : 'new'}" data-line="${n}" data-path="${e(path)}">${content}${icon('ask')}</button>`
      : `<span class="${cls}">${content}</span>`
  })
  return `<div class="diff" dir="ltr">${lines.join('')}</div>`
}
function checks(c) {
  if (!c) return ''
  const count = (cases) => cases.filter((t) => t.status === 'passed').length + '/' + cases.length + t(' 통과')
  const cases = (entries) =>
    entries
      ?.map((t) => `<li>${pill(t.status)} ${e(t.id)}${t.cause ? '<p>' + e(t.cause) + '</p>' : ''}</li>`)
      .join('') || ''
  const report = (title, entries) =>
    entries?.length ? section(title + ' · ' + count(entries), `<ol>${cases(entries)}</ol>`) : ''
  return `<div class="checks">${row(t('검사 결과'), pill(c.status))}
    ${c.reason ? `<p class="ask">${e(c.reason)}</p>` : ''}
    ${report(t('기준본'), c.base)}${report(t('변경본'), c.candidate)}
    ${c.regressions?.length ? section(t('새 실패 ') + c.regressions.length, `<ul>${list(c.regressions)}</ul>`, true) : ''}
    ${c.fixed?.length ? section(t('해결 ') + c.fixed.length, `<ul>${list(c.fixed)}</ul>`) : ''}
    ${(c.redGreen || []).map((x) => row(e(x.step), pill(x.status) + ' ' + e(x.reason))).join('')}
    </div>`
}
const available = (r, id) =>
  (r.state !== 'waiting_hook_approval' || id === 'cancel') && r.allowedActions.includes(id)
function groupCaption(g, groups) {
  const requires = (g.requires ?? []).map(edge => {
    const id = typeof edge === 'string' ? edge : edge.id
    return groups.find(item => item.id === id)?.paths.join(', ') || id
  })
  return (g.required ? t('필수 · ') : '') + g.paths.join(', ') +
    (requires.length ? t(' → 함께 필요 · ') + requires.join(' / ') : '')
}
function groupChoices(groups, title) {
  return `<article><h3>${title}</h3>${groups.map(g =>
    check('group', e(groupCaption(g,groups)),
      `value="${e(g.id)}" ${g.required ? 'checked disabled' : g.selected === false ? '' : 'checked'}`)
  ).join('')}<p class="meta" data-group-summary aria-live="polite"></p></article>`
}
export function refreshGroupSummary(form, r, ref, action) {
  const summary = form.querySelector('[data-group-summary]')
  if (!summary) return
  const groups = action === 'undo' ? undoGroups(r.receipt) : ref.groups
  const {ids, excluded, missing} = groupSelection(groups, new FormData(form))
  const files = rows => rows.flatMap(g => g.paths).join(', ')
  const count = locale() === 'en' ? `${ids.length} of ${groups.length} groups` : `${groups.length}개 중 ${ids.length}개 선택`
  const error = !ids.length ? t('한 묶음 이상 선택하세요.') :
    missing.length ? t('함께 필요한 묶음도 선택하세요.') + ' ' + files(missing) : ''
  summary.textContent = error || count + (excluded.length ? t(' · 제외 · ') + files(excluded) : '')
  summary.className = error ? 'ask' : 'meta'
  form.querySelector('button[type="submit"]').disabled = !!error
}
function candidates(r) {
  return r.candidates?.length
    ? `<section>${caption(t('후보 비교'), r.candidates.length)}
    ${r.candidates
      .map(
        (c, i) => `<article>
        <div class="row"><h3>${e(name(c.id))}</h3>${pill(c.state)}</div>
        ${c.reason ? `<p>${e(c.reason)}</p>` : ''}
        ${checks(c.check)}
        ${c.groups?.length ? section(t('변경 묶음'), '<ul>'+list(c.groups.map(g=>
          (g.required?'':t('선택 · '))+groupCaption(g,c.groups)))+'</ul>'):''}
        ${section(t('변경 파일과 코드'), diff(c.patch))}
        ${available(r, 'prepare') && c.state === 'passed' && (!r.winner || r.winner === c.id)
          ? c.selectable === false ? callout(t('이 후보의 원본과 검사 근거를 PC에서 확인하세요.'))
            : btn('prepare', t('이 후보의 변경 묶음 선택'), 'wide', i) : ''}
      </article>`,
      )
      .join('')}</section>`
    : ''
}
function roles(r) {
  return r.roles?.length
    ? `<section>${caption(t('역할별 진행'), r.roles.length)}
    ${r.roles
      .map((role, i) => {
        const comments = role.patchHash && available(r, 'comment')
        return `<article tabindex="-1" id="member-${i}">
        <div class="row"><h3>${e(name(role.id))}</h3>${pill(role.state)}</div>
        <p class="meta">${e(model(role))}</p>
        ${role.question ? callout(t('질문 · ') + e(role.question)) : ''}
        ${role.reason ? `<p class="ask">${e(label(role.reason))}</p>` : ''}
        ${role.summary ? section(t('작업 요약'), `<p>${e(role.summary)}</p>`) : ''}
        ${role.patch ? section(t('코드 변경') + (comments ? t(' · 변경 줄을 눌러 의견 남기기') : ''), diff(role.patch, comments ? i : null)) : ''}
        ${available(r, 'retry') && role.retryable !== false && r.profiles.length ? btn('retry', role.question ? t('답변 후 재실행') : r.recipe === 'canvas' ? t('이 노드부터 재실행') : t('모델 선택 · 재실행'), 'wide', i) : ''}
      </article>`
      })
      .join('')}</section>`
    : ''
}
function receipt(rec) {
  const restored = rec.actual.filter((f) => f.restorable && !f.restored)
  const conflicts = rec.actual.filter(
    (f) => !f.restorable && !f.restored && !f.matches && f.current !== f.before,
  )
  return `<h2>${t('적용 영수증')}</h2>
    <p class="meta">${short(rec.id)} · v${e(rec.version)} · ${e(label(rec.state))}</p>
    ${row(t('쓰기 잠금'), rec.locked ? t('유지 중') : t('없음'))}
    ${rec.postTest ? row(t('적용 후 검사'), e(label('post_test_' + rec.postTest))) : ''}
    ${rec.postInput ? row(t('검사 당시 원본'), rec.postInput === 'changed' ? t('변경 감지') : rec.postInput === 'unchanged' ? t('검사 사본과 일치') : t('일치 여부 미확인')) : ''}
    <p><strong>${locale()==='en'?'Restorable '+restored.length:'복원 가능 '+restored.length+'개'}</strong> · ${locale()==='en'?rec.actual.length+' files':'파일 '+rec.actual.length+'개'}</p>
    ${rec.backupExpiredAt?callout(t('백업이 만료되어 되돌릴 수 없습니다. ')+stamp(rec.backupExpiredAt)):''}
    ${conflicts.length ? callout(t('직접 수정한 ') + conflicts.map((f) => e(f.path)).join(', ') + (rec.locked ? t(' 파일은 보존하고 잠금을 유지합니다.') : t(' 파일은 보존합니다.')) + t(' PC에서 충돌을 검토하세요.')) : ''}
    ${rec.actual
      .map((f) =>
        section(
          e(f.path) +
            ' · ' +
            (f.restored ? t('복원됨') : f.restorable ? t('복원 대상') :
              ({expired:t('백업 만료'),conflict:t('직접 변경 또는 확인 필요'),group:t('같은 묶음의 충돌로 보류'),
                outside:t('이번 복구 범위 밖'),unavailable:t('현재 상태에서 복원 불가'),unwritten:t('교체 전')})[f.blockedBy]||t('유지')),
          row(t('이전'), short(f.before)) + row(t('계획'), short(f.planned)) + row(t('현재'), e(f.current)),
        ),
      )
      .join('')}`
}
function review(r) {
  const rev = r.review
  return `<h2>${rev ? t('최종 변경 검토') : t('변경과 검사 근거')}</h2>
    ${
      rev
        ? `<p class="meta">${t('승인 세대')} ${e(rev.generation)} · ${short(rev.reviewHash)}<br/>${locale()==='en'?'Expires '+clock(rev.expiresAt):clock(rev.expiresAt)+'까지 유효'}</p>
      ${rev.oursDiffersFromBase ? callout(t('작업 폴더의 기존 변경을 포함한 최종본입니다.')) : ''}`
        : ''
    }
    ${rev?.isolatedPcCheck ? callout(t('PC 격리 검사 통과 · ') + e(rev.isolatedPcCheck) + t(' · 적용 후 추가 검사는 PC에서만 실행할 수 있습니다.')) : ''}
    ${reviewSummary(r)}
    ${checks(rev?.check || r.check)}
    ${(rev?.changed || r.changed)?.length ? section(t('변경 파일 ') + (rev?.changed || r.changed).length, `<ul>${list(rev?.changed || r.changed)}</ul>`) : ''}
    ${r.patch ? section(rev ? t('원본과 최종본 비교') : t('코드 변경'), diff(r.patch), !!rev) : ''}`
}
function toolInfo(tool) {
  const paid=tool.command?.[0]==='paid.node'
  return `<h2>${paid?(locale()==='en'?'Paid API · approve on PC':'유료 API · PC 승인'):tool.stage === 'review' ? t('최종본 전달 요청') : t('검사 실행 요청')}</h2>
    ${tool.permission?`<p>${e(tool.permission)}</p>`:''}
    ${(tool.recipients||[]).map(a=>`<p>${e([a.role,a.provider,a.model,a.target,a.scope,a.attemptId].filter(Boolean).join(' · '))}</p>`).join('')}
    ${tool.argsHash?`<p class="meta">args ${short(tool.argsHash)} · policy ${short(tool.policyVersion)}</p>`:''}
    <pre>${e(JSON.stringify(tool.command))}</pre>
    <p class="meta">${locale()==='en'?'Expires '+clock(tool.expiresAt):clock(tool.expiresAt)+'까지 유효'} · ${short(tool.fingerprint)}</p>
    ${paid?'':callout(tool.stage === 'review' ? t('작업 폴더의 기존 변경까지 리뷰 담당에게 전달될 수 있습니다.') : t('이 PC에서 테스트 코드가 실행됩니다. 신뢰하는 프로젝트만 허용하세요.'))}`
}
export function detail(r) {
  return `<p class="eyebrow">${e(r.project)} · ${e(name(r.recipe))}</p>
    <h1>${e(r.title)}</h1>
    <div class="line">${pill(r.state)}<span class="meta">${clock(r.createdAt)} · ${short(r.id)}</span></div>
    ${r.phase && label(r.state) !== label(r.phase) ? `<p>${e(label(r.phase))}</p>` : ''}
    ${r.reason ? `<p class="ask">${e(label(r.reason))}</p>` : ''}
    ${r.review ? '<button class="wide" data-jump="review">'+t('최종 변경 검토')+'</button>' : ''}
    ${teamMap(r)}
    ${r.pcOnly?.length ? callout('<strong>'+t('PC에서 확인하세요')+'</strong><ul>' + list(r.pcOnly.map(t)) + '</ul>') : ''}
    ${r.state==='waiting_hook_approval' ? callout(t('훅 권한은 PC에서만 결정할 수 있습니다. 필수 훅을 실행하지 않으려면 작업을 취소하세요.')) : ''}
    ${r.pcQuestions?.length ? `<p class="meta">PC 답변 대기 ${e(r.pcQuestions.length)}건 · 가장 이른 마감 ${clock(r.pcDeadline)}</p>` : ''}
    ${r.rejection ? callout(stamp(r.rejection.deadline) + '까지 반려를 철회할 수 있습니다.') : ''}
    ${r.question ? `<article><h2>${t('답변 요청')}</h2><p>${e(r.question)}</p><p class="meta">${clock(r.questionExpiresAt)}까지</p></article>` : ''}
    ${available(r,'human') ? r.human?.map((q,i)=>`<article><h2>실행 중 질문 · ${e(q.node)}</h2>
      <p>${e(q.question)}</p><p class="meta">${clock(q.expiresAt)}까지 · ${e(q.recipients.join(', '))}</p>
      ${btn('human',t('답변하고 계속'),'wide primary',i)}</article>`).join('') : ''}
    ${r.tool && r.state!=='waiting_hook_approval' ? `<article>${toolInfo(r.tool)}</article>` : ''}
    ${r.summary && !(r.scope === 'read_only' && r.reviews?.length) ? `<article><h2>${t('작업 요약')}</h2><p>${e(r.summary)}</p></article>` : ''}
    ${r.receipt ? `<article>${receipt(r.receipt)}</article>` : ''}
    ${
      r.trace?.length
        ? `<article>${section(
            t('노드 진행 기록 · ') + r.trace.length,
            r.trace.map((t) => row(stamp(t.at), e(name(t.id)) + ' ' + pill(t.state))).join(''),
            r.state === 'running',
          )}</article>`
        : ''
    }
    ${candidates(r)}
    ${r.reviews?.length && r.scope === 'read_only' ? callout(t('모델의 검토 의견입니다. 실제 검사 결과와 구분해 확인하세요.')) : ''}
    ${r.reviews?.map((v) => `<article><div class="row"><h3>${e(name(v.roleId))}</h3>${pill(v.verdict)}</div><p>${e(v.summary)}</p></article>`).join('') || ''}
    ${r.patch || r.review || r.check?.status !== 'unverified' ? `<article tabindex="-1" id="review">${review(r)}</article>` : ''}
    ${roles(r)}
    <p class="meta">${locale()==='en'?'Run':'실행'} ID · ${e(r.id)}</p>`
}
export function actions(r) {
  const buttons = []
  const add = (act, title, style, index) => {
    if (available(r, act)) buttons.push(btn(act, title, style, index))
  }
  add('cancel', t('취소'), 'danger')
  add('reject', t('반려'), 'danger')
  add('withdraw', t('반려 철회'), 'primary')
  add('proceed', t('계속 진행'), 'primary')
  add('answer', t('질문에 답하기'), 'primary')
  if(r.human?.length) add('human',t('실행 중 질문 · ')+r.human.length+t('건'),'primary',0)
  const question = r.roles?.findIndex((role) => role.questionId && role.retryable !== false)
  if (question >= 0 && r.profiles?.length && !buttons.length)
    add('retry', t('답변 후 재실행'), 'primary', question)
  if (r.tool) {
    add('decide', t('거부'), 'danger', 'deny')
    if (!r.tool.sensitive && r.tool.command?.[0]!=='paid.node') add('decide', t('한 번 허용'), 'primary', 'allow_once')
  }
  if (!r.candidates?.length) add('prepare', t('최종본 준비'), 'primary')
  if (r.review && r.patch && r.review.generation === r.generation) add('approve', t('승인 검토'), 'primary')
  if (r.receipt?.actual.some((f) => f.restorable && !f.restored)) {
    add('undo', t('되돌리기'), 'primary')
    add('recover', t('복구 검토'), 'primary')
  }
  return buttons.length ? `<div class="actions">${buttons.join('')}</div>` : ''
}

function flowQuestions(f) {
  return `<h3>${e(f.name)} · v${e(f.version)}</h3>
    <p>${e(f.goal)}</p>
    ${row(t('프로젝트'), e(f.project))}${row(t('모델'), e(f.models.join(', ')))}
    ${f.scope ? row(t('실행 범위'), f.scope === 'applicable' ? t('승인 후 적용') : f.scope === 'read_only' ? t('읽기 전용') : t('제안만')) : ''}
    ${f.files?.length ? section(t('전송할 파일과 테스트'), '<ul>' + list([...f.files, ...(f.tests ?? [])]) + '</ul>') : ''}
    ${f.duringRun?.length ? section(t('실행 중 질문 · ')+f.duringRun.length+t('건'), `<p>${t('해당 경로에 도달하면 PC 또는 휴대폰에서 15분 안에 답하세요.')}</p><ul>`+list(f.duringRun.map(q=>q.question))+'</ul>', true):''}
    ${f.questions
      .map(
        (q, i) => `<label>${e(q.question)}
      ${
        q.choices?.length
          ? `<select name="q${i}" required><option value="">${t('답변 선택')}</option>${q.choices
              .map((choice) => `<option value="${e(choice)}">${e(choice)}</option>`)
              .join('')}</select>`
          : textEntry('q' + i, 2048, true)
      }
    </label>`,
      )
      .join('')}
    ${confirm(t('게시한 워크플로우의 입력과 답변을 지정한 모델에 전달합니다.'))}`
}
function describe(action, r, ref) {
  switch (action) {
    case 'bot-reply':
      return [
        t('봇 질문에 답하기'),
        `<h3>${e(ref.title)}</h3><p>${e(ref.question.text)}</p>
       ${
         ref.question.choiceOnly
           ? `<label>${t('내 답변')}<select name="answer" required><option value="">${t('답변을 선택하세요')}</option>${ref.question.choices.map((value) => `<option value="${e(value)}">${e(value)}</option>`).join('')}</select></label>`
            : `${ref.question.guidance ? guidedQuestion(ref.question,true) : '<div class="line">'+(ref.question.choices?.map((value, i) => `<button type="button" data-choice="${i}">${e(value)}</button>`).join('') || '')+'</div>'}
       <label>${t('내 답변')}${textEntry('answer', 2048, true)}</label>`
       }
       <p>${t('10초 안에 철회할 수 있습니다. 이후 답변이 모델에 전달되거나 연결된 워크플로우가 실행될 수 있습니다.')}</p>`,
        t('답변 전송'),
      ]
    case 'bot-retract':
      return [t('답변 철회'), `<p>${e(ref.title)}</p>답변을 철회하고 질문을 다시 엽니다.`, t('철회')]
    case 'bot-toggle':
      return [
        ref.enabled ? t('자동화 끄기') : t('자동화 켜기'),
        `<h3>${e(ref.name)}</h3>
      ${ref.enabled ? t('이 규칙의 다음 회차부터 실행을 중지합니다.') : confirm(t('PC에서 승인한 범위로 이후 회차부터 자동 실행을 허용합니다.'))}`,
        ref.enabled ? t('끄기') : t('켜기'),
      ]
    case 'run':
      return [t('워크플로우 실행'), flowQuestions(ref), t('실행 시작')]
    case 'logout':
      return [t('연결 해제'), t('다시 연결하려면 PC에서 새 QR을 만들어야 합니다.'), t('연결 해제')]
    case 'proceed':
      return [t('계속 진행'), t('현재까지 완료된 결과로 다음 단계를 진행합니다.'), t('진행')]
    case 'cancel':
      return [t('실행 취소'), t('진행 중인 작업을 중단합니다.'), t('실행 취소')]
    case 'reject':
      return [t('최종본 반려'), t('원본에 적용하지 않습니다. 10초 안에 철회할 수 있습니다.'), t('반려')]
    case 'withdraw':
      return [t('반려 철회'), t('반려를 철회하고 다시 검토합니다.'), t('철회')]
    case 'decide':
      return ref === 'deny'
        ? [t('요청 거부'), toolInfo(r.tool), t('거부')]
        : [
            t('한 번 허용'),
            toolInfo(r.tool) +
              (r.patch ? section(t('전달할 코드'), diff(r.patch), true) : '') +
              confirm(t('위 내용을 확인하고 이번 요청을 허용합니다.')),
            t('한 번 허용'),
          ]
    case 'answer':
      return [
        t('질문에 답하기'),
        `<label>${e(r.question)}${textEntry('answer', 8192, true)}</label>
         ${confirm(t('답변을 전달하고 작업을 이어갑니다.'))}`,
        t('답변 전송'),
      ]
    case 'human':
      return [
        t('실행 중 질문 · ')+e(ref.node),
        `<p>${clock(ref.expiresAt)}까지 · ${e(ref.recipients.join(', '))}</p>
         <label>${e(ref.question)}
         ${ref.choices.length?`<select name="answer" required><option value="">${t('답변 선택')}</option>${ref.choices.map(v=>`<option value="${e(v)}">${e(v)}</option>`).join('')}</select>`
           : '<input name="answer" maxlength="1024" required autocomplete="off" placeholder="한 줄로 답변하세요">'}
         </label>
         <p>${t('처음 접수된 답변만 기록됩니다. 인증 정보나 비밀을 입력하지 마세요.')}</p>
         ${confirm(t('답변을 전달하고 게시한 로컬 모델의 연결된 경로를 계속 진행합니다.'))}`,
        t('답변하고 계속'),
      ]
    case 'retry':
      return [
        e(name(ref.id)) + t(' 재실행'),
        `
       <label>${t('모델')}<select name="profile" required><option value="">${t('모델을 선택하세요')}</option>${r.profiles
         .filter((p) => r.recipe !== 'canvas' || (p.provider === ref.provider && p.model === ref.model))
         .map(
           (p) =>
             `<option value="${e(p.id)}" ${p.provider === ref.provider && p.model === ref.model ? 'selected' : ''}>${e(model(p))}</option>`,
         )
         .join('')}
       </select></label>
       <label>${e(ref.question || t('추가 지시 (선택)'))}${textEntry('memo', 4096, !!ref.questionId)}</label>
       <p>${locale()==='en'?'Previous results are retained. Reviews and dependent tasks may run again. Only verified local models are used. ':'이전 결과는 보존됩니다. 리뷰와 관련 후속 작업도 다시 실행될 수 있습니다. 검증된 로컬 모델만 사용합니다. '}${r.recipe === 'canvas' ? t('게시한 버전의 모델과 설정으로 실행합니다.') : ''}</p>
       <p>${locale()==='en'?'The next step previews the plan without sending to the model.':'다음 단계에서 모델 호출 없이 재실행 계획을 확인합니다.'}</p>`,
        locale()==='en'?'Preview retry':'재실행 계획 확인',
      ]
    case 'comment':
      return [
        t('줄 의견'),
        `<h3>${e(ref.path)}</h3>
       <label>${ref.side === 'old' ? t('이전') : t('변경')} ${e(ref.line)}번 줄${textEntry('text', 2048, true)}</label>
       <p>${t('이 역할을 다시 실행할 때 전달합니다.')}</p>`,
        t('의견 저장'),
      ]
    case 'prepare':
      return [
        t('최종본 준비'),
        ref
          ? `<h3>${e(name(ref.id))}</h3>${ref.groups?.length ? groupChoices(ref.groups,t('최종본에 포함할 묶음')) : ''}
            <p>${t('아래 검사와 코드는 후보 전체 기준입니다. 일부만 선택하면 검사와 검토를 다시 진행합니다.')}</p>
            ${checks(ref.check)}${diff(ref.patch)}`
          : `<p>${t('제안을 현재 작업 폴더와 비교하고 최종본을 준비합니다.')}</p>`,
        t('최종본 준비'),
      ]
    case 'approve':
      return [
        t('원본에 적용'),
        review(r) +
          (r.review?.isolatedPcCheck ? '' : check('postTest', t('적용 후 테스트 다시 실행'), 'checked')) +
          confirm(t('최종 변경을 확인했고 PC의 원본 파일에 적용합니다.')),
        t('백업 후 적용'),
      ]
    case 'undo':
    case 'recover':
      return [
        action === 'undo' ? t('되돌리기') : t('복구'),
        receipt(r.receipt) +
          (action === 'undo' ? groupChoices(undoGroups(r.receipt),t('되돌릴 묶음')) : '') +
          confirm(t('현재 상태가 확인된 복원 대상만 되돌립니다.')),
        t('확인한 파일 복원'),
      ]
  }
}

function retryReview(plan,draft){
  const tr=(ko,en)=>locale()==='en'?en:ko
  const roles=plan.roles.map(r=>{
    const state=r.reason?tr('제외','Skipped'):r.reuse?tr('재사용','Reuse'):tr('다시 실행','Run again')
    return `<article><h3>${e(name(r.id))} · ${state}</h3>
      <p>${e(model(r))}</p>
      ${r.reason?'<p>'+e(label(r.reason))+'</p>':r.reuse?
        '<p>'+tr('기존 결과와 입력 조건 일치 · 원 회차 ','Retained result matches the inputs · source attempt ')+short(r.attempt)+'</p>':
        '<p>'+tr('전송 범위','Files in scope')+' · '+(r.files.map(e).join(' · ')||tr('파일 없음','No files'))+'</p>'+
        '<p>'+tr('스킬','Skills')+' '+r.skills+' · '+tr('훅','Hooks')+' '+r.hooks+' · '+tr('기억','Memories')+' '+r.memories+'</p>'}
      </article>`
  }).join('')
  const feedback=[
    plan.previousPatch&&tr('이전 수정안','Previous patch'),
    plan.failures>0&&tr('실패 근거 ','Failed cases ')+plan.failures,
    plan.findings>0&&tr('검토 의견 ','Findings ')+plan.findings,
  ].filter(Boolean).join(' · ')
  return [tr('재실행 계획 검토','Review retry'),
    `<p>${tr('예상 호출','Planned calls')} ${plan.calls} / ${plan.maxCalls} · ${plan.timeoutSec}s</p>
    <p>${tr('기존 실행을 대체합니다. 결과는 이력에 남습니다.','This replaces the previous run. Results stay in history.')}</p>
    ${plan.approval?'<strong>'+tr('기존 적용 승인이 만료됩니다.','The previous approval expires.')+'</strong>':''}
    <p>${tr('기존 요청과 연결된 입력, 아래 범위의 자료를 로컬 모델에 전달합니다.','Local models receive the request, linked inputs and the data shown below.')}</p>
    ${roles}
    <h3>${e(name(plan.role))} · ${tr('추가 전달 자료','Additional feedback')}</h3>
    <p>${e(draft.memo||tr('추가 지시 없음','No extra instructions'))}</p>
    ${feedback?'<p>'+feedback+'</p>':''}
    <p>${tr('줄 의견','Line comments')} · ${plan.comments.length}</p>
    ${plan.comments.map(c=>'<p>'+e(c.path)+' '+(c.side==='old'?'−':'+')+e(c.line)+' · '+e(c.text)+'</p>').join('')}
    <button type="button" data-retry-edit>${tr('대상과 지시 수정','Edit retry')}</button>
    <p>${tr('계획 만료','Expires')} · ${stamp(plan.expires)}</p>
    ${confirm(tr('이 계획의 전송 범위와 재실행을 승인합니다.','I approve this retry and its data scope.'))}`,
    tr('확인하고 재실행','Confirm retry')]
}
export function sheet(action, r, ref, retry) {
  const [title, body, ok] = retry ? retryReview(retry.plan,retry.draft) : describe(action, r, ref)
  const danger = ['cancel', 'logout', 'reject'].includes(action) || ref === 'deny'
  return `<form method="dialog" id="decision" autocomplete="off">
   <div class="row"><h2 id="sheet-title" tabindex="-1">${title}</h2>
     <button type="button" class="icon" data-nav="close" aria-label="${t('닫기')}">${icon('close')}</button>
   </div>
   <div class="scroll">${body}</div>
   <p id="error" role="alert"></p>
   <button type="submit" class="${danger ? 'danger' : 'primary'}">${ok}</button>
 </form>`
}

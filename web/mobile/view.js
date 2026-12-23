import { label, name, model, tone } from './state.js'

const e = (value) =>
  String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const short = (hash) => e(hash?.slice(0, 12) || '없음')
const clock = (value) =>
  value
    ? new Date(value).toLocaleString('ko-KR', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : '—'
const stamp = (value) => new Date(value).toLocaleTimeString('ko-KR', { hour12: false })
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
    ${mark}<p class="eyebrow">DayDream</p>
    <h1>${claim ? '두 화면의 숫자를 확인하세요' : invite ? '이 휴대폰을 연결할까요?' : '내 PC와 연결하기'}</h1>
    ${message ? `<p class="ask" role="alert">${e(message)}</p>` : ''}
    ${
      claim
        ? `<div class="code">${e(claim.code)}</div>
        <p>PC에 같은 숫자와 ‘${e(claim.name)}’이 표시되면 PC에서 연결을 허용하세요.</p>
        <p class="meta">${clock(claim.expiresAt)}까지 기다립니다.</p>`
        : `<p>${invite ? 'PC에서 확인할 기기 이름을 입력하세요.' : 'PC의 원격 제어 화면이나 daydream.cmd pair에서 연결용 QR을 만든 뒤 휴대폰 카메라로 스캔하세요.'}</p>
      <form id="pair" method="post" autocomplete="off">
        ${invite ? '' : `<label>QR 주소를 복사한 경우<input type="password" name="link" placeholder="연결용 주소 붙여넣기" required autocomplete="off" /></label>`}
        <label>기기 이름<input name="name" maxlength="60" required value="내 휴대폰" /></label>
        <button class="primary" type="submit">PC에 연결 요청</button>
      </form>
      <p class="meta">연결 주소는 5분 동안 한 번만 사용할 수 있습니다. 주소나 대조 코드를 공유하지 마세요.</p>`
    }
  </section>`
}

export function offline(last) {
  return `<div class="intro">${mark}<h1>연결 확인 중</h1>
    <p>${last ? '마지막 동기화 ' + stamp(last) + ' · 읽기 전용' : 'PC와 연결할 수 없습니다.'}</p>
    <p class="meta">다시 연결되면 실행 상태와 권한을 확인합니다. 요청은 자동으로 재전송하지 않습니다.</p>
    <button data-nav="reload">${icon('reload')} 연결 다시 확인</button>
  </div>`
}
export function header(detail) {
  return `<div class="bar">${detail ? goto('back', '뒤로') + '<b>실행 상세</b>' : mark + '<b>DayDream</b>'}
   <span class="status"><i></i> PC 연결됨</span>${detail ? goto('reload', '다시 확인') : goto('settings', '알림 설정')}</div>`
}
export function nav(page) {
  return `<div class="nav">${[
    ['home', '홈'],
    ['flows', '워크플로우'],
    ['bots', '개인 봇'],
    ['settings', '내 기기'],
  ]
    .map(
      ([id, title]) =>
        `<button data-nav="${id}" ${page === id ? 'aria-current="page"' : ''}>${icon(id === 'settings' ? 'phone' : id)}${title}</button>`,
    )
    .join('')}</div>`
}

function tile(r) {
  return `<button class="tile" data-run="${e(r.id)}">
    <span class="stack">
      <span class="line">${pill(r.state)}<small>${clock(r.createdAt)}</small></span>
      <strong>${e(r.title)}</strong>
      <span class="meta">${e(r.project)} · ${e(model(r) || name(r.recipe))}</span>
      ${r.phase && label(r.phase) !== label(r.state) ? `<small class="phase">${e(label(r.phase))}</small>` : ''}
    </span>${icon('next')}</button>`
}
export function home(s) {
  const waiting = s.bots?.filter((b) => b.pending) ?? []
  const needs = s.runs.filter((r) => r.needsResponse)
  const other = s.runs.filter((r) => !r.needsResponse)
  return `<div class="row"><h1>실행 현황</h1>
   <button class="primary" data-nav="flows">${icon('run')}새 실행</button></div>
   <section class="inbox">${caption('내 응답 필요', needs.length)}
   ${needs.map(tile).join('') || empty('지금은 응답할 요청이 없습니다.')}</section>
   ${waiting.length ? `<section class="inbox">${caption('봇 응답함', waiting.length)}${waiting.map(botTile).join('')}</section>` : ''}
   <section>${caption('다른 실행', other.length)}
   ${other.map(tile).join('') || empty('PC에서 공개한 실행이 여기에 표시됩니다.')}</section>`
}
function botTile(b) {
  return `<button class="tile" data-bot="${e(b.id)}">
  ${icon('bots')}<span class="stack">
    <span class="line"><strong>${e(b.name)}</strong>${b.paused ? pill('paused') : ''}</span>
    <span class="meta">${e(b.pending)}건 응답 필요 · ${e(b.active)}건 진행 중</span>
  </span>${icon('next')}</button>`
}
export function bots(s) {
  return `<h1>개인 봇</h1>
 <p class="hint">PC에서 공유한 봇의 질문에 답하고 자동화를 켜거나 끌 수 있습니다. 모델 호출에는 PC에서 검증한 로컬 모델만 사용합니다.</p>
 <section>${s.bots?.map(botTile).join('') || empty('PC에서 개인 봇의 휴대폰 공유를 켜세요.')}</section>`
}
export function bot(b, snapshot) {
  const cards = b.items.map((item, i) => {
    const q = item.question
    const canReply = !b.paused && item.status === 'needs_response' && q && !q.decisionId
    const run = item.runId && snapshot.runs.find((r) => r.id === item.runId)
    return `<article>
  <div class="row">${pill(item.status)}<small>${clock(item.createdAt)}</small></div>
  <h3>${e(item.title)}</h3>
  ${item.text ? `<p>${e(item.text)}</p>` : ''}
  ${item.criteria ? `<p class="meta">완료 조건 · ${e(item.criteria)}</p>` : ''}
  ${item.reason ? `<p class="ask">${e(label(item.reason))}</p>` : ''}
  ${item.response ? `<p>${e(item.response)}</p>` : ''}
  ${q ? callout(e(q.text)) : ''}
  ${item.answer ? `<p>내 답변 · ${e(item.answer)}</p>` : ''}
  ${
    q?.decisionId && q.deadline
      ? btn('bot-retract', '답변 철회 · ' + stamp(q.deadline) + '까지', 'wide', i)
      : canReply
        ? btn('bot-reply', '답변하기', 'primary wide', i)
        : ''
  }
  ${item.status === 'needs_response' && !q && !run ? `<p class="meta">PC에서 연결된 실행과 공유 권한을 확인하세요.</p>` : ''}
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
   <div class="row"><h3>${e(rule.name)}</h3><span class="pill ${rule.enabled ? 'ok' : 'muted'}">${rule.enabled ? '켜짐' : '꺼짐'}</span></div>
   ${rule.enabled && rule.nextAt && !b.paused ? row('다음 회차', clock(rule.nextAt)) : ''}
   ${rule.enabled || !b.paused ? btn('bot-toggle', rule.enabled ? '자동화 끄기' : '자동화 켜기', 'wide', i) : ''}
 </article>`,
  )
  return `<button class="icon" data-nav="bots" aria-label="개인 봇 목록">${icon('back')}</button>
 <div class="row"><h1>${e(b.name)}</h1>${b.paused ? pill('paused') : icon('bots')}</div>
 <p class="hint">${e(b.pending)}건 응답 필요 · ${e(b.active)}건 진행 중</p>
 ${b.paused ? callout('PC에서 봇을 재개할 때까지 기존 자동화를 끌 수만 있습니다.') : ''}
 <section>${caption('응답함', items.length)}${items.join('') || empty('표시할 항목이 없습니다.')}</section>
 <section>${caption('자동화', rules.length)}${rules.join('') || empty('PC에서 자동화를 설정하세요.')}</section>
 ${done.length ? section('완료된 항목 · ' + done.length, done.join('')) : ''}`
}

export function flows(s) {
  return `<h1>워크플로우</h1>
     <p class="hint">PC에서 게시한 워크플로우 중 모든 분기와 하위 흐름에 검증된 로컬 모델을 쓰는 버전만 시작할 수 있습니다. 구독형 CLI 작업은 PC에서 시작하세요.</p>
     ${
       s.flows
         .map(
           (f, i) => `<article>
       <div class="row"><span class="meta">${e(f.project)}</span><span class="version">v${e(f.version)}</span></div>
       <h2>${e(f.name)}</h2><p>${e(f.goal)}</p>
       <p class="meta">${e(f.models.join(' · '))}</p>
       ${btn('run', icon('run') + (f.questions.length ? '질문 확인 후 시작' : '실행 검토'), 'wide', i)}
     </article>`,
         )
         .join('') || empty('공개된 워크플로우가 없습니다. PC에서 먼저 게시하세요.')
     }`
}
export function settings(device, last, topics, install) {
  return `<h1>내 기기</h1>
    <article><div class="row"><h2>${e(device.name)}</h2>${icon('phone')}</div>
      ${row('인증 만료', clock(device.expiresAt))}${row('마지막 동기화', stamp(last))}
      ${btn('logout', '이 휴대폰 연결 해제', 'wide danger')}
    </article>
    <article><h2>알림 설정</h2><p>PC와 연결 중에 선택한 상태만 알려 드립니다. 코드와 파일명은 표시하지 않습니다.</p>
    ${Object.entries({
      waiting: '응답 요청',
      question: '개인 봇 질문',
      failed: '실패와 보류',
      recovery: '복구 필요',
      complete: '완료',
    })
      .map(([id, title]) => check(id, title, 'data-topic ' + (topics.includes(id) ? 'checked' : '')))
      .join('')}
    </article>
    <article><h2>홈 화면에 추가</h2>
    ${install ? '<button class="wide" data-nav="install">앱 설치</button>' : '<p>브라우저의 공유 또는 메뉴에서 ‘홈 화면에 추가’를 선택하세요. 설치한 앱이 별도로 열리면 새 QR 주소로 연결하세요.</p>'}</article>`
}

const section = (title, inside, open = false) =>
  `<details ${open ? 'open' : ''}><summary>${title}</summary>${inside}</details>`
export function diff(text, roleIndex) {
  if (!text) return empty('표시할 변경 내용이 없습니다.')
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
  const count = (cases) => cases.filter((t) => t.status === 'passed').length + '/' + cases.length + ' 통과'
  const cases = (entries) =>
    entries
      ?.map((t) => `<li>${pill(t.status)} ${e(t.id)}${t.cause ? '<p>' + e(t.cause) + '</p>' : ''}</li>`)
      .join('') || ''
  const report = (title, entries) =>
    entries?.length ? section(title + ' · ' + count(entries), `<ol>${cases(entries)}</ol>`) : ''
  return `<div class="checks">${row('검사 결과', pill(c.status))}
    ${c.reason ? `<p class="ask">${e(c.reason)}</p>` : ''}
    ${report('기준본', c.base)}${report('변경본', c.candidate)}
    ${c.regressions?.length ? section('새 실패 ' + c.regressions.length, `<ul>${list(c.regressions)}</ul>`, true) : ''}
    ${c.fixed?.length ? section('해결 ' + c.fixed.length, `<ul>${list(c.fixed)}</ul>`) : ''}
    ${(c.redGreen || []).map((x) => row(e(x.step), pill(x.status) + ' ' + e(x.reason))).join('')}
    </div>`
}
const available = (r, id) => r.allowedActions.includes(id)
function candidates(r) {
  return r.candidates?.length
    ? `<section>${caption('후보 비교', r.candidates.length)}
    ${r.candidates
      .map(
        (c, i) => `<article>
        <div class="row"><h3>${e(name(c.id))}</h3>${pill(c.state)}</div>
        ${c.reason ? `<p>${e(c.reason)}</p>` : ''}
        ${checks(c.check)}
        ${section('변경 파일과 코드', diff(c.patch))}
        ${available(r, 'prepare') && c.state === 'passed' && (!r.winner || r.winner === c.id) ? btn('prepare', '이 후보 전체 선택', 'wide', i) : ''}
      </article>`,
      )
      .join('')}</section>`
    : ''
}
function roles(r) {
  return r.roles?.length
    ? `<section>${caption('역할별 진행', r.roles.length)}
    ${r.roles
      .map((role, i) => {
        const comments = role.patchHash && available(r, 'comment')
        return `<article>
        <div class="row"><h3>${e(name(role.id))}</h3>${pill(role.state)}</div>
        <p class="meta">${e(model(role))}</p>
        ${role.question ? callout('질문 · ' + e(role.question)) : ''}
        ${role.reason ? `<p class="ask">${e(label(role.reason))}</p>` : ''}
        ${role.summary ? section('작업 요약', `<p>${e(role.summary)}</p>`) : ''}
        ${role.patch ? section('코드 변경' + (comments ? ' · 변경 줄을 눌러 의견 남기기' : ''), diff(role.patch, comments ? i : null)) : ''}
        ${available(r, 'retry') && role.retryable !== false && r.profiles.length ? btn('retry', role.question ? '답변 후 재실행' : r.recipe === 'canvas' ? '이 노드부터 재실행' : '모델 선택 · 재실행', 'wide', i) : ''}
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
  return `<h2>적용 영수증</h2>
    <p class="meta">${short(rec.id)} · v${e(rec.version)} · ${e(label(rec.state))}</p>
    ${row('쓰기 잠금', rec.locked ? '유지 중' : '없음')}
    ${rec.postTest ? row('적용 후 검사', e(label('post_test_' + rec.postTest))) : ''}
    ${rec.postInput ? row('검사 당시 원본', rec.postInput === 'changed' ? '변경 감지' : rec.postInput === 'unchanged' ? '검사 사본과 일치' : '일치 여부 미확인') : ''}
    <p><strong>복원 가능 ${restored.length}개</strong> · 파일 ${rec.actual.length}개</p>
    ${conflicts.length ? callout('직접 수정한 ' + conflicts.map((f) => e(f.path)).join(', ') + (rec.locked ? ' 파일은 보존하고 잠금을 유지합니다.' : ' 파일은 보존합니다.') + ' PC에서 충돌을 검토하세요.') : ''}
    ${rec.actual
      .map((f) =>
        section(
          e(f.path) +
            ' · ' +
            (f.restored ? '복원됨' : f.restorable ? '복원 대상' : f.matches ? '일치' : '유지'),
          row('이전', short(f.before)) + row('계획', short(f.planned)) + row('현재', e(f.current)),
        ),
      )
      .join('')}`
}
function review(r) {
  const rev = r.review
  return `<h2>${rev ? '최종 변경 검토' : '변경과 검사 근거'}</h2>
    ${
      rev
        ? `<p class="meta">승인 세대 ${e(rev.generation)} · ${short(rev.reviewHash)}<br/>${clock(rev.expiresAt)}까지 유효</p>
      ${rev.oursDiffersFromBase ? callout('작업 폴더의 기존 변경을 포함한 최종본입니다.') : ''}`
        : ''
    }
    ${checks(rev?.check || r.check)}
    ${(rev?.changed || r.changed)?.length ? section('변경 파일 ' + (rev?.changed || r.changed).length, `<ul>${list(rev?.changed || r.changed)}</ul>`) : ''}
    ${r.patch ? section(rev ? '원본과 최종본 비교' : '코드 변경', diff(r.patch), !!rev) : ''}`
}
function toolInfo(t) {
  return `<h2>${t.stage === 'review' ? '최종본 전달 요청' : '검사 실행 요청'}</h2>
    <pre>${e(JSON.stringify(t.command))}</pre>
    <p class="meta">${clock(t.expiresAt)}까지 유효 · ${short(t.fingerprint)}</p>
    ${callout(t.stage === 'review' ? '작업 폴더의 기존 변경까지 리뷰 담당에게 전달될 수 있습니다.' : '이 PC에서 테스트 코드가 실행됩니다. 신뢰하는 프로젝트만 허용하세요.')}`
}
export function detail(r) {
  return `<p class="eyebrow">${e(r.project)} · ${e(name(r.recipe))}</p>
    <h1>${e(r.title)}</h1>
    <div class="line">${pill(r.state)}<span class="meta">${clock(r.createdAt)} · ${short(r.id)}</span></div>
    ${r.phase && label(r.state) !== label(r.phase) ? `<p>${e(label(r.phase))}</p>` : ''}
    ${r.reason ? `<p class="ask">${e(label(r.reason))}</p>` : ''}
    ${r.pcOnly?.length ? callout('<strong>PC에서 확인하세요</strong><ul>' + list(r.pcOnly) + '</ul>') : ''}
    ${r.rejection ? callout(stamp(r.rejection.deadline) + '까지 반려를 철회할 수 있습니다.') : ''}
    ${r.question ? `<article><h2>답변 요청</h2><p>${e(r.question)}</p><p class="meta">${clock(r.questionExpiresAt)}까지</p></article>` : ''}
    ${r.tool ? `<article>${toolInfo(r.tool)}</article>` : ''}
    ${r.summary && !(r.scope === 'read_only' && r.reviews?.length) ? `<article><h2>작업 요약</h2><p>${e(r.summary)}</p></article>` : ''}
    ${r.receipt ? `<article>${receipt(r.receipt)}</article>` : ''}
    ${
      r.trace?.length
        ? `<article>${section(
            '노드 진행 기록 · ' + r.trace.length,
            r.trace.map((t) => row(stamp(t.at), e(name(t.id)) + ' ' + pill(t.state))).join(''),
            r.state === 'running',
          )}</article>`
        : ''
    }
    ${candidates(r)}
    ${r.reviews?.length && r.scope === 'read_only' ? callout('모델의 검토 의견입니다. 실제 검사 결과와 구분해 확인하세요.') : ''}
    ${r.reviews?.map((v) => `<article><div class="row"><h3>${e(name(v.roleId))}</h3>${pill(v.verdict)}</div><p>${e(v.summary)}</p></article>`).join('') || ''}
    ${r.patch || r.review || r.check?.status !== 'unverified' ? `<article>${review(r)}</article>` : ''}
    ${roles(r)}
    <p class="meta">실행 ID · ${e(r.id)}</p>`
}
export function actions(r) {
  const buttons = []
  const add = (act, title, style, index) => {
    if (available(r, act)) buttons.push(btn(act, title, style, index))
  }
  add('cancel', '취소', 'danger')
  add('reject', '반려', 'danger')
  add('withdraw', '반려 철회', 'primary')
  add('proceed', '계속 진행', 'primary')
  add('answer', '질문에 답하기', 'primary')
  const question = r.roles?.findIndex((role) => role.questionId && role.retryable !== false)
  if (question >= 0 && r.profiles?.length && !buttons.length)
    add('retry', '답변 후 재실행', 'primary', question)
  if (r.tool) {
    add('decide', '거부', 'danger', 'deny')
    if (!r.tool.sensitive) add('decide', '한 번 허용', 'primary', 'allow_once')
  }
  if (!r.candidates?.length) add('prepare', '최종본 준비', 'primary')
  if (r.review && r.patch && r.review.generation === r.generation) add('approve', '승인 검토', 'primary')
  if (r.receipt?.actual.some((f) => f.restorable && !f.restored)) {
    add('undo', '되돌리기', 'primary')
    add('recover', '복구 검토', 'primary')
  }
  return buttons.length ? `<div class="actions">${buttons.join('')}</div>` : ''
}

function flowQuestions(f) {
  return `<h3>${e(f.name)} · v${e(f.version)}</h3>
    <p>${e(f.goal)}</p>
    ${row('프로젝트', e(f.project))}${row('모델', e(f.models.join(', ')))}
    ${f.scope ? row('실행 범위', f.scope === 'applicable' ? '승인 후 적용' : f.scope === 'read_only' ? '읽기 전용' : '제안만') : ''}
    ${f.files?.length ? section('전송할 파일과 테스트', '<ul>' + list([...f.files, ...(f.tests ?? [])]) + '</ul>') : ''}
    ${f.questions
      .map(
        (q, i) => `<label>${e(q.question)}
      ${
        q.choices?.length
          ? `<select name="q${i}" required><option value="">답변 선택</option>${q.choices
              .map((choice) => `<option value="${e(choice)}">${e(choice)}</option>`)
              .join('')}</select>`
          : textEntry('q' + i, 2048, true)
      }
    </label>`,
      )
      .join('')}
    ${confirm('게시한 워크플로우의 입력과 답변을 지정한 모델에 전달합니다.')}`
}
function describe(action, r, ref) {
  switch (action) {
    case 'bot-reply':
      return [
        '봇 질문에 답하기',
        `<h3>${e(ref.title)}</h3><p>${e(ref.question.text)}</p>
       ${
         ref.question.choiceOnly
           ? `<label>내 답변<select name="answer" required><option value="">답변을 선택하세요</option>${ref.question.choices.map((value) => `<option value="${e(value)}">${e(value)}</option>`).join('')}</select></label>`
           : `<div class="line">${ref.question.choices?.map((value, i) => `<button type="button" data-choice="${i}">${e(value)}</button>`).join('') || ''}</div>
       <label>내 답변${textEntry('answer', 2048, true)}</label>`
       }
       <p>10초 안에 철회할 수 있습니다. 이후 답변이 모델에 전달되거나 연결된 워크플로우가 실행될 수 있습니다.</p>`,
        '답변 전송',
      ]
    case 'bot-retract':
      return ['답변 철회', `<p>${e(ref.title)}</p>답변을 철회하고 질문을 다시 엽니다.`, '철회']
    case 'bot-toggle':
      return [
        ref.enabled ? '자동화 끄기' : '자동화 켜기',
        `<h3>${e(ref.name)}</h3>
      ${ref.enabled ? '이 규칙의 다음 회차부터 실행을 중지합니다.' : confirm('PC에서 승인한 범위로 이후 회차부터 자동 실행을 허용합니다.')}`,
        ref.enabled ? '끄기' : '켜기',
      ]
    case 'run':
      return ['워크플로우 실행', flowQuestions(ref), '실행 시작']
    case 'logout':
      return ['연결 해제', '다시 연결하려면 PC에서 새 QR을 만들어야 합니다.', '연결 해제']
    case 'proceed':
      return ['계속 진행', '현재까지 완료된 결과로 다음 단계를 진행합니다.', '진행']
    case 'cancel':
      return ['실행 취소', '진행 중인 작업을 중단합니다.', '실행 취소']
    case 'reject':
      return ['최종본 반려', '원본에 적용하지 않습니다. 10초 안에 철회할 수 있습니다.', '반려']
    case 'withdraw':
      return ['반려 철회', '반려를 철회하고 다시 검토합니다.', '철회']
    case 'decide':
      return ref === 'deny'
        ? ['요청 거부', toolInfo(r.tool), '거부']
        : [
            '한 번 허용',
            toolInfo(r.tool) +
              (r.patch ? section('전달할 코드', diff(r.patch), true) : '') +
              confirm('위 내용을 확인하고 이번 요청을 허용합니다.'),
            '한 번 허용',
          ]
    case 'answer':
      return [
        '질문에 답하기',
        `<label>${e(r.question)}${textEntry('answer', 8192, true)}</label>
         ${confirm('답변을 전달하고 작업을 이어갑니다.')}`,
        '답변 전송',
      ]
    case 'retry':
      return [
        e(name(ref.id)) + ' 재실행',
        `
       <label>모델<select name="profile" required><option value="">모델을 선택하세요</option>${r.profiles
         .filter((p) => r.recipe !== 'canvas' || (p.provider === ref.provider && p.model === ref.model))
         .map(
           (p) =>
             `<option value="${e(p.id)}" ${p.provider === ref.provider && p.model === ref.model ? 'selected' : ''}>${e(model(p))}</option>`,
         )
         .join('')}
       </select></label>
       <label>${e(ref.question || '추가 지시 (선택)')}${textEntry('memo', 4096, !!ref.questionId)}</label>
       <p>이전 결과는 보존됩니다. 리뷰와 관련 후속 작업도 다시 실행될 수 있습니다. 검증된 로컬 모델만 사용합니다. ${r.recipe === 'canvas' ? '게시한 버전의 모델과 설정으로 실행합니다.' : ''}</p>
       ${confirm('입력 자료와 줄 의견, 답변을 선택한 모델에 전달합니다.')}`,
        '재실행',
      ]
    case 'comment':
      return [
        '줄 의견',
        `<h3>${e(ref.path)}</h3>
       <label>${ref.side === 'old' ? '이전' : '변경'} ${e(ref.line)}번 줄${textEntry('text', 2048, true)}</label>
       <p>이 역할을 다시 실행할 때 전달합니다.</p>`,
        '의견 저장',
      ]
    case 'prepare':
      return [
        '최종본 준비',
        ref
          ? `<p>${e(name(ref.id))} 전체를 선택해 현재 작업 폴더와 비교합니다.</p>${checks(ref.check)}${diff(ref.patch)}`
          : '<p>제안을 현재 작업 폴더와 비교하고 최종본을 준비합니다.</p>',
        '최종본 준비',
      ]
    case 'approve':
      return [
        '원본에 적용',
        review(r) +
          check('postTest', '적용 후 테스트 다시 실행', 'checked') +
          confirm('최종 변경을 확인했고 PC의 원본 파일에 적용합니다.'),
        '백업 후 적용',
      ]
    case 'undo':
    case 'recover':
      return [
        action === 'undo' ? '되돌리기' : '복구',
        receipt(r.receipt) + confirm('현재 상태가 확인된 복원 대상만 되돌립니다.'),
        '확인한 파일 복원',
      ]
  }
}

export function sheet(action, r, ref) {
  const [title, body, ok] = describe(action, r, ref)
  const danger = ['cancel', 'logout', 'reject'].includes(action) || ref === 'deny'
  return `<form method="dialog" id="decision" autocomplete="off">
   <div class="row"><h2 id="sheet-title">${title}</h2>
     <button type="button" class="icon" data-nav="close" aria-label="닫기">${icon('close')}</button>
   </div>
   <div class="scroll">${body}</div>
   <p id="error" role="alert"></p>
   <button type="submit" class="${danger ? 'danger' : 'primary'}">${ok}</button>
 </form>`
}

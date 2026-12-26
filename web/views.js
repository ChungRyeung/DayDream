import { candidateGroups } from './graph.js'
import {activitySummary} from './usage-activity.js'
import { needsRulePlan } from './canvas-reply.js'
import { candidateLock, candidateAuthors } from './candidate-gate.js'
import { correctionHistory } from './corrections.js'
import {
  isPaid,
  e,
  button,
  ib,
  label,
  status,
  waiting,
  postNeedsReview,
  working,
  tone,
  tasks,
  icon,
  badge,
  compact,
  providers,
  providerName,
  logo,
  recipes,
  clock,
  stamp,
  roleName,
  tabLabels,
  shortcut,
  errorText,
  filename,
  count,
  size,
  chip,
  fold,
  json,
  kv,
  pathInfo,
  opt,
  checked,
} from './ui.js'

const btnFor = (act, text, key, glyph = '', css = 'tiny') =>
  button(act, text, glyph, css, `data-role="${e(key)}"`)
export const can = (r, k) => r.allowedActions?.includes(k)
const ms = (t) => (t == null ? '' : (Number(t) / 1000).toFixed(1) + '초')
const progress = (tests = []) =>
  tests.length
    ? count(tests.filter((t) => t.status === 'passed').length) + ' / ' + count(tests.length) + ' 통과'
    : '검사 결과 없음'
const changes = (patch) => {
  let add = 0,
    sub = 0
  for (const line of (patch || '').split('\n')) {
    if (line[0] === '+' && !line.startsWith('+++ ')) add++
    if (line[0] === '-' && !line.startsWith('--- ')) sub++
  }
  return `<span class="changes"><span>+${add}</span><span>−${sub}</span></span>`
}
export function rail(s) {
  const item = (act, title, glyph, on) => ib(act, title, glyph, `aria-pressed="${!!on}"`, on ? 'chosen' : '')
  return `<div class="logo" aria-label="DayDream">${logo}</div>
 <button type="button" class="icon" data-daydream-menu title="명령 팔레트 · Ctrl+K" aria-label="명령 팔레트 · Ctrl+K">${icon('search')}</button>
 <button type="button" class="icon" data-desk="workspace" title="작업 공간" aria-label="작업 공간">${icon('file')}</button>
 ${item('canvas', '워크플로우 캔버스', 'flow', false)}
 ${item('studio', '라이브 스튜디오', 'terminal', false)}
 <button type="button" class="icon" data-usage-dashboard title="사용량 대시보드" aria-label="사용량 대시보드">${icon('usage')}</button>
 <button type="button" class="icon" data-desk="board" title="프로젝트 결정·업무와 실행 이력" aria-label="프로젝트 결정·업무와 실행 이력">${icon('grid')}</button>
 <button type="button" class="icon" data-desk="guide" title="시작 안내" aria-label="시작 안내">${icon('list')}</button>
 ${item('list', '실행', 'chat', s.filter === 'all' && s.section !== 'pane')}
 ${item('inbox', '내 응답 필요', 'inbox', s.filter === 'inbox')}
 ${item('projects', '프로젝트', 'folder', false)}
 ${item('history', '기록', 'history', s.filter === 'history')}
 ${item('show-pane', s.run ? '상세 정보' : '역할 배정', 'panel', s.mobile && s.section === 'pane')}
 <div class="spacer"></div>
  ${ib('skills', '스킬 관리', 'layers')}
  ${ib('bots', '개인 봇', 'bot')}
  ${ib('remote', '휴대폰 연결', 'phone')}
 ${ib('connections', '모든 연결 상태', 'link')}
 ${ib('theme', s.light ? '어두운 테마' : '밝은 테마', s.light ? 'moon' : 'sun')}
  <button type="button" class="icon" data-dd-language title="English / 한국어" aria-label="English / 한국어">KO</button>
  <div class="pc" title="이 PC와 연결됨">${icon('monitor', 16)}</div>`
}
function runItem(r, selected, linked = []) {
  return `<button type="button" class="run-link ${r.id === selected ? 'current' : ''}" data-act="open" data-id="${r.id}" aria-current="${r.id === selected}" title="${e(r.input.goal)}">
 <span class="run-dot ${tone(status(r))}">${icon(waiting(r) ? 'inbox' : working(r) ? 'timer' : tone(status(r)) === 'ok' ? 'tick' : 'dot', 15)}</span>
 <span class="run-title">${r.sessionState==='archived'?'보관 · ':r.sessionState==='closed'?'닫힘 · ':''}${e(r.input.goal)}</span>
 <span class="run-meta">${label(status(r))}${linked.length?' · 봇 '+linked.length+'건':''} · ${clock(r.lastActivityAt || r.createdAt)}</span></button>`
}
const botTarget = q => `data-bot-id="${e(q.botId)}" data-item="${e(q.id)}" data-version="${e(q.version)}"`
function responseLinks(r, questions) {
  const rows = []
  const row = (recipient, id, expires, action, attempt, deadline='만료') => {
    rows.push(`<div class="row wrap"><b>${e(recipient)}</b>
      <span class="micro">요청 <code title="${e(id)}">${compact(id)}</code>
      ${attempt?' · 시도 <code title="'+e(attempt)+'">'+compact(attempt)+'</code>':''}
      ${expires?' · '+deadline+' '+clock(expires)+' '+stamp(expires):''}</span>${action}</div>`)
  }
  const target = (role,id) => `data-id="${e(r.id)}" data-role="${e(role)}" data-question="${e(id)}"`
  if (r.state === 'running' || r.state === 'stopped' || can(r,'retry') || can(r,'canvas_comment')) {
    for (const [role, x] of Object.entries(tasks(r))) {
      if (!x.questionId || (r.team && x.state !== 'question')) continue
      const live = r.team && r.state==='running' && !r.input.automation && !r.input.localInference
      const expired = x.questionExpiresAt && Date.parse(x.questionExpiresAt)<=Date.now()
      const go = live && !expired
        ? button('answer-live','답변 검토','chat','tiny primary',target(role,x.questionId)) : ''
      row(roleName(role)+' · '+providerName(x),x.questionId,x.questionExpiresAt,
        go+button('inbox-role',r.team?'담당자 열기':'질문 열기','next','tiny',target(role,x.questionId)),x.attemptId)
    }
  }
  if (r.state==='running') for (const [node,q] of Object.entries(r.team?.human??{})) {
    if (q.answer || Date.parse(q.expiresAt)<=Date.now()) continue
    row('캔버스 · '+node,q.questionId,q.expiresAt,
      button('inbox-node','질문 노드 열기','flow','tiny primary',target(node,q.questionId)),r.attemptId)
  }
  for (const q of questions ?? []) if (q.runId===r.id) {
    row(q.name+' · '+(q.hasQuestion?'봇 질문':'봇 업무')+' v'+q.version,q.id,q.deadline,
      button('bots','업무 열기','bot','tiny',botTarget(q)),null,'철회 기한')
  }
  if (!rows.length) return ''
  return `<section class="decision"><h3>연결된 요청 · ${rows.length}</h3>${rows.join('')}</section>`
}
const effectTitles={
  blocked:'정책으로 적용 차단',applied:'원본 반영 완료',undo:'선택한 변경 되돌림',
  recovery:'복구 처리 완료',needs_recovery:'복구 필요',aborted:'쓰기 전 중단',
}
export function effectTitle(item) {
  return Object.hasOwn(effectTitles,item.kind)?effectTitles[item.kind]:'파일 작업'
}
function effectPolicy(config) {
  if(config.invalid)return '<p class="bad">PC 적용 정책을 읽을 수 없습니다. 새 적용을 보류합니다. 복구와 Undo는 계속 사용할 수 있습니다.</p>'
  return '<p>적용할 경로 수 · '+(config.maxFiles?'최대 '+e(config.maxFiles)+'개':'추가 제한 없음')+
    ' · 보호 접미사 '+(config.protect?.length?config.protect.map(e).join(', '):'없음')+
    '</p><p class="meta">이동은 이전·새 경로를 각각 셉니다. 이 정책으로 Undo와 복구를 차단하지 않습니다.</p>'
}
export function lifecycleView(config) {
  return effectPolicy(config)+
    (config.unavailable?'<p>추가 기록을 읽을 수 없습니다. 실행 영수증을 확인하세요.</p>':
      '<p>PC 화면 알림 '+(config.notify?'켬':'끔')+' · 기록 대상 '+e((config.events||[]).map(key=>effectTitles[key]).join(', ')||'없음')+'</p>'+
      '<h3>최근 파일 작업</h3>'+
      ((config.items||[]).map(row=>`<article class="decision"><div class="row wrap">
      <b>${e(effectTitle(row))} · ${e(row.paths)}개 경로</b><time>${stamp(row.at)}</time></div>
      ${row.reason?'<p class="bad">'+e(errorText(row.reason))+'</p>':''}
      ${row.receiptId?kv('영수증',row.receiptId,true):''}
      ${button('effect-open','실행 '+compact(row.runId)+' 열기','next','tiny','data-id="'+e(row.runId)+'"')}</article>`)
      .join('') || '<p>아직 기록된 동작이 없습니다.</p>'))
}
export function aside(s) {
  const query = s.query.trim().toLowerCase()
  const linked = new Map()
  for (const q of s.questions ?? []) if (q.runId) {
    if (!linked.has(q.runId)) linked.set(q.runId, [])
    linked.get(q.runId).push(q)
  }
  const botMatches = q => [q.name,q.id,q.botId].join(' ').toLowerCase().includes(query)
  const runs = s.runs.filter((r) =>
    (s.filter==='history'||r.state==='recovery_required'||!['archived','deleted'].includes(r.sessionState))&&
    ([r.input.goal, r.input.dir, r.id, r.input.recipe].join(' ').toLowerCase().includes(query) ||
     linked.get(r.id)?.some(botMatches)),
  )
  const attention = r => waiting(r) || linked.has(r.id)
  const openIds = new Set(runs.filter(attention).map((r) => r.id))
  const latest = r => Math.max(Date.parse(r.lastActivityAt || r.createdAt),
    ...(linked.get(r.id)??[]).map(q => Date.parse(q.createdAt)))
  const inbox = runs
    .filter(attention)
    .concat(
      (s.questions ?? [])
        .filter(
          (q) => !openIds.has(q.runId) && botMatches(q),
        )
        .map((q) => ({ ...q, botQuestion: true })),
    )
    .sort(
      (a, b) =>
        Number(b.state === 'recovery_required') - Number(a.state === 'recovery_required') ||
        latest(b) - latest(a),
    )
  const groups = new Map()
  if (s.filter !== 'history') groups.set('내 응답 필요', inbox)
  if (s.filter === 'all')
    groups.set(
      '진행 중',
      runs.filter((r) => !attention(r) && working(r)),
    )
  if (s.filter !== 'inbox')
    for (const r of runs) {
      if (s.filter === 'all' && (attention(r) || working(r))) continue
      const dir = r.input.dir
      if (!groups.has(dir)) groups.set(dir, [])
      groups.get(dir).push(r)
    }
  let body = ''
  for (const [k, items] of groups) {
    if (!items.length) continue
    body += `<section><h3 title="${e(k)}">${e(filename(k))} <span>${items.length}</span></h3>${items
      .map((r) =>
        r.botQuestion
          ? `<button type="button" data-act="bots" ${botTarget(r)} class="run-link" title="업무 ${e(r.id)}">
  <span class="run-dot ask">${icon('bot', 15)}</span><span class="run-title">${e(r.name)}</span>
  <span class="run-meta">봇 응답 필요 · ${clock(r.createdAt)}</span></button>`
          : runItem(r, s.run?.id, linked.get(r.id)),
      )
      .join('')}</section>`
  }
  return `<header class="bar"><h1>${{ history: '기록', inbox: '내 응답 필요', all: '실행' }[s.filter]}</h1><span class="inline">${ib('search', '실행 찾기', 'search')}${ib('new', '새 실행', 'plus', '', 'solid')}</span></header>
 <div class="searchBox"${s.search ? '' : ' hidden'}><input id="search" aria-label="실행 찾기" placeholder="작업, 폴더, 실행 ID" value="${e(s.query)}"></div>
 <div class="scroll run-list" data-scroll="list">
 ${button('pc-files','파일 작업과 복구','folder','wide')}
 ${s.lifecycle?.enabled?button('lifecycle','PC 적용 정책과 기록','shield','wide'):''}
 ${s.pending?.length ? button('outbox', '미확인 요청 ' + s.pending.length + '건', 'history', 'wide ask') : ''}
 ${s.filter==='history'||s.backupNotice?.near||s.backupNotice?.over?
 button('backups','백업 보관 관리'+(s.backupNotice?.near?' · 알림 '+s.backupNotice.near+'건':'')+(s.backupNotice?.over?' · 용량 기준 도달':''),'history','wide'):''}
 ${s.filter !== 'all' ? button('list', '전체 실행', 'left', 'tiny plain') : ''}
 ${!s.run && s.filter === 'all' && !query ? `<button type="button" data-act="draft" class="draft-link">${icon('file')}새 실행<span>초안</span></button>` : ''}
 ${body || `<div class="empty">${icon('inbox', 24)}<p>${query ? '일치하는 실행이 없습니다.' : s.filter === 'inbox' ? '지금 응답할 작업이 없습니다.' : '새 작업을 시작하면 이곳에 실행 기록이 쌓입니다.'}</p>${button('new', '새 실행', 'plus', 'tiny')}</div>`}</div>
 <footer class="side-foot">${button('canvas', '캔버스', 'flow', 'tiny')}${button('connections', s.offline ? '연결 끊김' : '연결 상태', 'link', 'plain tiny')}</footer>`
}
const finding = (f) =>
  `<div class="finding"><b>${e(f.severity)} · ${e(f.path || '전체')}${f.line ? ' #' + e(f.line) : ''}</b><p>${e(f.evidence)}</p><span>${e(roleName(f.owner))} · ${e(f.request)}</span></div>`
function usageLine(u){
  if(!u)return '사용량 미보고'
  return [u.sent!=null?'전송 '+u.sent+'건':'',u.reserved?'예약 '+u.reserved+'건':'',
    u.unsent?'미전송 '+u.unsent+'건':'',u.pending?'응답 대기 '+u.pending+'건':'',
    u.unknown?'미보고 '+u.unknown+'건':'',
    u.input_tokens!=null?'입력 '+count(u.input_tokens)+' · 출력 '+count(u.output_tokens)+' · 캐시 '+count(u.cached_input_tokens):'',
  ].filter(Boolean).join(' · ')||'사용량 미보고'
}
function roleCard(s, key, x) {
  const r = s.run
  const expanded = s.role === key
  const node = r.input.graph?.nodes.find((n) => n.id === key)
  return `<article class="agent ${expanded ? 'selected' : ''}">
 <button type="button" data-act="role" data-role="${e(key)}" aria-pressed="${expanded}" class="agent-head">
 <span class="avatar ${e(key)}">${icon({ plan: 'list', test: 'check', review: 'shield', coverage: 'layers' }[x.nodeRole || key] || 'code')}</span>
 <span class="agent-title"><b>${e(node?.label ? node.label + ' · ' + key : roleName(key))}</b> <span>${e(providerName(x))}</span></span>
 ${badge(x.verdict || x.state)}</button>
 <div class="agent-body">${x.summary ? `<p class="prose">${e(x.summary)}</p>` : ''}
 ${x.question ? `<p class="ask prose">${e(x.question)}</p><p class="micro">질문 <code>${compact(x.questionId)}</code> · 만료 ${clock(x.questionExpiresAt)}</p>` : ''}
 ${x.questionId&&x.state==='question'&&r.state==='running'&&!r.input.automation&&!r.input.localInference?
   button('answer-live','이 역할에 답변하고 계속','chat','primary tiny',`data-role="${e(key)}"`):''}
 ${x.reason ? `<p class="${x.state === 'skipped' ? 'note' : 'bad'}">${e(errorText(x.reason))}</p>` : ''}
 ${x.findings?.map(finding).join('') || ''}
 <div class="inline wrap meta">${x.sourceAttempt ? '재사용 · ' : ''}${x.required === false ? '참고 의견 · ' : ''}${x.elapsedMs != null ? chip('timer', ms(x.elapsedMs)) : ''}
 ${!x.sourceAttempt&&(x.usage||x.attemptUsage?.sent||x.attemptUsage?.reserved||x.attemptUsage?.unsent||x.state==='completed')?chip('layers',usageLine(x.attemptUsage??x.usage)):''}
 ${x.roleUsage?.sent>x.attemptUsage?.sent?chip('layers','역할 누계 · '+usageLine(x.roleUsage)):''}
 ${x.patch ? changes(x.patch) : ''}</div>
 <div class="actions compact">${[0, 1, 2, 3, 4, 5].map((n) => shortcut(n, '', null, key)).join('')}
 ${can(r, 'retry') && r.input.team?.roles[key] ? btnFor('retry', x.questionId ? '답변하기' : '다시 실행', key, 'refresh', 'tiny plain') : ''}</div>
 </div></article>`
}
export function checkInfo(check) {
  if (!check) return ''
  const stages = {
    base: '기준 검사',
    red: '새 단언 실패 확인',
    green: '구현 후 통과 확인',
    regression: '전체 회귀 검사',
  }
  const report = (title, rows) =>
    rows?.length
      ? fold(
          title + ' · ' + progress(rows),
          rows
            .map(
              (x) =>
                `<div class="case"${x.status==='failed'&&title==='결과'?' data-failed-case tabindex="-1"':''}>${badge(x.status)}<span>${e(x.id)}${x.cause ? ` <code>${compact(x.cause)}</code>` : ''}</span></div>`,
            )
            .join(''),
          rows.some((x) => x.status === 'failed'),
        )
      : ''
  return `<div class="check"><div class="row wrap"><b>${progress(check.candidate)}</b>${badge(check.status)}</div>
 ${check.reason ? `<p class="note">${e(errorText(check.reason))}</p>` : ''}
 ${check.regressions?.length ? `<p class="bad">회귀 · ${e(check.regressions.join(', '))}</p>` : ''}
 ${check.fixed?.length ? `<p class="ok">해결 · ${e(check.fixed.join(', '))}</p>` : ''}
 ${check.redGreen?.length ? fold('실패 재현과 통과 검증 · Red → Green', check.redGreen.map((row, i) => `<div class="case">${badge(row.status)}<span>${i + 1}. ${e(stages[row.step] || row.step)}${row.reason ? ' · ' + e(errorText(row.reason)) : ''}${row.hash ? ' <code>' + compact(row.hash) + '</code>' : ''}</span></div>`).join(''), true) : ''}
 ${report('기준', check.base)}${report('결과', check.candidate)}</div>`
}
export const candidates = (r) => r.team?.candidates || []
export const activeCandidate = (s, key = s.role) => {
  const {run} = s, graph = run.input?.graph, cs = candidates(run)
  if(graph?.nodes.some(n=>n.kind==='Check'&&n.config.mode==='compete')) {
    const group = candidateGroups(graph).find(g=>g.ids.includes(key))
    if(group) return cs.find(c=>c.id===group.id)
  }
  return cs.find(c=>c.id===key ||
    (c.id==='C+T'&&['code','test'].includes(key)) ||
    (c.id==='combined'&&['code','test'].includes(tasks(run)[key]?.nodeRole))) ||
    cs.find(c=>c.id===run.team?.selected)
}
function candidateDetails(r,c) {
  const roles = candidateAuthors(r,c.id)
  const paths = [...new Set(c.groups?.flatMap(g=>g.paths)??[])]
  const tests = paths.filter(p=>r.input.tests?.includes(p))
  const skipped = c.check?.candidate?.filter(t=>t.status==='skipped').map(t=>t.id)??[]
  const ids = new Set(c.check?.candidate?.map(t=>t.id))
  const missing = c.check?.candidate && c.check.base?.filter(t=>!ids.has(t.id)).map(t=>t.id)
  const details = roles.map(x=>`<div class="row wrap">
    ${btnFor('role',roleName(x.id),x.id,'next','tiny plain')}
    <span class="micro">${e(providerName(x))} · ${x.sourceAttempt?'이전 시도 재사용':x.elapsedMs!=null?ms(x.elapsedMs):'시간 미보고'}</span>
    <span class="micro">${x.sourceAttempt?'추가 사용 없음':e(usageLine(x.attemptUsage??x.usage))}</span>
    ${x.reason?'<span class="bad">'+e(errorText(x.reason))+'</span>':''}</div>`).join('')
  return (c.usageTotal?kv('후보 작성 합계',usageLine(c.usageTotal)):'')+details +
    (paths.length ? fold('후보 변경 파일 · '+paths.length,paths.map(p=>'<p>'+e(p)+'</p>').join('')) : '') +
    (tests.length ? '<p class="ask">기존 테스트 경로 변경 · '+tests.map(e).join(' · ')+'</p>' : '') +
    (skipped.length ? fold('건너뛴 검사 · '+skipped.length,json(skipped)) : '') +
    (missing?.length ? fold('기준에서 누락된 검사 · '+missing.length,json(missing),true) : '')
}
function compare(s) {
  const r = s.run,
    cs = candidates(r)
  if (!cs.length) return ''
  const competing = r.input.graph?.nodes.some((n) => n.kind === 'Check' && n.config.mode === 'compete')
  return `<section><div class="row wrap"><h3>${r.team?.winner ? '첫 통과 후보 · ' + e(r.team.winner) : cs.length === 1 && !competing ? '통합 결과' : '후보 비교'}</h3><span class="micro">기준 <code>${compact(r.input.expectedHash)}</code></span></div>
 <div class="candidates">${cs
   .map(
     (
       c,
     ) => `<article class="candidate ${r.team.selected === c.id ? 'selected' : ''}"><div class="row wrap"><b>${e(roleName(c.id))}${r.team.selected === c.id ? ' · 선택됨' : ''}</b>${badge(c.state)}</div>
 ${c.patch ? changes(c.patch) : ''}${c.reason ? `<p class="bad">${e(errorText(c.reason))}</p>` : ''}
 ${candidateDetails(r,c)}
 ${c.check?.candidate?.some(x=>x.status==='failed') ? btnFor('first-error','첫 오류와 후보 변경 보기',c.id,'next'):''}
 ${checkInfo(c.check)}
 ${c.checkedAt ? `<p class="micro">검사 ${clock(c.checkedAt)}</p>` : ''}
 <div class="actions">${btnFor('candidate', '변경 보기', c.id, 'code')}
 ${candidateLock(r,c) ? '<span class="micro">잠금 · '+e(candidateLock(r,c))+'</span>' : can(r,'prepare') ? btnFor('prepare', '묶음 선택', c.id, 'layers', 'tiny primary') : ''}</div></article>`,
   )
   .join('')}</div></section>`
}
export function decision(r, canvas = false) {
  const list = []
  const id = r.team?.selected
  const manual=!!r.manualSelection && (r.state==='preparing'||r.state==='running' && r.phase?.startsWith('checking_')||
    r.state==='waiting_tool_approval' && ['candidate','final'].includes(r.tool?.stage))
  if (can(r,'selection-replan')) list.push(button('selection-replan','준비 중단 후 새 초안','refresh'))
  if (can(r,'selection-draft')) list.push(button('selection-draft','중단한 후보에서 새 초안 열기','refresh'))
  if (can(r, 'proceed')) list.push(button('proceed', '성공한 후보로 진행', 'next'))
  if (can(r, 'decide'))
    list.push(
      button(
        'decide',
        r.tool?.command?.[0]==='paid.node'?'유료 API 전송 검토':
          r.tool?.stage === 'review' ? '최종본 전달 검토' : '검사 내용 검토',
        'shield',
        'primary',
      ),
    )
  if (can(r, 'hook_decision')) list.push(button('hooks', '훅 실행 검토', 'shield', 'primary'))
  if (can(r, 'takeover')) list.push(button('takeover', '직접 편집 요청', 'folder'))
  if (can(r, 'handoff')) list.push(button('handoff', '편집 폴더와 제출', 'folder', 'primary'))
  if (can(r, 'approve'))
    list.push(button('approve', (id ? roleName(id) + ' ' : '') + '최종본 검토', 'check', 'primary'))
  if (can(r, 'reject')) list.push(button('reject', '반려', '', 'danger'))
  if (can(r, 'withdraw')) list.push(button('withdraw', '반려 철회', 'history', 'primary'))
  if (can(r, 'prepare') && (!r.team || candidates(r).some(c => !candidateLock(r,c))))
    list.push(button('prepare', '최종본 준비', 'layers'))
  if (can(r, 'undo')) list.push(button('undo', '되돌리기', 'history'))
  if (can(r, 'recover')) list.push(button('recover', '복구 검토', 'shield', 'danger'))
  if (can(r, 'receipt')) list.push(button('receipt', '영수증', 'file'))
  if ((!r.sessionState||r.sessionState==='open')&&!isPaid(r.route?.provider) && r.questionId && !r.team && r.state === 'stopped')
    list.push(button('answer', '질문에 답하기', 'chat', 'primary'))
  const pendingEdit = r.editLease?.status === 'requested' && r.state === 'running'
  if (!list.length && !r.reason && !pendingEdit && !manual) return ''
  return `<section class="decision" id="${canvas ? 'cv-decision' : 'decision-card'}" tabindex="-1"><div class="row wrap"><h3>${label(status(r))}</h3>${r.rejection?.status === 'pending' ? `<time class="countdown" data-deadline="${e(r.rejection.deadline)}"></time>` : ''}</div>
 ${pendingEdit ? '<p>모델의 작업이 끝나면 PC 전용 편집 사본을 엽니다. 아직 쓰기 권한은 넘어오지 않았습니다.</p>' : ''}
 ${manual?`<p class="note">직접 선택한 후보 · ${e(r.manualSelection.candidate)}</p>
   <p>선택한 후보의 검사와 검토만 다시 열었습니다. 담당자 재배정은 새 초안에서 지시를 수정한 뒤 진행하세요.</p>
   ${!can(r,'selection-replan')?'<p class="note">현재 실행의 권한, 편집 상태 또는 파일·예산 설정 때문에 자동으로 초안을 열 수 없습니다.</p>':''}`:''}
 ${r.reason ? `<p class="bad">${e(errorText(r.reason))}</p>` : ''}
 ${r.tool && can(r, 'decide') ? `<p>${r.tool.command[0]==='paid.node'?'유료 API 호출 · PC에서 본문과 비용을 확인하세요.':r.tool.stage === 'review' ? '저장본 변경을 포함해 리뷰 담당에게 전달합니다.' : (r.tool.sensitive ? '테스트 또는 설정 변경을 검토하세요. ' : '') + (r.tool.stage === 'final' ? '최종본' : '후보') + ' 검사'} · 요청 <code>${compact(r.tool.id)}</code> · 만료 ${stamp(r.tool.expiresAt)}</p>` : ''}
 ${can(r, 'hook_decision') ? `<p>요청 <code>${compact(r.hookRequest.id)}</code> · 만료 ${stamp(r.hookRequest.expiresAt)}</p>` : ''}
 ${r.review && r.state === 'waiting_approval' ? `<p>${e(r.review.changed.length)}개 파일 · ${r.review.oursDiffersFromBase ? '저장본 변경 포함' : '기준과 저장본 일치'} · 승인 만료 ${stamp(r.review.expiresAt)}</p>` : ''}
 ${r.postTest === 'running' ? '<p role="status">원본 반영 완료 · 격리 사본에서 적용 후 검사 중입니다.</p>' : ''}
 ${r.state==='applied'&&r.changedAfterApply?`<p class="ask">적용 후 원본 변경 감지 · ${stamp(r.changedAfterApply.at)} · ${e(r.changedAfterApply.paths.join(' · '))}<br>기존 적용 영수증은 유지됩니다. Undo 전에 최신 파일을 확인하세요.</p>`:''}
 ${postNeedsReview(r) ? `<p class="bad">원본은 반영됐지만 ${r.postTest === 'failed' ? '적용 후 검사에 실패했습니다.' : '적용 후 검사 통과를 확인하지 못했습니다.'} 영수증을 확인한 뒤 되돌릴 수 있습니다.</p>` : ''}
 <div class="actions">${list.join('')}</div></section>`
}
function flow(s) {
  const r = s.run
  const roles = Object.entries(tasks(r))
  const stage = (name, rows) =>
    rows.length
      ? `<div class="stage"><span class="micro">${e(name)}</span><div class="node-row">${rows.map(([k, x]) => `<button type="button" data-act="role" data-role="${e(k)}" class="node ${k === s.role ? 'selected' : ''}"><b>${e(roleName(k))}</b><span>${e(providerName(x))}</span>${badge(x.verdict || x.state)}</button>`).join('')}</div></div>`
      : ''
  const host = (title, state) =>
    `<div class="stage"><div class="host-node">${icon('monitor')} ${e(title)} ${badge(state)}</div></div>`
  if (r.input.graph)
    return `<section class="flow">
  <div class="row wrap"><h3>${e(r.input.graph.name)}</h3>${button('canvas-run', '실행 배선 보기', 'flow', 'tiny')}</div>
  ${r.input.rerun ? `<p class="note">${button('open','기준 실행 '+compact(r.input.rerun.parentId),'link','tiny','data-id="'+e(r.input.rerun.parentId)+'"')} · ${r.input.rerun.intent==='replace'?'대체 실행':r.input.rerun.intent==='compare'?'독립 비교':'부분 재실행'} · 시작점 ${e(r.input.rerun.from.join(', '))}</p>` : ''}
  ${r.supersededBy?'<p class="ask">이전 검토 종료 · '+button('open','대체 실행 '+compact(r.supersededBy),'link','tiny','data-id="'+e(r.supersededBy)+'"')+'</p>':''}
  ${r.state==='running'?Object.entries(r.team?.human??{}).filter(([,q])=>!q.answer&&Date.parse(q.expiresAt)>Date.now()).map(([id,q])=>`<article class="card"><p class="ask">${e(r.input.graph.nodes.find(n=>n.id===id)?.config.question)}</p><div class="row wrap">${clock(q.expiresAt)}까지 ${button('canvas-run','실행 배선에서 답변','flow','primary tiny')}</div></article>`).join(''):''}
  ${stage('에이전트', roles)}
  ${fold('실행 단계', (r.trace || []).map((t) => `<div class="row"><span>${stamp(t.at)} · ${e(t.id)}</span>${badge(t.state)}</div>`).join(''), true)}
 </section>`
  const read = r.input.scope === 'read_only'
  return `<section class="flow"><p class="note">고정 흐름 · 담당 노드를 선택하면 상세 정보를 볼 수 있습니다.</p>
 ${r.parentId?button('open','기준 실행 '+compact(r.parentId),'link','tiny','data-id="'+e(r.parentId)+'"'):''}
 ${r.supersededBy?button('open','대체 실행 '+compact(r.supersededBy),'link','tiny','data-id="'+e(r.supersededBy)+'"'):''}
 ${needsRulePlan(r)?'<p>공통 지시와 수신자를 유지하는 재시도는 해당 역할에서 검토합니다. 지시나 수신자를 바꾸려면 새 초안을 여세요.</p>'+button('rule-plan','지시 검토 후 캔버스 초안 열기','refresh','tiny'):''}
 ${stage(
   '계획',
   roles.filter(([k]) => k === 'plan'),
 )}
 ${stage(
   '작업',
   roles.filter(([k]) => !['plan', 'review', 'coverage', 'synthesis'].includes(k)),
 )}
 ${!read ? host('수정안 수집 · 로컬 검사', r.check.status) : ''}
 ${stage(
   '독립 검토',
   roles.filter(([k]) => ['review', 'coverage'].includes(k)),
 )}
 ${stage(
   '종합',
   roles.filter(([k]) => k === 'synthesis'),
 )}
 ${host(read ? '검토 보고서' : r.input.scope === 'applicable' ? '승인과 적용' : '제안 기록', status(r))}</section>`
}
function runFooter(s) {
  const r = s.run
  if(r.sessionState&&r.sessionState!=='open')
    return `<footer class="bottom"><div class="row wrap"><span class="detail">${r.sessionState==='deleted'?'삭제된 대화입니다.':'닫거나 보관한 대화입니다. 컨텍스트에서 다시 열 수 있습니다.'}</span>${button('new','새 실행','plus','tiny')}</div></footer>`
  if (isPaid(r.route?.provider))
    return `<footer class="bottom"><div class="row wrap"><span class="detail">별도 과금 · 단일 요청입니다. 추가 요청은 새 실행에서 검토하세요.</span>${button('new', '새 실행', 'plus', 'tiny')}</div></footer>`
  if (!r.team && r.delivery === 'unknown')
    return `<footer class="bottom"><div class="row wrap"><span class="ask">이전 요청의 전달 여부를 확인할 수 없습니다. 요청 키와 제공자 기록을 대조하세요.</span>${button('new', '별도 실행', 'plus', 'tiny')}</div></footer>`
  const canTeam = r.team && can(r, 'retry') && r.input.team?.roles[s.role]
  const question = r.questionId && r.state === 'stopped'
  const normal =
    !r.team &&
    r.hostSessionId &&
    !r.collected &&
    ([
      'waiting_approval',
      'review_blocked',
      'proposal_ready',
      'applied',
      'undone',
      'partially_undone',
      'recovered_with_changes',
      'rejected',
      'cancelled',
      'failed',
    ].includes(r.state) ||
      question)
  const readyToSend =
    !r.team &&
    !r.input.localInference &&
    !r.input.automation &&
    !r.paused &&
    r.route?.provider !== 'manual' &&
    !r.editLease &&
    r.hostSessionId &&
    r.state === 'running' &&
    ['dispatching', 'accepted'].includes(r.delivery)
  const key = s.role
  const target = tasks(r)[key]
  const next=readyToSend && !r.input.nativeCodex
  const revise = can(r,'revise_turn')
  const steer=readyToSend && r.input.nativeCodex && r.delivery==='accepted' && (r.steering?.length??0)<8 && !r.steering?.some(x=>x.status!=='accepted')
  const note = revise?'검사 중인 수정안을 바탕으로 지시 변경':steer?'진행 중인 Codex 턴에 지시 추가':canTeam
    ? '이 담당자에게 새 지시 또는 줄 메모 전달'
    : question
      ? '질문에 답변'
      : next
        ? '다음 턴에 추가할 지시'
        : '이어서 작업할 내용'
  const token = `${r.id}/${key}`
  return `<footer class="bottom">
 ${
   r.steering?.length?`<p class="note" role="status">현재 턴 지시 · ${r.steering.map(x=>({sending:'전송 중',accepted:'수신 확인',unknown:'전달 미확인'})[x.status]).join(' · ')}</p>`:''
 }
 ${
   canTeam || normal || next || steer || revise
     ? `<div class="composer"><textarea rows="2" id="follow" data-token="${e(token)}" maxlength="${steer?2048:canTeam ? 4096 : 8192}" placeholder="${note}" aria-label="${note}">${e(s.drafts.get(token))}</textarea>
 <div class="row wrap"><span class="detail">${chip('link', roleName(key) + ' · ' + providerName(target))}</span>
 ${normal && !r.input.nativeCodex && r.route?.provider !== 'manual' ? btnFor('source-turn', s.drafts.get(token + '/source') ? '첨부 · ' + e(s.drafts.get(token + '/source').slice(0, 8)) : '이전 지시 첨부', key, 'link') : ''}
 ${normal&&['ollama','lmstudio'].includes(r.route?.provider)?btnFor('line-read','읽을 줄 지정',key,'file'):''}
 <div class="inline">${ib('new', '새 실행 시작', 'plus')}${btnFor(steer?'steer':canTeam ? 'retry' : next ? 'next-turn' : 'message', revise?'지시 변경 검토':steer?'현재 턴에 전달':canTeam ? '재실행 검토' : next ? '다음 턴 예약' : '전송 검토', key, 'send', 'primary tiny')}</div></div></div>`
     : `<div class="row wrap">${badge(status(r))}${button('new', '새 실행', 'plus', 'tiny')}</div>`
 }
 </footer>`
}
function usageSummary(run) {
  const t = run.team,
    u = t.usage
  const calls=t.usageTotal?t.usageTotal.sent-t.usageTotal.pending:t.calls
  const missing = (u.cacheUnknown || 0) + u.unknown
  const tokens =
    calls > u.unknown
      ? [
          count(u.input) + ' 입력',
          count(u.output) + ' 출력',
          missing >= calls ? '캐시 미보고' : count(u.cached) + ' 캐시',
        ].join(' · ')
      : '토큰 미보고'
  const sections = [
    tokens,
    u.unknown ? '사용량 미보고 ' + u.unknown + '건' : '',
    missing > 0 && missing < calls ? '캐시 미보고 ' + missing + '건' : '',
    t.usageTotal?'전송 '+t.usageTotal.sent+' · 응답 대기 '+t.usageTotal.pending+' · 예약 '+t.usageTotal.reserved+' · 미전송 '+t.usageTotal.unsent:'',
    activitySummary(t.usageTotal?.activity),
    run.input.localOnly ? '로컬 전용 · API 비용 없음' : '계정 비용 미확인',
  ]
  return (
    '<div class="usage">' +
    sections
      .filter(Boolean)
      .map((x) => '<span>' + e(x) + '</span>')
      .join('') +
    '</div>'
  )
}
export function focus(s) {
  const r = s.run,
    team = r.team
  const pending = decision(r)
  return `<header class="bar focus-bar"><div class="inline"><span class="small-menu">${ib('list', '실행 목록', 'list')}</span><h1 title="${e(r.input.goal)}">${e(filename(r.input.dir))}</h1></div>
 <div class="inline"><div class="segments">${['집중', '흐름', '분할'].map((x, n) => button('mode', x, '', s.mode === n ? 'chosen' : '', `data-mode="${n}" aria-pressed="${s.mode === n}"`)).join('')}</div>
 ${ib('pane', '상세 정보 열기 또는 닫기', 'panel')}</div></header>
 <div class="scroll thread" data-scroll="thread/${r.id}/${s.mode}"><div class="page">
 <div class="row wrap"><span class="micro">${e(r.input.graph ? '캔버스' : recipes[r.input.recipe])} · ${clock(r.createdAt)}</span><div class="inline">
 ${button('studio', r.input.graph && team ? '캔버스 · CLI 분할' : '라이브 스튜디오', 'terminal', 'tiny')}
 ${r.input.graph ? button('canvas-run', '실행 배선', 'flow', 'tiny') : button('canvas', '캔버스', 'flow', 'tiny')}
 ${!team && r.state === 'running' && !r.paused ? ib('pause', '새 작업 배정 일시정지', 'pause') : ''}
 ${can(r, 'resume') && r.state === 'paused' ? button('resume', '재개', 'play', 'tiny') : ''}
 ${can(r, 'cancel') ? button('cancel', '중지', 'stop', 'tiny') : ''}</div></div>
 <h2 class="goal">${e(r.input.goal)}</h2>
 ${responseLinks(r,s.questions)}
 ${team?'<div id="focus-swarm"></div>':''}
 ${s.lifecycle?.enabled && r.state==='waiting_approval'?fold('이 PC의 적용 정책',effectPolicy(s.lifecycle),true):''}
 <div class="inline wrap meta"><span role="status">${badge(status(r))}</span>${chip('branch', r.workspace?.branch || r.input.base)}${chip('file', r.input.files.length + '개 코드 · ' + r.input.tests.length + '개 검사')}${r.input.localOnly ? chip('lock', '로컬 전용') : ''}${pending ? button('to-decision', '결정으로 이동', 'down', 'tiny') : ''}</div>
 ${s.mode !== 0 ? flow(s) : ''}
 ${
   s.mode !== 1
     ? `<section><div class="row wrap"><h3>담당과 실행</h3>${team ? `<span class="micro">배정 ${e(team.calls)} / ${e(team.maxCalls)}</span>` : ''}</div>
 <div class="agent-list">${Object.entries(tasks(r))
   .filter(([k]) => s.mode !== 2 || k === s.role)
   .map(([k, x]) => roleCard(s, k, x))
   .join('')}</div></section>
 ${team ? compare(s) : r.patchHash ? checkInfo(r.check) : ''}
 ${team?.reviews?.length ? `<section><h3>검토 근거</h3>${team.reviews.map((v) => fold(roleName(v.roleId) + ' · ' + (v.required ? '필수' : '참고') + ' · ' + label(v.verdict), `<p>${e(v.summary || v.reason)}</p>${(v.findings || []).map(finding).join('')}${kv('검토 대상', v.targetHash, true)}`, v.verdict !== 'approved')).join('')}</section>` : ''}
  ${can(r,'canvas_comment')&&(team.comments.some(c=>!c.stale&&!c.resolvedAt)||team.reviews.some(v=>v.verdict==='changes_requested'))?button('corrections','작성자별 수정 요청','refresh','primary'):''}
  ${correctionHistory(r)}
  ${team ? usageSummary(r) : ''}`
     : ''
 }
 ${r.watchedChanges ? '<p class="ask">실행 중 원본 변경이 감지됐습니다. 최종 차이를 확인하세요.</p>' : ''}
 ${pending}</div></div>${runFooter(s)}`
}

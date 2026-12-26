import { badge, button, clock, compact, count, e, errorText, fold, isPaid, kv, label, providerName, size, stamp } from './ui.js'
import { find, kindsKO, nodeId, rolesKO, title } from './canvas-model.js'
import { mayAnswer, mayRerun } from './canvas-advanced.js'
import {needsRulePlan} from './canvas-reply.js'
import { patchScope } from './patch-routing.js'

const oneLine = (value, max = 160) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? text.slice(0, max) + '…' : text
}
const seconds = ms => Number.isFinite(ms) ? (ms / 1000).toFixed(1) + '초' : ''
const action = (run, cv, text, id = '', icon = '') => button('cv', text, icon, 'tiny',
  `data-cv="${cv}" data-id="${e(id)}" data-checkpoint="${e(run.id)}"${cv === 'rerun' || cv === 'answer' ? ' data-revision="' + e(run.stateVersion) + '"' : ''}`)
const jump = (run, node) => action(run, 'checkpoint-node', title(node), node.id)
const names = (g, refs) => [...new Set(refs.map(nodeId))].map(id => find(g, id)).filter(Boolean)
const incoming = (g, id) => names(g, g.edges.filter(edge => nodeId(edge.to) === id).map(edge => edge.from))
const outgoing = (g, id) => names(g, g.edges.filter(edge => nodeId(edge.from) === id).map(edge => edge.to))
const tokenLine = x => {
  if (x.sourceAttempt) return '이전 시도 재사용'
  if (!x.startedAt && !x.usage) return ''
  const u = x.attemptUsage??x.usage
  if (u?.input_tokens==null) return u?.unsent?'미전송':u?.reserved?'전송 전 예약':'토큰 미보고'
  return '입력 ' + count(u.input_tokens) + ' · 출력 ' + count(u.output_tokens) + ' · 캐시 ' + count(u.cached_input_tokens)
}
const brief = x => [x.reason && errorText(x.reason), x.question, x.summary, x.findings?.length && '의견 ' + x.findings.length + '건'].filter(Boolean).join(' · ')
function hostResult(r, node, last) {
  switch (node.kind) {
    case 'Workspace': return '입력 ' + r.input.files.length + '개 · 검사 전용 ' + (r.input.tests?.length ?? 0) + '개'
    case 'Input': return r.input.goal
    case 'Settings': return '기억 ' + (node.config.memoryIds?.length ?? 0) + ' · 스킬 ' + (node.config.skills?.length ?? 0) + ' · 훅 ' + (node.config.hooks?.length ?? 0)
    case 'Check': return (r.team?.candidates ?? []).map(c => c.id + ' · ' + (c.check?.status || c.state)).join(' / ') || last?.detail
    case 'Human': return r.team?.human?.[node.id]?.answer ?? r.input.answers?.[node.id] ?? node.config.question
    case 'Apply': return r.receiptState || last?.detail
    default: return last?.detail
  }
}
function attempt(x) {
  return `<li>${stamp(x.startedAt)} · ${label(x.verdict || x.state)} · <code>${compact(x.attemptId)}</code>
    <div>${e([providerName(x), seconds(x.elapsedMs), tokenLine(x)].filter(Boolean).join(' · '))}</div>
    ${x.sourceAttempt ? kv('이전 시도', x.sourceAttempt, true) : ''}
    ${brief(x) ? '<p>' + e(oneLine(brief(x))) + '</p>' : ''}</li>`
}
function nodeCard(run, node, steps) {
  const g = run.input.graph
  const x = run.team?.roles?.[node.id]
  const previous = (run.team?.attempts || []).filter(a => a.id === node.id && a.attemptId !== x?.attemptId)
  const last = steps.at(-1)
  const state = x?.verdict || x?.state || last?.state
  const summary = x ? brief(x) : hostResult(run, node, last)
  const before = incoming(g, node.id)
  const after = outgoing(g, node.id)
  const origin = run.input.rerun?.from?.includes(node.id)
  const byline = [last?.at ? stamp(last.at) : '', kindsKO[node.kind], rolesKO[x?.nodeRole], x && providerName(x), x && !x.sourceAttempt && seconds(x.elapsedMs)].filter(Boolean)
  const hash = x?.patchHash || x?.targetHash || last?.hash
  return `<li class="dd-checkpoint-card">
    <div class="row wrap"><b>${e(title(node))}</b>${state ? badge(state) : '<span class="note">기록 없음</span>'}</div>
    <small>${e(byline.join(' · '))}</small>
    ${origin ? '<strong>부분 재실행 시작점</strong>' : ''}
    ${x?.sourceAttempt ? '<strong>재사용 · 원본 시도 <code>' + compact(x.sourceAttempt) + '</code></strong>' : ''}
    ${summary ? '<p>' + e(oneLine(summary)) + '</p>' : ''}
    ${x && !x.sourceAttempt ? '<div>' + e(tokenLine(x)) + '</div>' : ''}
    ${hash ? '<small>결과 또는 대상 지문 <code>' + compact(hash) + '</code></small>' : ''}
    ${previous.length ? fold('이전 시도 ' + previous.length + '건', '<ol>' + previous.map(attempt).join('') + '</ol>') : ''}
    ${before.length || after.length ? fold('선행 ' + before.length + ' · 후속 ' + after.length + '개',
      (before.length ? '<div class="actions">선행 ' + before.map(n => jump(run,n)).join('') + '</div>' : '') +
      (after.length ? '<div class="actions">후속 ' + after.map(n => jump(run,n)).join('') + '</div>' : '')) : ''}
    <div class="actions">
      ${action(run, 'checkpoint-node', '노드 보기', node.id)}
      ${x ? action(run, 'checkpoint-context', '컨텍스트', node.id) : ''}
      ${node.kind === 'Settings' ? action(run, 'fork', '설정 복사해 편집', node.id, 'branch') : ''}
      ${mayAnswer(run, x) ? action(run, 'answer', '질문 답변', node.id, 'send') : ''}
      ${mayRerun(run) ? action(run, 'rerun', '여기부터 검토', node.id, 'refresh') : ''}
      ${needsRulePlan(run)?action(run,'rule-plan','지시 재계획',node.id,'refresh'):''}
    </div></li>`
}

// Render recorded facts only. A replay plan, including every invalidation decision,
// is still calculated on the daemon immediately before any new run.
export function checkpointBoard(run) {
  const graph = run.input.graph, team = run.team
  const groups = new Map(graph.nodes.map(n => [n.id, []]))
  for (const event of run.trace ?? []) groups.get(event.id)?.push(event)
  const first = id => groups.get(id)[0]?.at || team?.roles?.[id]?.startedAt || '~'
  const rows = [...graph.nodes].sort((a,b) => first(a.id) < first(b.id) ? -1 : first(a.id) > first(b.id) ? 1 : 0)
  const reused = rows.filter(n => team?.roles?.[n.id]?.sourceAttempt).length
  const u = team?.usage
  const settled=team?.usageTotal?team.usageTotal.sent-team.usageTotal.pending:team?.calls
  const usage = u && settled > u.unknown
    ? '입력 ' + count(u.input) + ' · 출력 ' + count(u.output) + (u.unknown + (u.cacheUnknown || 0) < settled ? ' · 캐시 ' + count(u.cached) : '')
    : '토큰 미보고'
  return `<div class="row wrap">${badge(run.state)} <code>${compact(run.id)}</code>${action(run, 'checkpoints', '최신 기록', '', 'refresh')}</div>
    ${team ? kv('모델 호출',(team.usageTotal?'전송 '+team.usageTotal.sent+' · 미전송 '+team.usageTotal.unsent+' · ':'')+'배정 '+team.calls+' / '+team.maxCalls+' · 현재 재사용 노드 '+reused+'개') : ''}
    ${u ? kv('보고된 토큰', usage) : ''}
    ${u?.unknown || u?.cacheUnknown ? '<p class="note">사용량 미보고 ' + count(u.unknown) + '회 · 캐시만 미보고 ' + count(u.cacheUnknown ?? 0) + '회</p>' : ''}
    ${run.input.rerun ? kv('기준 실행', run.input.rerun.parentId, true) : ''}
    <p class="note">첫 기록 순서입니다. 재시도는 해당 노드에서 펼치세요. 재실행 범위와 재사용 가능 여부는 새 실행을 검토할 때 결정됩니다.</p>
    <ol class="dd-checkpoint-list">${rows.map(node => nodeCard(run, node, groups.get(node.id))).join('')}</ol>`
}

export function nodeContext(r, id, ctx) {
  const g = r.input.graph
  if (!g) return ''
  const x = r.team?.roles?.[id]
  const proof = ctx.team?.roles?.[id]
  const from = incoming(g, id)
  const settings = from.filter(n => n.kind === 'Settings')
  const open = (text, cv, node) => button('canvas-checkpoints', text, '', 'tiny',
    `data-cv="${cv}" data-id="${e(node)}" data-checkpoint="${e(r.id)}"`)
  const memories = x?.memories ?? []
  return `<h3>노드 체크포인트</h3>
    <div class="actions">${open('전체 실행 기록', 'checkpoints', id)}${find(g,id) ? open('노드 보기', 'checkpoint-node', id) : ''}</div>
    ${x?.sourceAttempt ? kv('재사용한 시도', x.sourceAttempt, true) : ''}
    ${patchScope(g, id, r)}
    ${from.length ? kv('선행 연결', from.map(title).join(', ')) : ''}
    ${x?.context ? fold('공유된 맥락', '<p class="dd-context-text">' + e(x.context) + '</p>') : ''}
    ${memories.length ? fold('연결된 기억 ' + memories.length + '개', memories.map(m => '<p class="dd-context-text">' + e(m.text) + '</p>' + kv('근거',m.source) + kv('기한',clock(m.expiresAt))).join('')) : ''}
    ${proof?.readOnly?.length ? fold('읽기 전용 ' + proof.readOnly.length + '개', '<ul>' + proof.readOnly.map(path => '<li>' + e(path) + '</li>').join('') + '</ul>') : ''}
    ${settings.length ? '<p class="note">기존 실행은 유지하고 설정을 초안에서 편집합니다.</p><div class="actions">' + settings.map(n => open(title(n) + ' 복사해 편집','fork',n.id)).join('') + '</div>' : ''}`
}

function lifecycle(mem) {
  const state=mem.status||'open'
  const labels={open:'사용 중',closed:'닫힘',archived:'보관됨',deleted:'대화 삭제됨'}
  const action=(name,title,css='tiny')=>button('session-state',title,'',css,`data-change="${name}"`)
  const status=kv('세션 상태',labels[state])
  if(state==='deleted')return status+'<p>대화와 복원 지점은 삭제됐습니다. 적용·복구와 사용량 기록은 유지합니다.</p>'
  if(!mem.canManage)return status+'<p class="note">진행 중인 요청이나 승인·복구 대기가 끝나면 세션을 관리할 수 있습니다.</p>'
  const links=mem.dependents||[]
  return status+`<div class="actions">
    ${state==='open'?action('close','세션 닫기'):action('reopen','다시 열기')}
    ${state!=='archived'?action('archive','기록에 보관'):links.length?'':action('delete','대화 삭제','tiny danger')}
  </div>${links.length?fold('삭제 전 확인할 연결 실행 '+links.length+'건',
    links.map(id=>button('open-context',compact(id),'link','tiny',`data-id="${e(id)}"`)).join('')+
    '<p>이 세션을 참조하는 분기가 남아 있어 대화 삭제를 보류합니다.</p>'):''}`
}
export function sessionHistory(s, r, ctx) {
  const mem = ctx.memory, plan = ctx.context
  if (!mem || !r.hostSessionId) return ''
  const turns = mem.turns ?? []
  const byRun = new Map(s.runs.filter(run => run.hostSessionId === r.hostSessionId).map(run => [run.id, run]))
  const recent = new Set(plan?.history?.recent ?? [])
  const digest = new Set(plan?.history?.digest?.refs ?? [])
  const excluded = new Set(mem.excluded ?? [])
  const source = s.drafts.get(r.id + '/single/source')
  const branches=mem.branches ?? []
  const impact=branches.length ? fold('이 자료에 연결된 분기 '+mem.branchCount+'개',
    '<p class="note">분기별 마지막 관련 실행입니다. 이미 전달한 자료는 외부에서 삭제되지 않습니다. 표시 범위는 최대 32개입니다.</p>'+
    '<ol class="dd-checkpoint-list">'+branches.map(item=>
      `<li class="dd-checkpoint-card"><b>${e(providerName(item))}</b>
        ${kv('전송 기록',item.delivery?label(item.delivery):'미확인')}
        ${item.restricted?'<strong>자료 회수 또는 만료로 재사용 제한</strong>':''}
        <div class="actions">${button('open-context','실행 '+compact(item.runId),'link','tiny',`data-id="${e(item.runId)}"`)}</div></li>`
    ).join('')+'</ol>',branches.some(b=>b.restricted)) : ''
  const restriction=mem.restriction ? '<p class="ask">'+(mem.needsSanitizedStart?
    '자료가 제외되거나 만료되었습니다. 다음 지시를 검토할 때 이전 대화와 수정안을 빼고 허용된 파일만 다시 읽습니다. 파일 구성이 바뀌었다면 새 작업을 시작하세요.':
    '이전 자료를 다시 사용할 수 없습니다. 원본 세션의 권한과 복원 지점, 스킬 연결을 확인하고 필요하면 새 작업을 시작하세요.')+'</p>' : ''
  const allow = (!mem.status||mem.status==='open') && mem.head === r.id && !r.input.nativeCodex && !r.collected && !r.team &&
    !isPaid(r.route?.provider) && r.route?.provider !== 'manual' && r.delivery !== 'unknown' &&
    (r.allowedActions?.includes('revise_turn') || ['waiting_approval','review_blocked','proposal_ready','applied','undone','partially_undone','recovered_with_changes','rejected','cancelled','failed'].includes(r.state) ||
      (r.state === 'stopped' && r.questionId))
  const entries = turns.slice(-96).reverse().map(t => {
    const run = byRun.get(t.runId)
    const current = t.runId === r.id
    const revoked = excluded.has(t.runId) || (mem.sanitizedAt && t.sequence<mem.sanitizedAt) ||
      (excluded.has('history') && !mem.sanitizedAt && t.attachable!==true)
    const kinds = [current && '현재 보기', t.runId === mem.head && '최신', t.runId === plan?.sourceTurn && '원문 첨부',
      recent.has(t.runId) && '최근 대화', digest.has(t.runId) && '요약에 포함', t.runId === plan?.candidateSource && '수정안 출처',
      revoked && '제외 지정', t.runId === source && '초안에 첨부'].filter(Boolean)
    const attr = `data-id="${e(t.runId)}"`
    return `<li class="dd-checkpoint-card">
      <div class="row wrap"><b>${e(t.sequence)}번째 턴 · <code>${compact(t.runId)}</code></b>${badge(t.state)}</div>
      ${t.instructionVersion ? '<small>지시 v'+e(t.instructionVersion)+(t.submissionSequence?' · 추가 지시 접수 #'+e(t.submissionSequence):'')+'</small>' : ''}
      ${t.supersededBy ? '<small>이전 검사와 승인 만료</small>'+button('open-context','대체 실행 '+compact(t.supersededBy),'link','tiny',`data-id="${e(t.supersededBy)}"`) : ''}
      ${kinds.length ? '<small>' + e(kinds.join(' · ')) + '</small>' : ''}
      ${run && !revoked ? '<p>' + e(oneLine(run.input.goal)) + '</p>' + (run.summary ? '<small>' + e(oneLine(run.summary)) + '</small>' : '') : ''}
      <div class="actions">
        ${!current && run ? button('open-context', '이 턴 보기', '', 'tiny', attr) : ''}
        ${allow && !revoked && t.attachable!==false && run && !run.collected ? button('source-turn', '원문 첨부 검토', 'link', 'tiny', attr) : ''}
      </div></li>`
  })
  const checkpoints = [...(ctx.checkpoints ?? [])].reverse()
  return `<h3>세션 이력</h3>${lifecycle(mem)}
    ${mem.revokedAt?kv('최근 자료 회수',new Date(mem.revokedAt).toLocaleString('ko-KR')):''}
    ${mem.sanitizedAt?kv('이전 문맥 없이 시작',mem.sanitizedAt+'번째 턴'):''}
    ${restriction}${impact}
    ${plan?.history?.digest ? kv('이전 맥락',size(plan.history.digest.sourceBytes)+' → '+size(plan.history.digest.bytes)+' · 생략 '+count(plan.history.omitted)+'턴') : ''}
    ${plan?.sourceRange ? kv('이전 지시 발췌', (plan.sourceRange.end-plan.sourceRange.start)+'자') : ''}
    ${plan?.bytes && plan.limit ? '<meter class="dd-context-meter" min="0" max="' + e(plan.limit) + '" value="' + e(plan.bytes) + '" aria-label="호스트 입력 사용량"></meter>' + kv('호스트 입력',size(plan.bytes) + ' / ' + size(plan.limit)) : ''}
    ${entries.length ? fold('최근 대화 ' + entries.length + ' / ' + turns.length + '턴', '<p class="note">선택한 실행의 입력 출처와 현재 제외 설정입니다. 원문 첨부는 전송 전 다시 검토합니다.</p><ol class="dd-checkpoint-list">' + entries.join('') + '</ol>', entries.length <= 3) : ''}
    ${checkpoints.length ? fold('이 턴의 체크포인트 ' + checkpoints.length + '건',
      '<ol class="dd-checkpoint-list">' + checkpoints.map(p => `<li class="dd-checkpoint-card">
        <b>${p.cause==='manual_point'?'사용자 지점':label(p.cause)} · #${e(p.lastSeq)}</b>
        ${p.failure ? '<span class="bad">' + e([p.failure.phase,p.failure.reason && errorText(p.failure.reason)].filter(Boolean).join(' · ')) + '</span>' : ''}
        ${p.unresolved ? '<span>답변 대기 기록</span>' : ''}
        ${p.artifactRefs?.length ? '<small>산출물 ' + p.artifactRefs.map(x => '<code>' + compact(x) + '</code>').join(' · ') + '</small>' : ''}</li>`).join('') + '</ol>') : ''}`
}

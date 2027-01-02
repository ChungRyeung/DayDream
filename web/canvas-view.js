import {needsRulePlan} from './canvas-reply.js'
import {mergeOpinions,reviewWave} from './review-merge.js'
import {swarmControls,children} from './swarm-controls.js'
import { patchScope } from './patch-routing.js'
function mergePanel(graph,id,team){
  const refs=graph.edges.filter(e=>e.to===id+'.items'&&e.from.endsWith('.findings')).map(e=>e.from.split('.')[0]).sort()
  if(!refs.length)return ''
  const roles=refs.map(k=>team?.roles?.[k]).filter(x=>x?.state==='completed')
  const m=mergeOpinions(roles)
  return '<section class="card"><b>검토 의견 '+roles.length+'/'+refs.length+'</b>'+
    kv('고유 지적',m.items.length)+kv('합친 중복',m.duplicates)+
    (m.disputedVerdicts.length?fold('같은 대상의 다른 판정',json(m.disputedVerdicts),true):'')+
    (m.differentRequests.length?fold('같은 위치의 서로 다른 요청 · 충돌 여부 직접 확인',json(m.differentRequests),true):'')+
    fold('지적별 근거·요청·담당자',json(m.items),true)+
    '<p>서로 다른 판정은 유지합니다. 종합 담당은 필수 검토를 대신할 수 없습니다.</p></section>'
}
import {
  e,
  opt,
  checked,
  button,
  ib,
  logo,
  icon,
  kv,
  chip,
  label,
  badge,
  providers,
  providerNotices,
  paidHosts,
  isPaid,
  compact,
  status,
  stamp,
  clock,
  errorText,
  fold,
  json,
  pcCommand,
} from './ui.js'
import {
  mayRerun,
  mayAnswer,
  rerunBanner,
  replayPlan,
  controlSummary,
  roleEvidence,
  attemptEvidence,
  branchPreview,
} from './canvas-advanced.js'
import { localScope } from './launch.js'
import {
  analyze,
  compatible,
  deliveredPaths,
  effectiveSettings,
  workspaceCode,
  workspaceTests,
  kinds,
  advancedKinds,
  ports,
  defaultOllamaModel,
  defaultTemplate,
} from './graph.js'
import {
  find,
  ofKind,
  title,
  nodeId,
  subtitle,
  scopeKO,
  kindsKO,
  rolesKO,
  opKO,
  repairKO,
  joinsKO,
  wireKO,
  symbols,
  isLocal,
  endpoint,
  portLabel,
  changes,
} from './canvas-model.js'
import { decision, checkInfo } from './views.js'
import {costPreview} from './budget.js'
import {usagePreview} from './usage-planning.js'
import { diff } from './inspector.js'
import { modelSelection, modelOptions, modelHints, catalogNote, connectionMessage,connectionScope,limitFields } from './launch.js'

export const cb = (act, text, glyph = '', cls = 'tiny', attrs = '') =>
  button('cv', text, glyph, cls, `data-cv="${act}" ${attrs}`)
const ci = (act, text, glyph, attrs = '') => ib('cv', text, glyph, `data-cv="${act}" ${attrs}`)
const attr = (key, val) => `data-${key}="${e(val)}"`
const off = (yes) => (yes ? ' disabled' : '')
const options = (map, pick) =>
  Object.entries(map)
    .map(([value, text]) => opt(value, text, String(pick)))
    .join('')
const problem = (errors) =>
  errors?.length
    ? `<div class="cv-issues">${errors.map((x) => cb('locate', (x.node ? [x.node, x.port].filter(Boolean).join('.') + ' · ' : '') + x.message, 'warn', 'plain tiny bad', attr('id', x.node))).join('')}</div>`
    : ''
export const nodeIssues = (s) => problem(s.analysis.errors.filter((x) => x.node === s.selected))
const nbtn = (n, show = false) =>
  cb('node', title(n) + (show ? ' · ' + n.id : ''), symbols[n.kind], 'tiny', attr('id', n.id))
const geminiAccess =
  'Gemini CLI의 개인 Google 로그인 지원이 종료됐습니다. 기존 조직 계정의 사용 자격을 확인하세요.'
const swarms={
  'swarm-codex':['Codex 스웜','로그인한 Codex가 Claude Code에 구현, 별도 Codex에 테스트를 배정합니다.'],
  'swarm-gemini':['Gemini 스웜','Gemini가 Claude Code와 Codex에 개별 업무를 배정합니다. '+geminiAccess],
  'swarm-nested':['다단계 스웜','Gemini 아래에 두 리드를 배치하고 각 팀의 하위 에이전트가 분담합니다. 모든 연결은 변경할 수 있습니다. '+geminiAccess],
}
export const presets = {
  [defaultTemplate]: [
    '세 AI 협업',
    `기본 구성 · Ollama (${defaultOllamaModel}) 계획 → Codex 구현 → Claude Code 테스트 작성 → 검사 → Codex 리뷰 → 직접 승인`,
  ],
  'group-race':['두 팀의 구현과 테스트 비교','Codex와 Claude Code의 구현·테스트 역할을 서로 바꿔 두 후보를 만듭니다. 선택한 최종본은 Gemma가 리뷰합니다.'],
  'merge-plans':['두 계획을 병합해 공동 구현','Gemma의 구현 계획과 위험 분석을 병합해 Codex와 Claude Code에게 전달합니다.'],
  'merge-reviews':['두 리뷰 비교와 종합','Codex와 Claude Code가 최종본을 따로 검토하고 Ollama가 중복 지적과 이견을 종합합니다. 각 리뷰 판정은 승인에 그대로 반영됩니다.'],
  'repair-team':['실패 분석과 재설계','로컬 모델이 첫 오류를 분석합니다. 필요할 때만 재설계하고 해당 작성자와 의존 작업을 최대 두 번 다시 실행합니다.'],
  'gemma-team': [
    'Gemma 로컬 협업',
    `Ollama (${defaultOllamaModel})가 계획부터 리뷰까지 처리하고 변경을 제안합니다. 휴대폰·자동화에 사용하려면 이 흐름을 저장하세요. 기기 공유를 막으려면 로컬 전용을 켜세요.`,
  ],
  'fix-and-test': ['구현 + 테스트', '같은 계획에서 구현과 테스트를 각각 작성하고 최종본을 리뷰합니다.'],
  'codex-ollama': [
    'Codex + Ollama 협업',
    `Ollama 계획 → Codex 구현 → Ollama 테스트 → Codex 최종 리뷰. 배송비 예제와 ${defaultOllamaModel} 모델을 사용합니다.`,
  ],
  'four-providers': [
    '네 AI 협업',
    'Ollama 계획 → Codex 구현 → Claude Code 테스트 → Gemini CLI 최종 리뷰. ' + geminiAccess,
  ],
  'five-providers': [
    '다섯 AI 협업',
    'Ollama 계획 → Codex 구현과 Claude Code 테스트 → Gemini CLI와 LM Studio의 최종 리뷰. 두 로컬 모델을 직접 선택하세요. ' +
      geminiAccess,
  ],
  'best-of-n': ['후보 비교', '두 구현을 독립 검사하고 승자를 직접 선택합니다.'],
  'local-to-review': ['읽기 전용 리뷰', '코드와 테스트를 검토합니다. 원본을 변경하지 않습니다.'],
  'plan-and-code': ['계획 + 구현', '계획을 편집 역할에게 전달하고 변경을 검사합니다.'],
  branch: [
    '답변으로 리뷰 분기',
    '실행 전에 구현과 테스트 중 하나를 선택합니다. 로컬 모델이 선택한 내용만 검토합니다.',
  ],
  retry: [
    '실패한 구현 다시 수정',
    '새 테스트의 실패와 통과를 비교하고 구현 오류를 최대 한 번 다시 수정합니다.',
  ],
  empty: ['빈 캔버스', '기본 노드와 고급 노드를 직접 배치합니다.'],
}

export function skeleton() {
  return `<div id="cv-head"></div>
 <div id="cv-toolbar"></div>
 <div class="cv-body">
 <div class="cv-field">
   <div id="cv-swarm"></div>
   <div class="cv-graph-area">
   <div id="cv-surface" tabindex="0" role="region" aria-label="노드 캔버스" aria-keyshortcuts="F6 [ ]" aria-describedby="cv-role-keys">
     <span id="cv-role-keys" hidden>팀 실행 중 대괄호 키로 이전·다음 역할을 선택하고 F6으로 노드와 참여 CLI 사이를 이동하세요.</span>
     <div id="cv-world">
       <svg width="1" height="1" xmlns="http://www.w3.org/2000/svg" id="cv-lines" aria-hidden="true">
       <g id="cv-wires"></g><path id="cv-preview"/></svg><div id="cv-nodes"></div>
     </div>
     <svg width="165" height="92" xmlns="http://www.w3.org/2000/svg" id="cv-mini" role="img" aria-label="미니맵" aria-hidden="true"><title>미니맵</title></svg>
   </div>
   <div id="cv-center"></div>
   <div id="cv-banner" role="status"></div>
   <div id="cv-palette" hidden></div>
   <div class="cv-inset cv-tools">
    ${ci('out', '축소', 'minus')}${cb('reset', '100%', '', 'plain tiny', 'id="cv-zoom" title="실제 크기"')}${ci('in', '확대', 'plus')}
    <i></i>${ci('fit', '전체 보기 · F', 'fit')}${ci('help', '키보드와 배선 도움말', 'help')}
   </div>
   </div>
 </div>
 <aside id="cv-panel" aria-label="노드와 실행 설정"><div id="cv-tabs"></div><div id="cv-detail" class="scroll"></div></aside>
 </div>
 <footer id="cv-foot"></footer>`
}
export function top(s) {
  const { graph: g, record: v, run: r } = s
  const version = r ? r.input.flowVersion : v?.version
  return `<div class="inline cv-title">
 ${cb('exit', 'DayDream', '', 'plain cv-exit', 'aria-label="집중 화면으로 이동"').replace('>DayDream', '>' + logo + '<span>DayDream</span>')}
 <span class="cv-sep">/</span>
 ${r ? `<b>${e(g.name)}</b>` : `<input data-cvf="name" data-global="true" aria-label="워크플로우 이름" value="${e(g.name)}" maxlength="120">`}
 <span class="cv-version">${r ? e(r.id?.slice(0,8)) : version ? 'v' + e(version) : '초안'}${s.dirty && !r ? ' · 변경' : ''}</span>
 </div>
 <div class="inline cv-top-actions">
 <button type="button" class="tiny" data-daydream-menu title="명령 팔레트 · Ctrl+K">${icon('search',15)} <kbd>Ctrl K</kbd></button>
 <button type="button" class="tiny" data-desk="workspace">${icon('file',15)} 작업 공간</button>
  <button type="button" class="tiny" data-usage-dashboard title="사용량 대시보드">${icon('usage',15)} 사용량</button>
 ${s.docked?button('split-diff','변경','code','tiny')+button('split-log','기록·검사','check','tiny'):''}
 ${
   r
     ? badge(status(r)) +
       Object.entries(r.team?.roles ?? {})
         .filter(([, x]) => mayAnswer(r, x))
         .map(([id]) => cb('answer', id + ' 답변', 'send', 'primary tiny', attr('id', id)))
         .join('') +
       cb('checkpoints', '체크포인트', 'history', 'tiny') +
       (mayRerun(r) ? cb('rerun', '부분 재실행', 'refresh', 'tiny') : '') +
       (needsRulePlan(r) ? cb('rule-plan','공통 지시 재계획','refresh','tiny') : '') +
       cb('fork', '복사해 편집', 'branch', 'tiny') +
       cb('exit', '실행 상세', 'next', 'primary tiny')
     : cb('templates', '새 흐름', 'plus') +
       cb('library', '열기', 'folder') +
       ci('versions', '버전과 변경 비교', 'history', off(!v?.id)) +
       ci('clone', '워크플로우 복제', 'copy') +
       cb('save', '저장', 'save', 'tiny') +
       cb('preview', s.rerun ? '재실행 검토' : '실행 검토', 'play', 'primary tiny')
 }
  ${s.workTicket?'<span class="badge ok">업무 연결 · PC</span>':''}
  ${button('studio', r?.team ? 'CLI 분할' : '라이브 스튜디오', 'terminal', 'tiny')}
  <button type="button" class="tiny" data-desk="board" title="프로젝트 결정·업무와 실행 이력">결정·업무</button>
  ${r?'<button type="button" class="tiny" data-desk="history">흐름·복구</button>':'<button type="button" class="tiny" data-desk="guide">시작 안내</button>'}
  ${!r||s.graph.costPlan?cb('cost-plan',r?'비용 내역':s.graph.costPlan?'비용 계획 적용 중':'비용 계획','list','tiny'):''}
  ${button('skills', '스킬 관리', 'layers', 'tiny')}
  ${button('bots', '개인 봇', 'bot', 'tiny')}
  ${button('remote', '휴대폰 연결', 'phone', 'tiny')}
  ${ib('theme', s.light ? '어두운 테마' : '밝은 테마', s.light ? 'moon' : 'sun')}
 ${ci('panel', '설정 패널 열기 또는 닫기', 'panel', `aria-expanded="${s.panel}"${s.docked ? '' : ' aria-keyshortcuts="F10"'}`)}
 </div>`
}
export function toolbar(s) {
  if (s.run)
    return `<div class="inline">${icon('lock')} 실행 당시 배선 · 읽기 전용${s.run.allowedActions?.includes('cancel')?Object.entries(s.run.team?.human??{}).filter(([,q])=>!q.answer&&Date.parse(q.expiresAt)>Date.now()).map(([id])=>cb('human-answer',id+' 답변','chat','primary tiny',attr('id',id))).join(''):''}</div>
 <div class="inline">${s.run.allowedActions?.includes('cancel') ? button('cancel', '중지', 'stop', 'tiny danger') : ''}${chip('layers',s.run.team?.usageTotal?'전송 '+s.run.team.usageTotal.sent+' · 배정 '+s.run.team.calls:'배정 '+(s.run.team?.calls || 0)+'회')}${cb('tab', '실행 내역', 'list', 'tiny', attr('tab', 'trace'))}</div>`
  return `<div class="inline cv-command">${cb('palette', '노드 추가', 'plus', 'cv-add tiny', 'aria-controls="cv-palette"')}
 ${cb('advanced', s.advanced ? '기본 노드' : '고급 노드', 'branch', 'tiny' + (s.advanced ? ' chosen' : ''), `aria-pressed="${!!s.advanced}"`)}
 <div class="cv-kinds">${(s.advanced ? advancedKinds : kinds).map((k) => cb('add', kindsKO[k], symbols[k], 'plain tiny', attr('kind', k) + ' draggable="true" title="' + k + ' · 클릭 또는 드래그"')).join('')}</div><i></i>${cb('subflows', '하위 흐름' + (s.group?.length ? ' · ' + s.group.length : ''), 'layers', 'tiny') + cb('automations', '자동화', 'timer', 'tiny')}</div>
 <div class="inline cv-command">
 ${s.advanced?cb('add-acp','ACP 자문','chat','tiny')+cb('add-panel','다중 API 자문','layers','tiny'):''}
 ${ci('undo', '변경 취소 · Ctrl+Z', 'undo', off(!s.undo.length))}${ci('redo', '다시 실행 · Ctrl+Y', 'redo', off(!s.redo.length))}
 <i></i>${cb('arrange', '정렬', 'grid', 'plain tiny')}${cb('probe', '연결 확인', 'link', 'tiny') + cb('exit', '집중 화면', 'chat', 'plain tiny')}
 </div>`
}
export function palette() {
  return `<div class="inline">${icon('search')}<input id="cv-search" placeholder="노드 찾기" aria-label="노드 검색">${ci('hide-palette', '팔레트 닫기', 'close')}</div>
 ${[
   ['기본 노드', kinds],
   ['고급 노드', advancedKinds],
 ]
   .map(
     ([name, group]) =>
       `<div class="cv-picker"><small class="micro">${name}</small>${group.map((k) => cb('add', kindsKO[k] + ' · ' + k, symbols[k], 'plain tiny', attr('kind', k) + ' draggable="true"')).join('')}</div>`,
   )
   .join('')}
 <span class="note" id="cv-no-match" hidden>검색 결과가 없습니다.</span>`
}
export function center(s) {
  return s.graph.nodes.length
    ? ''
    : `<section class="cv-start">${icon('flow', 32)}<h2>첫 노드를 배치하세요</h2>
 <p class="note">노드를 끌어 놓거나 배경을 두 번 클릭하세요.</p><div class="inline">${cb('palette', '노드 추가', 'plus', 'tiny primary') + cb('templates', '예제에서 시작', 'layers')}</div></section>`
}
export function banner(s) {
  const pending = s.pending
  if (pending)
    return `<div class="cv-inset">${icon('link')}<code>${e(pending.ref)}</code> ${pending.side === 'inputs' ? '출력' : '입력'} 포트를 선택하세요.${ci('clear', '취소', 'close')}</div>`
  if (s.edge != null && s.graph.edges[s.edge]) {
    const l = s.graph.edges[s.edge]
    return `<div class="cv-inset"><code>${e(l.from)} → ${e(l.to)}</code>${s.run ? '' : cb('disconnect', '연결 해제', 'unlink', 'tiny danger', attr('index', s.edge))}${ci('clear', '선택 해제', 'close')}</div>`
  }
  if (
    s.run &&
    s.run.allowedActions?.some((x) =>
      ['decide', 'approve', 'prepare', 'hook_decision', 'recover', 'withdraw'].includes(x),
    )
  )
    return `<div class="cv-inset">${badge(status(s.run))}${cb('decision', '요청 확인', 'next', 'tiny primary')}</div>`
  if (s.group?.length)
    return `<div class="cv-inset"><span>${s.group.length}개 선택</span>${cb('subflows', '하위 흐름으로 묶기', 'layers') + ci('duplicate','선택과 내부 배선 복제 · Ctrl+D','copy') + ci('remove','선택 삭제 · Delete','trash') + ci('group-clear', '선택 해제', 'close')}</div>`
  return rerunBanner(s)
}
export function foot(s) {
  const a = s.analysis
  const agents = s.graph.nodes.filter((n) => n.kind === 'Agent' && ['code', 'test'].includes(n.config.role))
  const writers = new Set(agents.map((n) => n.id))
  const reference = s.graph.edges.find(
    (l) => l.to.endsWith('.reference') && writers.has(nodeId(l.to)) && writers.has(nodeId(l.from)),
  )
  const schedule =
    !a.allowed || agents.length < 2 || s.graph.nodes.some((n) => n.kind === 'Condition')
      ? ''
      : reference || s.graph.maxParallel === 1
        ? '작성 순차 실행'
        : '작성 병렬 가능'
  return `<div class="inline cv-legend">${schedule ? '<span class="cv-execution">' + schedule + '</span>' : ''}<span>자료</span><span>설정</span><span>실행 조건</span></div>
 <div class="inline cv-info">
 ${s.run ? badge(status(s.run)) : cb('tab', a.allowed ? '배선 확인됨' : '확인 필요 ' + a.errors.length + '건', a.allowed ? 'check' : 'warn', 'plain tiny ' + (a.allowed ? 'ok' : 'ask'), attr('tab', 'plan'))}
 <span>${s.graph.nodes.length}개 노드 · ${s.graph.edges.length}개 연결</span>
 <span>예상 호출 ${e(a.calls)}회 · 작업본 ${e(a.workspaces)}개 · 검사 ${e(a.checks)}회</span></div>`
}
export const tabs = (s) =>
  `<div class="segments">${Object.entries(
    s.run
      ? { trace: '실행 내역', node: '노드 결과', links: '배선' }
      : { node: '노드 설정', links: '배선', plan: '실행 계획' },
  )
    .map(([key, text]) =>
      cb(
        'tab',
        text,
        '',
        s.tab === key ? 'chosen' : '',
        attr('tab', key) + ` aria-pressed="${s.tab === key}"`,
      ),
    )
    .join('')}</div>${ci('panel', '패널 닫기', 'close')}`

const select = (key, text, obj, values, global = false) =>
  `<label>${e(text)}<select data-cvf="${key}" ${global ? 'data-global="true"' : ''}>${options(values, obj[key])}</select></label>`
const flag = (key, text, obj, global = false) =>
  `<label class="inline"><input type="checkbox" data-cvf="${key}" ${global ? 'data-global="true"' : ''} ${checked(!!obj[key])}>${e(text)}</label>`
const field = (key, text, value, attrs = '') =>
  `<label>${e(text)}<input data-cvf="${key}" value="${e(value)}" ${attrs}></label>`
const area = (key, text, value, rows = 2, max = 8192) =>
  `<label>${e(text)}<textarea rows="${rows}" data-cvf="${key}" maxlength="${max}" spellcheck="false">${e(Array.isArray(value) ? value.join('\n') : value)}</textarea></label>`
const number = (key, text, obj, min, max, global = true) =>
  field(
    key,
    text,
    obj[key],
    `type="number" min="${min}" max="${max}" ${!global || key === 'minSuccess' ? '' : 'data-global="true"'}`,
  )
const nodeList = (g, key) =>
  `<label>선택한 노드<select id="cv-active" aria-label="선택한 노드"><option value="">노드를 선택하세요</option>${g.nodes.map((n) => opt(n.id, title(n) + ' · ' + n.id, key)).join('')}</select></label>`

export function connectionReport(s, all = false) {
  const { graph, profiles } = s
  const assignments = graph.nodes.filter((n) => n.kind === 'Agent')
  const issues = assignments.flatMap((n) => {
    const p = profiles.find((x) => x.provider === n.config.provider)
    const { issue } = modelSelection(n.config, p, graph.localOnly)
    const code = issue || (!p ? 'PROFILE_UNAVAILABLE' : null)
    if (!code) return []
    const caption = [title(n), n.id, providers[n.config.provider]].join(' · ')
    return [
      `<div class="card">${cb('configure-agent', caption, 'next', 'plain tiny', attr('id', n.id))}
      <p class="note ask">${e(connectionMessage(code))}</p></div>`,
    ]
  })
  const items = profiles.map((p) => {
    const { models } = modelSelection({ provider: p.provider }, p, graph.localOnly)
    const available = p.available && (!graph.localOnly || (p.localOnlyVerified && models.length > 0))
    const last = p.lastReply
    return `<div class="card"><div class="row"><b>${e(providers[p.provider])}</b>
    ${available ? isPaid(p.provider) ? '<span class="ask">별도 과금 · 인증 미검증</span>' : '<span class="ok">사용 가능</span>' : '<span class="ask">보류</span>'}</div>
    ${connectionScope(p)}
    ${p.version ? kv('버전', p.version) : ''}${catalogNote(p,models.length)}
    ${(p.reasons ?? []).map((code) => `<p class="note">${e(connectionMessage(code))}</p>`).join('')}
    ${last && (!graph.localOnly || last.localOnly) ? kv('마지막 응답', [last.model, last.kind, new Date(last.at).toLocaleString('ko-KR')].filter(Boolean).join(' · ')) : ''}
    ${models.length ? fold('모델 ' + models.length + '개', json(models), isLocal(p.provider)) : ''}</div>`
  })
  const scope = all
    ? graph.localOnly
      ? '모든 로컬 서버'
      : '모든 CLI와 로컬 서버'
    : graph.localOnly
      ? '배정한 로컬 서버'
      : '배정한 AI'
  return `<p>${scope}만 확인합니다. 연결 확인은 코드를 전송하지 않습니다. PC 데몬이 연결과 실행 제한을 다시 확인합니다.${graph.localOnly ? '' : ' 로그인 상태와 별도로 각 제공자가 계정에 허용하는 자동화 범위를 확인하세요.'}</p>
  ${all ? '' : cb('probe-all', graph.localOnly ? '모든 로컬 서버 확인' : '다른 CLI와 로컬 서버도 확인', 'refresh', 'tiny')}
  ${issues.length ? `<h3>설정 확인이 필요한 노드 · ${issues.length}개</h3>${issues.join('')}` : ''}
  ${providerNotices(assignments.map((n) => n.config))}
  <h3>연결별 진단</h3>${items.join('') || '<p class="note">확인할 연결이 없습니다. 에이전트에 사용할 AI를 선택하세요.</p>'}`
}
export function modelControls(s, n) {
  const c = n.config
  const profile = s.profiles?.find((p) => p.provider === c.provider)
  const selection = modelSelection(c, profile, s.graph.localOnly)
  const { issue, models } = selection
  return `${models.length ? `<label>모델 선택<select id="cv-model-choice">${modelOptions(selection,profile)}</select></label>${catalogNote(profile,models.length)}` : modelHints(c.provider,profile).length ? '<p class="note">입력 후보는 예시입니다. 모델 찾기로 확인하세요.</p>' : ''}
 <div class="row"><span role="status" class="note ${!issue && profile ? 'ok' : 'ask'}">${issue ? e(connectionMessage(issue)) : profile ? '연결 가능' : '연결 미확인'}</span>${cb('probe', '모델 찾기', 'refresh')}</div>${limitFields(c,profile)}`
}
function agentForm(s, n) {
  const c = n.config
  const profile = s.profiles?.find((p) => p.provider === c.provider)
  const writable = ['code', 'test'].includes(c.role),
    local = isLocal(c.provider)
  const allowed = ['codex', 'claude', 'gemini', 'ollama', 'lmstudio']
  if(!s.graph.localOnly || isPaid(c.provider)) allowed.push(...Object.keys(paidHosts))
  if(c.provider==='isolated'||s.graph.localOnly&&s.profiles?.some(p=>p.provider==='isolated'))allowed.push('isolated')
  const { models } = modelSelection(c, profile, s.graph.localOnly)
  return `${select('role', '역할', c, rolesKO)}
 <label>AI 연결<select data-cvf="provider">${allowed
   .map((id) => {
     const p = s.profiles?.find((x) => x.provider === id)
     const off = s.graph.localOnly && !isLocal(id)
     const state = off ? ' · 사용 제한' : p && !p.available ? ' · 보류' : ''
     return opt(id, providers[id] + state, c.provider, off)
   })
   .join('')}</select></label>
 ${field('model', local ? '로컬 모델 ID' : '모델', c.model, `maxlength="256" list="cv-models" placeholder="${local ? '서버의 모델 ID' : 'CLI 기본 모델'}"`)}
 <datalist id="cv-models">${[...models,...modelHints(c.provider,profile)].map((x) => opt(x, x, c.model)).join('')}</datalist>
 <div id="cv-model-controls">${modelControls(s, n)}</div>
 ${swarmControls(s.graph,n)}
 ${isPaid(c.provider)?`<p class="ask">PC 수동 호출 · ${e(paidHosts[c.provider])}. AC_DIRECT_API=1과 DAYDREAM_CANVAS_API=1, 본인의 공식 API 키가 필요합니다. 모든 담당자의 모델을 명시하고 비용 계획에서 이 노드의 단가와 출력 한도를 설정하세요. 각 요청 본문을 검토하고 동의할 때만 전송합니다.</p>`:''}
 ${s.profiles?.length?cb('model-advice','모델 추천','spark','tiny wide'):''}
 ${writable ? flag('readOnly', '이 연결은 읽기 전용으로 제한', c) + '<p class="note">구현·테스트 담당은 변경안을 작성해야 합니다. 읽기 전용을 선택하면 실행이 차단됩니다. 읽기만 하려면 역할을 계획 또는 리뷰로 바꾸세요.</p>' : '<p class="note">계획과 리뷰 역할은 항상 읽기 전용입니다. 연결한 자료만 읽고 변경안을 작성하지 않습니다.</p>'}
 ${c.role === 'review' ? flag('required', '이 리뷰의 통과 필수', { required: c.required !== false }) : ''}
 ${writable && !c.readOnly ? area('paths', '수정할 경로 · 선택', c.paths) + `<p class="note">한 줄에 한 경로씩 입력하세요. 비워 두면 작업 폴더에 지정한 ${c.role === 'code' ? '코드' : '테스트'} 파일 전체를 수정할 수 있습니다.</p>` : ''}
 ${c.role!=='review'?`<details ${c.readPaths?.length||c.sendPaths?.length?'open':''}><summary>읽기 및 모델 전송 범위</summary>
 ${area('readPaths','읽기 허용 경로',c.readPaths||[])}
 ${area('sendPaths','모델에 전달할 경로',c.sendPaths||[])}
 <p class="note">작업 폴더에 담은 상대 경로를 한 줄에 하나씩 입력하세요. 빈 읽기 목록은 전체 선택, 빈 전송 목록은 읽기 범위를 따릅니다. 수정 대상은 전송 목록에 포함하세요.</p></details>`:''}
 <details><summary>공유 설정과 개별 맥락</summary>
 ${select('inheritance','설정 상속',{inheritance:c.inheritance||'inherit'},{inherit:'상속 후 개별 설정 추가',replace:'개별 설정만 사용',empty:'선택 자료 비우기'})}
 ${Object.entries({contextMode:'맥락',skillsMode:'스킬',memoryIdsMode:'프로젝트 기억',hooksMode:'선택 훅'}).map(([k,name])=>
    select(k,name,{[k]:c[k]||'default'},{default:'기본 규칙',inherit:'상속 후 추가',replace:'이 역할만',empty:'비우기'})).join('')}
 ${select('modelMode','모델',{modelMode:c.modelMode||'replace'},{replace:'이 역할의 모델',inherit:'연결 설정에서 가져오기',empty:'제공자 기본 모델'})}
 ${cb('settings-model','연결한 모델로 갱신','refresh','tiny')}
 ${area('context','이 역할 전용 맥락',c.context||'',3,4096)}
  <p class="note">프로젝트 → 레시피 → 연결 설정 → 역할 순서입니다. 기본 규칙은 위 설정 상속을 따릅니다. 선택 자료를 비우면 선택 훅 상속도 멈춥니다. 역할에 직접 지정한 훅은 선택 훅에서 비우기를 지정해야 빠집니다. 공유 설정의 필수 훅과 권한은 유지합니다. 로컬 모델은 ID가 필요합니다.</p></details>
 ${writable?field('groupId','경쟁 후보 그룹 · 같은 이름끼리 통합',c.groupId||'','maxlength="32" placeholder="예: blue"'):''}
 ${writable && c.groupId?number('groupAttempts','그룹 재시도 상한 · 전체 한도 이내',{groupAttempts:c.groupAttempts??3},0,3):''}
 ${area('instruction', '담당자에게 추가로 전달할 지시', c.instruction, 3)}
 ${!s.run && s.graph.localOnly === false && s.graph.scope !== 'read_only' && !s.graph.localInference && !s.graph.automation && !s.graph.botId && !(s.group?.length > 1)
    ? `<div class="row wrap">
       ${cb('api-draft', '지시로 API 단일 초안 만들기', 'next', 'tiny')}
       ${s.apiRefs?.get(s.graph)?.has(n.id) ? cb('api-reference', 'API 결과 참고', 'file', 'tiny') : ''}
       </div><p class="note">별도 과금 · 그래프 밖에서 1회 실행 · 결과는 읽기 전용</p>`
    : ''}
 ${cb('resources', '설치 스킬과 훅 선택', 'layers', 'tiny wide')}
 ${c.skills?.length ? kv('스킬', c.skills.join(', ')) : ''}${c.hooks?.length ? kv('훅', c.hooks.join(', ')) : ''}`
}
function checkForm(s, n) {
  const c = n.config,
    g = s.graph
  const authors = g.edges
    .filter((l) => l.to === n.id + '.patches')
    .map((l) => find(g, nodeId(l.from)))
    .filter(Boolean)
  const join = c.join || 'all_settled'
  const compare = `${select('join', '후보 합류', { join }, joinsKO)}
  ${join === 'all_settled' ? number('minSuccess', '최소 성공 후보 수', c, 1, 40) : ''}
  <p class="note">${join === 'first_succeeded' ? '검사를 처음 통과한 후보로 고정합니다. 원본 적용은 직접 승인해야 합니다.' : join === 'all_succeeded' ? '참여한 모든 후보가 검사를 통과해야 선택할 수 있습니다.' : '모든 후보의 종료를 확인한 뒤 최소 성공 수를 채우면 승자를 선택합니다.'}</p>`
  const proof = `
    ${flag('redGreen', '실패 재현 후 통과 확인 · Red → Green', c)}
    ${
      c.redGreen
        ? `<small>공통 형식 예시 — assert.equal(total(20, 4, 5), 85) · 기대값 85. pytest는 test_shipping_once 형식으로 이름을 짓고, pytest와 Vitest는 준비된 격리 이미지가 필요합니다.</small>${field('testId', '새 테스트 ID', c.testId, 'maxlength="300" placeholder="shipping once"')}
      ${area('assertion', '정확한 단언문', c.assertion, 2, 1024)}
      ${field('testModule','새 테스트에서 가져올 모듈 · 선택한 기존 코드의 상대 경로',c.testModule||'','maxlength="512"')}
      ${area('proofRows','파일별 사례 · 테스트 경로 | 테스트 ID | 단언 | 기대값 | 모듈',c.proofRows||'',5,4096)}
      <p class="note">같은 파일을 여러 줄에 지정할 수 있습니다. 같은 경로와 ID로 단언을 여러 개 작성하면 각 단언을 독립 사례로 나눠 ID에 _1, _2를 붙입니다. 배열·객체는 assert.deepStrictEqual을 사용하세요.</p>
      ${field('expected', '기대값', c.expected, 'maxlength="256" placeholder="85"')}
      <p class="note">기대값은 JSON으로 지정하세요. 기본 비교는 숫자, 문자열, true, false, null을 받습니다.</p>
      <p class="note">파일별 사례가 없는 수정 경로에는 공통 단언을 적용합니다. 각 경로는 한 담당자에게 맡기세요. 새 테스트는 작업 폴더의 생성 목록과 테스트 담당의 수정 경로 양쪽에 지정하세요. 기준 테스트는 1개 이상, 새 파일 포함 최대 8개입니다.</p>
      <code class="cv-example">test('shipping once', () =&gt; assert.equal(total(20, 4, 5), 85))</code>
      <p class="note">기준본, 테스트만 추가한 실패, 구현을 합친 통과, 전체 회귀를 각각 검증합니다.</p>`
        : ''
    }`
  return `${select('mode', '후보 구성', c, { integrate: '하나로 통합', compete: '독립 후보 비교' })}
  ${c.mode === 'compete' ? compare+flag('requireTest','모든 그룹에 새 테스트 필수',c)+'<p class="note">각 구현·테스트 역할에 같은 후보 그룹 ID를 지정하면 변경을 합칩니다. 비워 둔 구현 역할은 독립 후보입니다. 그룹별 재시도는 구성원 중 가장 낮은 한도를 따릅니다.</p>' : flag('requireTest','테스트 담당의 새 사례 필수',c)}
  ${proof}
 <p class="note">구성을 전환하면 두 번째 담당의 역할과 수정 범위가 바뀔 수 있습니다.</p>
 <h3>후보 그룹</h3>${authors.map((n) => `<div class="row">${nbtn(n)}<span class="micro">${c.mode === 'compete' ? '후보 ' + e(n.config.groupId||n.id) : '통합'} · ${e(rolesKO[n.config.role])}</span></div>`).join('') || '<p class="note">변경안 포트를 연결하세요.</p>'}`
}
function configuration(s, n) {
  const c = n.config
  switch (n.kind) {
    case 'Input':
      return (
        area('goal', '작업 지시', c.goal, 5) +
        area('targets', '목표 테스트 ID · 한 줄에 하나씩', c.targets) +
        cb('sample', '예제 불러오기', 'file') +
        `<p class="note">예제를 불러오면 요청과 작업 폴더 설정이 함께 바뀝니다.</p>`
      )
    case 'Workspace':
      return (
        field('dir', '작업 폴더 절대 경로', c.dir, 'maxlength="2048"') +
        cb('project', '폴더 확인', 'folder') +
        cb('settings-defaults','프로젝트·레시피 기본 설정','history')+
        cb('settings-refresh','기본 설정 다시 반영','refresh')+
        cb('project-index', '프로젝트 검색', 'file') +
        select('base', '기준', c, { current: '현재 저장본', commit: 'Git HEAD', selected: '선택한 저장본' }) +
        area('files', '코드 파일', c.files, 3, 32768) +
        area('tests', '테스트 파일', c.tests) +
        '<details'+(c.create?.length||c.remove?.length||c.moves?.length?' open':'')+'><summary>파일 생성 · 삭제 · 이동</summary>'+
        area('create','새로 만들 코드·테스트 파일',c.create||[],2,16384)+
        '<p class="note">새 테스트 파일은 테스트 역할의 수정할 경로에도 지정하세요. 기존 기준 테스트를 하나 이상 선택해야 합니다. 새 회귀 테스트는 검사 노드에서 모듈을 지정하세요.</p>'+
        area('remove','삭제할 기존 코드 파일',c.remove||[],2,16384)+
        area('moves','이동 · src/old.ts → src/new.ts',c.moves||[],2,16512)+
        '<p class="note">한 줄에 한 작업씩 입력하세요. 삭제·이동할 원본은 코드 파일 목록에도 넣으세요. 이동 전후 두 경로와 코드 생성·삭제 경로는 후보별로 구현 담당 한 명에게, 새 테스트 경로는 테스트 담당 한 명에게 배정하세요. 삭제와 이동은 호스트가 반영합니다. 바이너리·폴더 이동은 PC 파일 작업 화면을 이용하세요.</p></details>'+
        `<p class="note">폴더 아래 상대 경로를 한 줄에 하나씩 입력하세요. 선택한 파일은 배선에 따라 모델에 전달됩니다. 같은 작업 폴더에 연결해도 역할별 작업본은 분리됩니다.</p>`
      )
    case 'Agent':
      return agentForm(s, n)
    case 'Check':
      return checkForm(s, n)
    case 'Condition': {
      const from = s.graph.edges.find((l) => l.to === n.id + '.source')?.from
      return `${from ? kv('판정 자료', portLabel(s.graph, from, 'outputs')) : ''}
       ${select('op', '비교 방법', c, opKO)}
       ${['contains', 'equals', 'not_contains'].includes(c.op) ? field('value', '비교할 텍스트', c.value, 'maxlength="1024"') : ''}
       <p class="note">질문 답변, 요청, 계획, 변경안은 텍스트로 비교합니다. 검사 결과는 통과 또는 실패로 분기합니다.</p>
       <p class="note">참과 거짓을 각각 에이전트의 실행 조건에 연결하세요. 선택하지 않은 경로는 건너뜁니다.</p>`
    }
    case 'Retry':
      return `${select('role', '다시 수정할 역할', c, repairKO)}
        ${number('limit', '추가 수정 횟수 · 0이면 꺼짐', c, 0, 3, false)}
        ${number('timeoutSec', '반복 제한 시간(초)', c, 1, 1800, false)}
        <p class="note">반복 한도를 검사의 반복 정책에 연결합니다. 최대 3회이며 같은 변경과 오류가 반복되면 중단합니다. 조건 노드로 후보 검사 → 실패 → 참 출력을 실패 분기에 연결할 수 있습니다.</p>
        <p class="note">전용 로컬 계획 노드의 출력을 오류 분석에 연결하세요. 요청과 작업 폴더만 입력으로 연결합니다. 설계 문제를 다시 계획하려면 두 번째 로컬 계획 노드를 재설계에 연결하세요. 대상을 고를 수 없으면 자동 수정을 중단합니다.</p>
        <p class="note">분석·재설계 출력이 자동 전달되는 대상은 같은 자료를 허용한 로컬 작성자로 한정됩니다. 조건·계획·반복 수정 노드를 같이 선택해 하위 흐름으로 저장할 수 있습니다.</p>
        <p class="note">새 후보도 검사 권한을 별도로 확인합니다. 현재 전체 호출 한도는 ${e(s.graph.maxCalls)}회입니다.</p>`
    case 'Human':
      return `${area('question', '질문', c.question, 3, 1024)}${area('choices', '선택지 · 한 줄에 하나씩', c.choices, 4, 3100)}
        ${flag('duringRun','PC 실행 중 연결된 경로에서 질문',c)}
        ${select('advisor','PC에서 직접 자문 요청',{advisor:c.advisor||'off'},{off:'사용자 답변만',antigravity:'Antigravity · ACP',gemini:'Gemini CLI · 조직 계정',panel:'별도 승인한 유료 API · 최대 4회'})}
        <p class="note">자문을 선택하면 실행 도중 이 노드에 PC 명령이 표시됩니다. 전송할 문구와 각 응답을 직접 확인하세요. 최종 답변만 연결된 노드에 전달됩니다.</p>
        <p class="note">실행 중 질문은 15분간 기다립니다. 휴대폰에서 시작할 때는 실행 전에 선택합니다.</p>
        <p class="note">선택지를 비워두면 직접 입력합니다. 답변을 조건 분기 또는 담당자의 답변 입력에 연결하세요. 실행 승인은 별도입니다.</p>`
    case 'Merge':
      return '<p>요청·답변·계획·검토 의견을 둘 이상 연결하세요. 패치·후보·검사·최종본 리뷰는 병합 결과를 계획 역할의 참고 결과에 연결하고 요청과 작업 폴더를 지정하세요. 종합 담당의 출력선은 비워 둡니다. 원래 필수 리뷰는 각각 승인 노드에 연결하세요.</p>'
    case 'Settings':
      return `${cb('settings-versions','공유 설정 저장·불러오기','history','tiny wide')}
        ${c.settingPin?kv('고정 버전','v'+c.settingPin.version)+cb('settings-unpin','연결 해제 · 값 유지','link','tiny')+'<p>수정 후에는 새 버전으로 저장하거나 연결을 해제하세요.</p>':''}
        ${select('settingsLayer','적용 순서',{settingsLayer:c.settingsLayer||'linked'},{project:'1 · 프로젝트 기본',recipe:'2 · 레시피 기본',linked:'3 · 연결 설정'})}
        ${field('modelDefault','기본 모델 · 제공자=모델 ID',c.modelDefault||'','maxlength="160" placeholder="ollama=gemma4"')}
        ${flag('optionalHooks','이 설정의 훅은 역할에서 제외 가능',c)}
      ${area('context', '공유할 맥락', c.context, 4, 4096)}
        ${cb('memories', '프로젝트 기억 · ' + (c.memoryIds?.length || 0) + '개', 'history', 'tiny wide')}
        ${cb('resources', '설치 스킬과 훅 선택', 'layers', 'tiny wide')}
        ${area('skills', '스킬 이름 또는 ID · 한 줄에 하나씩', c.skills)}
        ${area('hooks', '훅 이름 또는 ID · 한 줄에 하나씩', c.hooks)}
        <p class="note">고정한 기억은 허용 역할이 일치하는 담당자에게만 연결하세요. 허용 역할이 다르면 설정 노드를 나누세요.</p>
        <p class="note">설정 출력을 담당자에게 연결하세요. 첫 번째 연결을 기준으로 설치 목록을 표시하고 실행 검토에서 각각의 호환성을 확인합니다.</p>`
    case 'Approval':
      return `<p>최종본과 검사를 확인하고 필수 리뷰를 통과한 경우에만 승인할 수 있습니다. 휴대폰 승인은 PC에서 공개한 실행과 허용한 조작으로 제한됩니다.</p>`
    case 'Apply':
      return (
        flag('postTest', '적용 후 테스트를 기본으로 실행', c) +
        '<p class="note">같은 최종본의 검사 근거와 사람이 승인한 결과가 모두 필요합니다. 변경 전에 백업이 만들어집니다.</p>'
      )
  }
}
import {usageBadge} from './usage-report.js'
import {localCandidate} from './swarm-health.js'
function fallbackPanel(s,n,x){
  if(!x||n.kind!=='Agent'||s.run.input.automation||n.config.research||n.config.nativeCodex||
    s.graph.fragments?.some(f=>Object.values(f.members).includes(n.id))||
    !['codex','claude','gemini','ollama','lmstudio'].includes(x.provider))return ''
  const low=s.live?.runId===s.run.id&&s.live?.budget?.meters?.[n.id]?.limited
  if(!low&&!['failed','timed_out','blocked'].includes(x.state))return ''
  const candidate=localCandidate(s.run,n.id)
  return `<section class="card"><b>대체 모델 검토</b>
    ${candidate?`<p>다른 역할에서 완료한 로컬 모델</p><code>${e(candidate.provider)} · ${e(candidate.model)}</code>`:''}
    <p class="note">현재 실행을 유지합니다. 사본에서 연결 확인 후 모델 추천으로 성과와 사용량을 비교하세요.</p>
    ${cb('fork','이 역할을 사본에서 열기','branch','tiny wide',attr('id',n.id)+ ' data-reassign="true"')}</section>`
}
import {activitySummary} from './usage-activity.js'
function runNode(s, n) {
  const r = s.run,
    x = r.team?.roles[n.id]
  if(s.historyAttempt&&s.selected===n.id){
    const past=r.team?.attempts?.find(a=>a.id===n.id&&a.attemptId===s.historyAttempt)
    return '<div class="row"><h3>'+e(title(n))+'</h3>'+(past?badge(past.state):'')+'</div>'+
      '<p class="ask">이전 회차 · 읽기 전용</p>'+kv('시도',s.historyAttempt,true)+
      (past?kv('모델',[past.provider,past.actualModel||past.model].filter(Boolean).join(' · '))+
        kv('호출 내역',activitySummary(past.attemptUsage?.activity))+
        kv('지문',past.patchHash||past.targetHash||past.inputHash,true)+
        (past.summary?'<p>'+e(past.summary)+'</p>':''):'<p>회차 기록 미보관</p>')+
      '<p class="note">다른 노드와 배선에는 현재 진행 상태가 표시됩니다.</p>'+
      button('history-detail','상세와 현재 회차 비교','history','tiny wide',attr('id',s.historyAttempt))+
      button('present-attempt','현재 회차로 복귀','play','tiny wide')
  }
  const steps = (r.trace || []).filter((t) => t.id === n.id)
  return `<div class="row"><h3>${e(title(n))}</h3>${badge(x?.verdict || x?.state || steps.at(-1)?.state || 'queued')}</div>
 ${x?`<div class="dd-readout"><button data-desk="usage" data-desk-role="${e(n.id)}">${usageBadge(r,n.id,s.live)}</button><button data-desk="history" data-desk-role="${e(n.id)}">시도·복구</button></div>`:''}
 <p class="note">${e(subtitle(n))}</p>
 ${r.team?.usageTotal?kv('실행 전체 전송',activitySummary(r.team.usageTotal.activity)):''}
 ${x?.attemptUsage?kv('선택 회차 전송',activitySummary(x.attemptUsage.activity)):''}
 ${fallbackPanel(s,n,x)}
 ${
   x?.question
     ? `<section class="card"><b>담당자의 질문</b><p class="ask">${e(x.question)}</p>
 ${kv('답변 기한', clock(x.questionExpiresAt))}${mayAnswer(r, x) ? cb('answer', '답변하고 재실행', 'send', 'primary tiny', attr('id', n.id)) : ''}</section>`
     : ''
 }
 ${r.input.automation?.botId ? '<p class="note">봇이 시작한 실행입니다. 개인 봇에서 원래 규칙과 권한을 확인하고 실행하세요.</p>' : ''}
 ${mayRerun(r) ? cb('rerun', '이 노드부터 다시 실행', 'refresh', 'tiny wide', attr('id', n.id)) : ''}
 ${needsRulePlan(r)?'<p class="note">동일한 수신자·자료·권한으로 부분 재실행할 수 있습니다. 공통 지시나 수신자를 바꾸려면 새 초안을 여세요.</p>'+cb('rule-plan','지시 검토 후 새 초안','refresh','tiny wide',attr('id',n.id)):''}
 ${reviewWave(s.graph,n.id)?'<p>검토 종합 담당 · '+['','작성자 수정 후','후보 선택과 검사 후','최종본 검토 후'][reviewWave(s.graph,n.id)]+' · 독립 승인 권한 없음</p>':''}
 ${n.kind==='Merge'?mergePanel(s.graph,n.id,r.team):''}
 ${x ? cb('checkpoint-context', '컨텍스트와 사용량', 'history', 'tiny wide', attr('id', n.id)) : ''}
 ${attemptEvidence(r, n)}
 ${patchScope(s.graph, n.id, r)}
 ${r.allowedActions?.includes('canvas_comment')&&(r.team.comments.some(c=>!c.stale)||r.team.reviews.some(v=>v.verdict==='changes_requested'))?cb('corrections','작성자별 수정 요청','refresh','tiny wide'):''}
 ${n.kind==='Merge'?s.graph.edges.filter(l=>l.to===n.id+'.items').map(l=>l.from).sort().map(from=>{
    const [id,key]=from.split('.'),source=r.team?.roles[id]
    const text=key==='request'?r.input.goal:key==='answer'?r.team?.human?.[id]?.answer??r.input.answers?.[id]:source?.summary
    return `<section class="card"><b>${e(from)}</b><p>${e(text||'결과 대기')}</p>${source?.findings?.length?fold('검토 의견',e(JSON.stringify(source.findings,null,2))):''}</section>`
 }).join(''):''}
 ${x ? kv('호출', x.actualModel || x.model || x.provider) + kv('시도 ID', x.attemptId, true) + kv('시간', x.elapsedMs == null ? '대기' : (x.elapsedMs / 1000).toFixed(1) + '초') : ''}
 ${x?.summary ? `<p>${e(x.summary)}</p>` : ''}
 ${x?.reason ? `<p class="${x.state === 'skipped' ? 'note' : 'bad'}">${e(errorText(x.reason))}</p>` : ''}
 ${n.kind === 'Human' && r.input.answers?.[n.id] ? kv('입력한 답변', r.input.answers[n.id]) : ''}
 ${n.kind==='Human'&&r.team?.human?.[n.id]?kv(n.config.question,r.team.human[n.id].answer??'답변 대기'):''}
 ${n.kind==='Human'&&n.config.advisor==='gemini'&&r.team?.human?.[n.id]&&!r.team.human[n.id].answer?
    cb('gemini-consult','Gemini CLI 자문 열기 · 이어서 질문','chat','tiny','data-id="'+e(n.id)+'"'):''}
 ${n.config.advisor&&n.config.advisor!=='off'&&r.team?.human?.[n.id]&&!r.team.human[n.id].answer?
  '<section class="card"><b>PC 터미널에서 자문 요청</b><pre style="white-space:pre-wrap;overflow-wrap:anywhere">'+
    e(pcCommand+' advise '+r.id+' '+n.id)+'</pre><p class="note">15분 안에 최종 답변을 선택하세요. 자문을 건너뛰고 직접 답할 수도 있습니다.</p></section>':''}
 ${n.kind === 'Check' && r.team.winner ? kv('첫 통과 후보', r.team.winner) : ''}
 ${['Check', 'Retry'].includes(n.kind) ? (r.team?.rounds || []).map((round, i) => fold('이전 후보 ' + (i + 1), checkInfo(round.check) + (round.patch ? fold('검사한 변경', diff(round.patch)) : ''))).join('') : ''}
 ${x?.patch ? fold(s.graph.stopAt&&!ofKind(s.graph,'Check')?'역할별 변경안 · 후보 검사 전':'실제 변경', diff(x.patch), true) : ''}
 ${x?.findings?.length ? fold('리뷰 의견', json(x.findings), true) : ''}
 ${
   n.kind === 'Check'
     ? Object.values(r.team.roles)
         .filter((x) => x.patch)
         .map((x) => fold(title(find(s.graph, x.id)) + ' · 개별 변경', diff(x.patch)))
         .join('')
     : ''
 }
 ${n.kind === 'Check' ? r.team.candidates.map((c) => `<h3>${e(c.id === 'combined' ? '통합 후보' : c.id)}</h3>${checkInfo(c.check)}${c.patch ? fold('후보 차이', diff(c.patch)) : ''}`).join('') : ''}
 ${n.kind === 'Apply' && r.receiptId ? kv('영수증', r.receiptId, true) : ''}
 ${n.kind === 'Apply' && r.receiptState ? kv('원본 처리', r.receiptState) : ''}
 ${n.kind === 'Apply' && r.postTest ? kv('적용 후 검사', r.postTest) : ''}
 ${fold('고정한 노드 설정', json(n.config))}
 ${steps.length ? fold('실행 근거', json(steps)) : ''}
 ${cb('exit', '집중 화면에서 열기', 'next', 'tiny', attr('id', n.id))}`
}
function selectedSettings(s,n,workspace){
  const g=s.graph,c=n.config
  const incoming=port=>g.edges.find(l=>l.to===n.id+'.'+port)?.from
  const fields={'노드 종류':kindsKO[n.kind]}
  const issues=s.analysis.errors.filter(issue=>issue.node===n.id).map(issue=>issue.message)
  if(n.kind!=='Agent'){
    const names={context:'맥락',memoryIds:'프로젝트 기억',skills:'스킬',hooks:'훅',settingsLayer:'설정 계층',
      settingPin:'고정 버전',modelDefault:'기본 모델',optionalHooks:'선택 훅',
      goal:'요청',dir:'작업 폴더',base:'기준',files:'코드',tests:'테스트',question:'질문',mode:'방식',join:'합류'}
    for(const [key,value] of Object.entries(c))fields[names[key]||key]=value
    return {n,fields,issues}
  }
  const policy=effectiveSettings(g,n)
  const profile=s.profiles?.find(p=>p.provider===c.provider)
  const {issue}=modelSelection(c,profile,g.localOnly)
  if(issue)issues.push(connectionMessage(issue))
  if(c.modelMode==='inherit'&&policy.sourceModel?.config.modelDefault!==c.provider+'='+c.model)
    issues.push('상속한 모델을 갱신하세요.')
  const code=workspaceCode(workspace),tests=workspaceTests(workspace)
  const allowed=c.role==='code'?code:c.role==='test'?tests:[]
  const scope=paths=>[...new Set(paths.map(p=>p.replaceAll('\\','/')))].sort()
  const review=c.role==='review'
  const files=scope([...code,...tests])
  const target=incoming('target')
  const inspected=[target?'검토 대상 '+target:'검토 대상 미연결',
    ...(incoming('workspace')?scope([...(workspace.files??[]),...(workspace.tests??[])]):[])]
  const context=[...policy.contributors('context').map(source=>source.config.context),
    policy.mode('context')!=='empty'&&c.context].filter(Boolean).join('\n')
  const required=policy.shared('hooks')
  const memories=policy.shared('memoryIds')
  if(required.length>16||memories.length>16||context.length>16384)issues.push('공유 설정의 전달 한도를 초과합니다.')
  if(isPaid(c.provider)&&required.length)issues.push('별도 과금 API에 훅을 연결할 수 없습니다.')
  Object.assign(fields,{
    '역할':rolesKO[c.role]||c.role,
    '모델':[providers[c.provider]||c.provider,c.model||'기본 모델'].join(' · '),
    '연결':!profile?'조회 전':issue?'확인 필요':'조회됨',
    '읽기':review?inspected:scope(c.readPaths?.length?c.readPaths:files),
    '모델에 전달':review?inspected:scope(deliveredPaths(c,workspace)),
    '쓰기':c.readOnly||!['code','test'].includes(c.role)?'읽기 전용':scope(c.paths?.length?c.paths:allowed),
    '스킬':policy.shared('skills'),'훅':required,'프로젝트 기억':memories,'맥락':context,
    '추가 지시':c.instruction,'추론 강도':c.effort||'기본','출력 상한':c.outputTokens||'기본',
    '로컬 호출 한도':c.localSteps,'중간 검사':!!c.localCheck,'상세 검사 결과':!!c.localDetail,
    '설정 출처':policy.sources.filter(source=>policy.fieldsFrom(source).length).map(source=>
      source.id+(source.config.settingPin?' v'+source.config.settingPin.version:'')),
    '입력 연결':g.edges.filter(l=>l.to.startsWith(n.id+'.')&&!l.to.endsWith('.settings'))
      .map(l=>l.from+' → '+l.to.slice(n.id.length+1)).sort(),
  })
  if(review)fields['필수 리뷰']=c.required!==false
  return {n,fields,issues:[...new Set(issues)]}
}
function groupPanel(s){
  const workspace=ofKind(s.graph,'Workspace')?.config??{}
  const rows=s.group.map(id=>find(s.graph,id)).filter(Boolean).map(n=>selectedSettings(s,n,workspace))
  const name=n=>n.label&&n.label!==n.id?n.label+' · '+n.id:n.id
  const go=n=>cb('node',name(n),'next','tiny plain',attr('id',n.id))
  const blocked=rows.filter(row=>row.issues.length)
  const other=s.analysis.errors.filter(issue=>!s.group.includes(issue.node))
  const agents=rows.filter(row=>row.n.kind==='Agent')
  const sorted=new Set(rows.flatMap(({fields})=>Object.keys(fields)))
  const valueText=v=>v===undefined?'해당 없음':typeof v==='boolean'?(v?'켜짐':'꺼짐'):
    Array.isArray(v)?v.join('\n')||'없음':v&&typeof v==='object'?JSON.stringify(v):v===''?'없음':String(v)
  const same=[],different=[]
  for(const key of sorted){
    const values=new Map()
    for(const {n,fields} of rows){
      const value=fields[key]
      const signature=JSON.stringify(value)
      if(!values.has(signature))values.set(signature,{value,names:[]})
      values.get(signature).names.push(name(n))
    }
    const parts=[...values.values()]
    if(parts.length===1){
      if(parts[0].value!==undefined)same.push(kv(key,valueText(parts[0].value)))
    }else{
      const items=parts.map(part=>'<div class="cv-comp-entry"><b>'+e(part.names.join(', '))+'</b><p>'+
        e(valueText(part.value))+'</p></div>').join('')
      different.push(fold(key+' · '+values.size+'종',items,['역할','모델','쓰기'].includes(key)))
    }
  }
  return '<section class="cv-comparison"><div class="row wrap"><h3>선택 비교 · '+rows.length+'개</h3>'+
    cb('group-clear','선택 해제','close','tiny')+'</div>'+
    '<div class="row wrap">'+cb('duplicate','묶음 복제','copy')+cb('subflows','하위 흐름으로 묶기','layers')+
    cb('remove','선택 삭제','trash','tiny danger')+'</div>'+
    (agents.length?kv('작업 폴더',workspace.dir||'미지정')+kv('실행 범위',scopeKO[s.graph.scope])+
      kv('로컬 전용',s.graph.localOnly?'켜짐':'꺼짐'):'')+
    '<h4>선택 중 실행 차단 · '+blocked.length+'개 노드</h4>'+
    blocked.map(({n,issues})=>'<article class="card">'+go(n)+'<p class="bad">'+e(issues.join('\n'))+'</p></article>').join('')+
    (other.length?fold('그 외 실행 차단 · '+other.length,other.map(issue=>'<p>'+e([issue.node,issue.message].filter(Boolean).join(' · '))+'</p>').join('')):'')+
    (agents.length?'<p class="note">초안과 연결 설정 기준입니다. 실행 검토에서 실제 전송 범위와 권한을 확인하세요.</p>'+
      cb('probe','연결 확인','link','tiny'):'')+
    '<h4>서로 다른 설정 · '+different.length+'</h4>'+different.join('')+
    (same.length?fold('공통 설정 · '+same.length,same.join(''),!different.length):'')+
    '<h4>개별 설정 열기</h4><div class="row wrap">'+rows.map(({n})=>go(n)).join('')+'</div></section>'
}
function nodePanel(s) {
  const g = s.graph,
    n = find(g, s.selected)
  let html = nodeList(g, s.selected)
  if(g.stopAt){
    html+=kv('선택 출력',g.stopAt+' · 승인과 적용 없음')
    if(!s.run)html+=cb('release-output','출력 제한 해제 · 초안 계속 편집','plus','tiny wide')+
      '<p class="note">제외한 노드는 복원되지 않습니다. 실행 전 필수 노드와 연결을 채우세요.</p>'
  }
  if (!n) return html + overview(s)
  if (s.run) return html + runNode(s, n)
  if (s.group?.length>1) return groupPanel(s)
  return (
    html +
    `<div class="row"><b class="inline">${icon(symbols[n.kind])}${e(kindsKO[n.kind])} <small class="micro">${e(n.kind)}</small></b>
 <div class="inline">${ci('duplicate', s.group?.length>1?'선택 복제 · Ctrl+D':'노드 복제 · Ctrl+D', 'copy')}${ci('remove', s.group?.length>1?'선택 삭제 · Delete':'노드 삭제 · Delete', 'trash')}</div></div>
 <p class="micro">Shift와 클릭 또는 배경 드래그로 여러 노드를 선택하세요. 선택한 노드를 함께 이동하거나 내부 배선까지 복제할 수 있습니다.</p>
 ${['Agent','Check','Merge','Approval','Apply'].includes(n.kind)?
  cb('run-to',n.kind==='Approval'?'승인 직전까지 실행':'이 출력까지 실행','play','tiny wide',attr('id',n.id))+
  '<p class="note">이 노드와 연결된 선행 노드만 새로 실행합니다. '+(n.kind==='Apply'?'원본 변경에는 승인이 필요합니다.':'승인과 적용은 제외합니다.')+'</p>':''}
 ${field('label', '표시 이름', n.label, 'maxlength="120"')}
 <div id="cv-node-issues">${nodeIssues(s)}</div>
 ${patchScope(g, n.id)}
 ${configuration(s, n)}
 ${cb('tab', '배선 보거나 바꾸기', 'link', 'tiny wide', attr('tab', 'links'))}`
  )
}
function overview(s) {
  const g = s.graph,
    input = ofKind(g, 'Input'),
    workspace = ofKind(g, 'Workspace')
  return `<div class="cv-overview">
 ${[input, workspace]
   .filter(Boolean)
   .map((n) =>
     cb('node', title(n), symbols[n.kind], 'plain wide', attr('id', n.id)).replace(
       '</button>',
       `<small>${e(subtitle(n))}</small></button>`,
     ),
   )
   .join('')}
 </div>
 <div class="row"><h3>담당 에이전트</h3>${s.run ? '' : cb('probe', '연결 확인', 'link')}</div>
 <div class="cv-overview">${g.nodes
   .filter((n) => n.kind === 'Agent')
   .map(
     (n) =>
       `<button type="button" class="plain wide" data-act="cv" data-cv="node" data-id="${e(n.id)}">${icon('spark')}${e(title(n))}<small>${e(subtitle(n))}</small>${icon('next', 14)}</button>`,
   )
   .join('')}</div>
 ${s.run ? '' : `${flag('localOnly', '로컬 모델만 허용', g, true)}${select('scope', '실행 범위', g, scopeKO, true)}${cb('tab', '한도 및 실행 계획', 'layers', 'tiny wide', attr('tab', 'plan'))}`}`
}

function choices(g, side, selected, from) {
  const source = from ? endpoint(g, from, 'outputs') : null
  return (
    '<option value="">포트 선택</option>' +
    g.nodes
      .flatMap((n) =>
        ports(n)[side].map((p) => {
          const ref = n.id + '.' + p.name,
            blocked = source && (!compatible(source.p, p) || source.node.id === n.id)
          return opt(ref, title(n) + ' · ' + p.label + '  [' + ref + ']', selected, blocked)
        }),
      )
      .join('')
  )
}
function links(s) {
  const g = s.graph,
    from = s.pending?.side === 'outputs' ? s.pending.ref : ''
  return `<p class="note">출력에서 입력까지 끌거나, 두 포트를 차례로 선택하세요. 아래 목록은 키보드로도 연결할 수 있습니다.</p>
 ${
   s.run
     ? ''
     : `<label>출력<select id="cv-from">${choices(g, 'outputs', from)}</select></label>
 <label>입력<select id="cv-to">${choices(g, 'inputs', s.pending?.side === 'inputs' ? s.pending.ref : '', from)}</select></label>
 ${cb('connect', '포트 연결', 'link', 'tiny wide')}`
 }
 <h3>전체 배선 · ${g.edges.length}</h3><div class="cv-links">${
   g.edges
     .map(({ from, to }, i) => {
       const out = endpoint(g, from, 'outputs'),
         input = endpoint(g, to, 'inputs')
       const valid = compatible(out?.p, input?.p)
       return `<div class="row ${s.edge === i ? 'cv-selected' : ''}">
 <button type="button" class="plain cv-linkrow" data-act="cv" data-cv="edge" data-index="${i}" title="${e(from + ' → ' + to)}">
 <span class="micro ${valid ? '' : 'bad'}">${valid ? wireKO[out.p.line] + ' · ' + e(out.p.type) : '연결 오류'}</span><span>${e(portLabel(g, from, 'outputs'))}</span><span>→ ${e(portLabel(g, to, 'inputs'))}</span></button>
 ${s.run ? '' : ci('disconnect', from + ' → ' + to + ' 해제', 'unlink', attr('index', i))}
 </div>`
     })
     .join('') || '<p class="note">아직 연결된 포트가 없습니다.</p>'
 }</div>${problem(s.analysis.errors)}`
}
const route = (g, a) => a.layers.map((ids) => ids.map((id) => title(find(g, id))).join(' + ')).join(' → ')
const counts = (a) =>
  `호출 예정 ${a.plannedCalls ?? a.calls}회 · 작업본 ${a.workspaces}개 · 후보 검사 ${a.reuseChecks ? '재사용' : a.checks + '회'}`
export function sequence(g, a) {
  return `<ol class="cv-steps">${a.layers.map((ids) => `<li>${ids.map((id) => nbtn(find(g, id))).join('')}${ids.length > 1 ? '<span class="micro">동시 가능</span>' : ''}</li>`).join('')}</ol>`
}
function changedFields(before, after) {
  const lines = []
  const settings = {
    scope: '실행 범위',
    localOnly: '로컬 전용',
    maxCalls: '호출 한도',
    timeoutSec: '제한 시간',
    maxParallel: '동시 실행 수',
  }
  const config = {
    dir: '작업 폴더',
    files: '코드 파일',
    create: '새 파일',
    remove: '삭제할 파일',
    moves: '이동할 파일',
    tests: '테스트 파일',
    base: '기준',
    goal: '작업 지시',
    targets: '목표 테스트',
    role: '역할',
    provider: '연결',
    model: '모델',
    modelMode: '모델 선택 방식',
    effort: '추론 강도',
    outputTokens: '출력 한도',
    localSteps: '로컬 도구 단계',
    localCheck: '로컬 검사',
    localDetail: '로컬 상세 결과',
    readOnly: '읽기 전용 제한',
    instruction: '추가 지시',
    required: '필수 검토',
    skills: '스킬',
    hooks: '훅',
    paths: '허용 경로',
    readPaths: '읽기 범위',
    sendPaths: '전송 범위',
    groupId: '경쟁 후보 그룹',
    groupAttempts: '그룹 재시도 한도',
    inheritance: '설정 상속',
    contextMode: '맥락 상속',
    skillsMode: '스킬 상속',
    memoryIdsMode: '기억 상속',
    hooksMode: '선택 훅 상속',
    optionalHooks: '훅 제외 허용',
    modelDefault: '공유 기본 모델',
    settingsLayer: '적용 순서',
    settingPin: '공유 설정 버전',
    autoDefault: '기본 설정 연결',
    mode: '후보 구성',
    minSuccess: '최소 성공 수',
    requireTest: '테스트 작성 필수',
    postTest: '사후 검사',
    op: '비교 방법',
    value: '비교값',
    limit: '반복 횟수',
    timeoutSec: '제한 시간',
    question: '질문',
    choices: '선택지',
    context: '공유 맥락',
    memoryIds: '프로젝트 기억',
    join: '후보 합류',
    redGreen: '실패 재현',
    testId: '새 테스트',
    assertion: '단언',
    expected: '기대값',
    proofRows: '파일별 회귀 조건',
    testModule: '새 테스트 모듈',
  }
  function compare(a, b, names, prefix = '') {
    const show = (x) =>
      Array.isArray(x) ? x.join(', ') || '없음' : x === true ? '예' : x === false ? '아니요' :
        x?.version ? 'v' + x.version : x === 0 ? '0' : x || '없음'
    for (const [key, label] of Object.entries(names)) {
      if (JSON.stringify(a[key]) === JSON.stringify(b[key])) continue
      const detail = prefix + label
      if (['goal', 'instruction', 'context', 'memoryIds', 'proofRows', 'assertion', 'expected'].includes(key)) {
        lines.push(detail + ' 변경')
        continue
      }
      lines.push(detail + ' · ' + show(a[key]) + ' → ' + show(b[key]))
    }
  }
  compare(before, after, settings)
  for (const n of before.nodes) {
    const m = find(after, n.id)
    if (m) compare(n.config, m.config, config, n.id + ' ')
    else lines.push('노드 삭제 · ' + n.id)
  }
  for (const n of after.nodes) if (!find(before, n.id)) lines.push('노드 추가 · ' + n.id)
  const links = (a, b, label) => {
    const old = new Set(a.edges.map((l) => l.from + ' → ' + l.to))
    for (const l of b.edges) {
      const text = l.from + ' → ' + l.to
      if (!old.has(text)) lines.push(label + ' · ' + text)
    }
  }
  links(before, after, '연결')
  links(after, before, '해제')
  return '<ul class="cv-shift">' + lines.map((text) => '<li>' + e(text) + '</li>').join('') + '</ul>'
}
export function changeSummary(before, after) {
  const { ids, meaning, prior, next } = changes(before, after)
  return meaning
    ? `${kv('이전', route(before, prior))}${kv('변경 후', route(after, next))}
 ${kv('호출 수', prior.calls + ' → ' + next.calls)}${kv('후보 검사', prior.checks + ' → ' + next.checks)}
 ${kv('영향 범위', ids.join(', ') || '실행 조건')}${changedFields(before, after)}
 <p class="note">설정이나 입력이 달라진 노드와 그 이후 작업입니다. 부분 재실행은 실행 검토에서 재사용 범위를 확인하세요.</p>`
    : '<p class="note">실행 의미가 같습니다. 위치와 이름은 실행 지문에 포함되지 않습니다.</p>'
}
export function plan(s) {
  const g = s.graph,
    a = s.analysis
  return `<div class="row"><h3>실행 경로</h3>${badge(a.allowed ? 'ready' : 'blocked')}</div>
 ${problem(a.errors)}${select('scope', '실행 범위', g, scopeKO, true)}
 <p class="note">승인 후 적용에는 승인과 적용 노드가 필요합니다. 제안 전용으로 전환하면 두 노드가 사라집니다.</p>
 ${flag('localOnly', '로컬 모델만 허용', g, true)}
 ${number('maxCalls', '최대 호출 수', g, 1, 40)}${number('timeoutSec', '호출당 제한 시간(초)', g, 1, 600)}${number('maxParallel', '최대 동시 호출', g, 1, 8)}
 <p>${counts(a)}</p>${sequence(g, a)}
 <p class="note">선행 입력이 도착하는 대로 호출합니다. 한도와 로컬 서버에 따라 순차로 실행될 수 있습니다.</p>
 ${fold('호스트가 수행하는 단계', a.internal.map((x) => `<p>${e(x)}</p>`).join(''), true)}
 ${s.last ? fold('직전 변경과 비교', changeSummary(s.last, g), true) : ''}
 ${s.record?.graph ? fold('저장한 버전과 비교', changeSummary(s.record.graph, g)) : ''}
 ${cb('validate', '서버에서 배선 확인', 'check', 'tiny wide')}`
}
export function traceView(r) {
  const line = (t) =>
    `<li><time>${stamp(t.at)}</time><span><b>${e(t.id)}</b> · ${label(t.state)}${t.detail ? `<br>${e(typeof t.detail === 'string' ? errorText(t.detail) : JSON.stringify(t.detail))}` : ''}${t.hash ? ` <code>${compact(t.hash)}</code>` : ''}</span></li>`
  return `${r.input.rerun ? kv('기준 실행', r.input.rerun.parentId, true) : ''}<ol class="logs cv-trace">${(r.trace || []).map(line).join('')}</ol>${kv('배선', r.graphHash, true)}${kv('실행 환경', r.snapshotHash, true)}`
}
export function details(s) {
  if (s.tab === 'trace' && s.run) {
    const r = s.run
    return `${decision(r, true)}${cb('checkpoints', '노드별 체크포인트', 'history', 'tiny wide')}${cb('exit', '집중 화면에서 자세히 보기', 'next', 'tiny wide')}<h3>실제 실행 순서</h3>${traceView(r)}
 ${fold('예상 순서', sequence(s.graph, s.analysis))}${fold('호스트 단계', json(s.analysis.internal))}`
  }
  if (s.tab === 'links') return links(s)
  if (s.tab === 'plan') return plan(s)
  return nodePanel(s)
}
export function templates() {
  const [first,...others]=Object.entries(presets)
  return [first,...Object.entries(swarms),...others]
    .map(
      ([name, [label, note]]) =>
        `<button type="button" class="wide cv-choice" data-act="cv" data-cv="template" data-key="${name}">${icon(name === 'empty' ? 'plus' : 'flow')}<span><b>${label}</b><small>${note}</small></span>${icon('next')}</button>`,
    )
    .join('')
}
export function library(rows, history = false) {
  return (
    rows
      .map(
        (
          v,
        ) => `<div class="card"><div class="row"><b>${e(v.name)} · v${e(v.version)}</b><small>${clock(v.updatedAt)}</small></div>
 <div class="row wrap"><code>${compact(v.graphHash)}</code><div class="inline">
 ${history ? cb('compare', '초안과 비교', 'split', 'tiny', attr('version', v.version)) : ''}
 ${cb('load', '열기', 'folder', 'tiny', attr('id', v.id) + (history ? ' ' + attr('version', v.version) : ''))}</div></div></div>`,
      )
      .join('') || '<p class="note">저장한 워크플로우가 없습니다.</p>'
  )
}
export function preview(g, plan, s, answers, runs) {
  const a = analyze(g),
    routing = branchPreview(g, answers),
    current = plan.rerun?.filter(
      (id) => !routing.skipped.has(id) && !plan.roles.find((r) => r.id === id)?.reason,
    ),
    ws = ofKind(g, 'Workspace'),
    input = ofKind(g, 'Input')
  return `<h3>${e(g.name)} · ${scopeKO[g.scope]}</h3><p>${e(input.config.goal)}</p>
 ${g.stopAt?'<p class="ask">'+e(g.stopAt)+'에서 종료 · 승인·적용 없음'+(!ofKind(g,'Check')?' · 후보 조립과 후보 검사 없음':'')+'</p>':''}
 ${kv('작업 폴더', ws.config.dir, true)}${kv('기준', ws.config.base + ' · ' + plan.baseHash, true)}
 ${ws.config.create?.length ? kv('새 파일',ws.config.create.join(' · ')):''}
 ${ws.config.remove?.length ? kv('삭제할 파일',ws.config.remove.join(' · ')):''}
 ${ws.config.moves?.length ? kv('이동할 파일',ws.config.moves.join(' · ')):''}
 ${costPreview(g,current)}
 ${usagePreview(g,runs,plan,routing)}
 ${plan.hostPlan ? fold('호스트 기본 계획 v'+plan.hostPlan.version+' · 모델 호출 0회',json(plan.hostPlan)) : ''}
 <p>${counts({ ...plan, plannedCalls: current?.length ?? plan.plannedCalls })} · 동시 호출 최대 ${g.maxParallel}개</p>
 ${g.nodes.some(n=>n.config.orchestrator)?`<h3>스웜 배정</h3>
 <p class="note">확인한 역할에 한해 DayDream이 호출합니다. 오케스트레이터는 각 직속 역할에 전달할 업무만 작성합니다. 잘못된 배정표는 해당 분기 실행을 중단합니다.</p>
 ${g.nodes.filter(n=>n.config.orchestrator).map(n=>kv(n.id+' · '+providers[n.config.provider],children(g,n.id).map(t=>t.id+' · '+providers[t.config.provider]).join(' / '))).join('')}`:''}
 <p class="note">${e(route(g, a))}</p>
 ${g.nodes.some((n) => n.kind === 'Condition' || n.kind === 'Retry') ? `<p class="note">호출 예정 수는 현재 확인된 분기를 반영합니다. 실행 중 판정과 재시도에 따라 달라집니다. 전체 호출 한도는 ${g.maxCalls}회입니다.</p>` : ''}
 ${replayPlan(s, plan, routing)}${controlSummary(g, answers, routing)}
 ${s.last ? fold('직전 변경의 영향', changeSummary(s.last, g)) : ''}
 ${plan.roles.some(r=>isPaid(r.provider))?'<p class="ask">별도 과금 API가 포함돼 있습니다. 배선에 따라 다른 담당자에게 입력·결과가 전달될 수 있습니다. 아래 모델과 전달 범위를 확인하세요. 실행 중 각 유료 호출 직전에 PC에서 다시 동의를 받습니다.</p>':''}
 ${providerNotices(plan.roles.filter((r) => !routing.skipped.has(r.id) && !plan.reuse?.includes(r.id) && !r.reason))}
 <h3>수신자와 전송 자료</h3>
 ${routing.skipped.size ? '<p class="note">건너뛰는 담당자에게는 입력을 보내지 않습니다.</p>' : ''}
 ${plan.roles
   .map((r) => {
     const n = find(g, r.id),
       c = n?.config || {}
     return `<div class="review-route"><b>${e(title(n))} · ${e(providers[r.provider])} · ${e(r.model || '기본 모델')}</b>
 ${routing.skipped.has(r.id) ? badge('skipped') : plan.reuse?.includes(r.id) ? badge('reused') : routing.chosen.has(r.id) ? chip('branch', '선택한 경로') : ''}
 ${r.reason ? `<p class="ask">${e(errorText(r.reason))}</p>` : ''}
 ${c.groupId?kv('후보 그룹',c.groupId):''}
 ${r.settingsSources?.length?kv('설정 적용 순서',r.settingsSources.map(([id,layer])=>id+' ('+layer+')').join(' → ')+' → '+(c.inheritance||'inherit')):''}
 ${r.settingOrigins?fold('항목별 최종 출처',json(r.settingOrigins),true):''}
 ${c.readPaths?.length?kv('읽기 허용 범위',c.readPaths.join(' · ')):''}
 ${c.sendPaths?.length?kv('모델 전송 범위',c.sendPaths.join(' · ')):''}
 ${routing.skipped.has(r.id)||plan.reuse?.includes(r.id)?'':localScope(r.localBounds)}
 ${kv('입력·출력 최대 범위', r.files?.join(' · ') || '없음')}
 ${routing.skipped.has(r.id) || plan.reuse?.includes(r.id) || r.reason ? '' : patchScope(g, r.id)}
 ${r.writePaths?.length?kv('변경 허용 경로',r.writePaths.join(' · ')):''}${kv(
   '입력 배선',
   g.edges
     .filter((l) => nodeId(l.to) === r.id)
     .map((l) => l.from)
     .join(' · '),
 )}
 ${c.effort?kv('추론 강도',c.effort):''}${c.outputTokens?kv('최대 출력',c.outputTokens+'토큰'):''}
 ${c.localSteps?kv('로컬 추가 작업','시도당 최대 '+c.localSteps+'회 · 추가 읽기'+(c.localCheck?' · 개별 승인 후 중간 검사와 재수정':'')+(c.localDetail?' · 실패 분류와 위치 전달':'')):''}
 ${kv('연결 권한', c.readOnly || ['plan', 'review'].includes(c.role) ? '읽기 전용' : '지정된 작업본에 변경안 작성')}
 ${c.role === 'review' ? kv('검토 대상', r.target || g.edges.find((l) => l.to === r.id + '.target')?.from || '미지정') + kv('리뷰 조건', c.required === false ? '참고 리뷰' : '리뷰 통과 필수') : ''}
 ${r.writePaths?.length && !c.readOnly ? kv('변경 허용', r.writePaths.join(' · ')) : ''}
 ${r.readOnly?.length ? kv('읽기 전용 파일', r.readOnly.join(' · ')) : ''}
 ${c.instruction ? kv('추가 지시', c.instruction) : ''}
 ${roleEvidence(r)}
 ${(r.skills || c.skills)?.length ? kv('스킬', (r.skills || c.skills).join(' · ')) : ''}${(r.hooks || c.hooks)?.length ? kv('훅', (r.hooks || c.hooks).join(' · ')) : ''}</div>`
   })
   .join('')}
 ${g.scope === 'applicable' ? kv('적용 후 검사 기본값', ofKind(g, 'Apply')?.config.postTest ? '실행' : '실행 안 함') : ''}
 <p class="note">${e(plan.transfer)} ${g.localOnly ? '로컬 모델만 호출합니다.' : '클라우드 연결은 기존 계정 사용량을 소모할 수 있습니다.'} ${g.scope === 'applicable' ? '실제 원본에 적용하려면 별도 승인이 필요합니다.' : '원본을 변경하지 않습니다.'}</p>
 ${fold('실행에 포함된 호스트 단계', json(plan.steps || a.internal), true)}${kv('배선 지문', plan.graphHash, true)}${kv('실행 환경 지문', plan.snapshotHash, true)}${fold('전송 계획 전체', json(plan))}`
}
export const help = `<h3>노드와 CLI 사이 이동</h3>
 <p>팀 실행 중 대괄호 키로 이전·다음 역할을 선택하고 F6으로 노드와 참여 CLI 사이를 이동하세요.</p>
 <p>터미널에 입력하는 동안에는 단축키를 가로채지 않습니다. CLI 카드에 초점을 두고 사용하세요.</p>
 <h3>배선</h3><p>양쪽 포트를 끌어 연결하거나 출력과 입력을 차례로 누르세요. 설정 패널의 배선 목록으로도 연결하고 해제할 수 있습니다. 연결된 선을 선택하고 Delete를 누르면 선만 지웁니다.</p>
 <p>요청 또는 계획 중 하나와 작업 폴더를 구현·테스트 담당에 연결합니다. 참고 변경 입력에는 여러 변경안을 연결할 수 있습니다. 연결한 역할이 모두 완료되면 변경안을 읽기 전용으로 첨부합니다. 해제하면 독립적으로 작성할 수 있습니다.</p>
 <p>검사 노드에서 통합과 독립 후보 비교를 선택하세요. 최종본 리뷰는 검사의 최종본 출력과 리뷰의 검토 대상을 연결하고 검토 판정을 승인에 연결합니다.</p>
 <h3>고급 노드</h3>
 <p>질문의 답변을 조건 분기에 연결한 후 참과 거짓을 각각 담당자의 실행 조건에 연결하세요. 반복 수정은 검사 노드의 반복 정책에 연결합니다. 공유 설정은 여러 담당자에게 같은 맥락을 전달합니다.</p>
 <p>Shift를 누르고 여러 노드를 선택해 하위 흐름으로 묶으세요. 자동화는 저장한 버전을 기준으로 설정할 수 있습니다. 실행이 끝나면 부분 재실행에서 대상을 고르고 모델이나 지시를 바꿔 보세요.</p>
 <h3>이동과 편집</h3>
 <p>노드에서 우클릭 또는 Shift+F10으로 설정·배선·참여 CLI를 엽니다. Home·End로 처음과 마지막 노드에 이동하세요. 편집 중 Shift+Space로 선택을 바꾸거나 Shift를 누르고 배경을 드래그해 여러 노드를 선택할 수 있습니다. Ctrl+A로 모두 선택합니다. 묶음 복제는 선택 내부의 배선만 복사합니다.</p>
 ${kv('확대·축소', '휠 / + / −')}${kv('화면 이동', '빈 공간 드래그 / 미니맵')}${kv('전체 보기', 'F')}${kv('노드 검색', 'A / 빈 곳 두 번 클릭')}${kv('선택·배선', 'Tab 이동 / Enter 선택 / Esc 취소')}${kv('노드 위치', '방향키 · Shift로 더 크게')}${kv('복제', 'Ctrl+D')}${kv('삭제', 'Delete')}${kv('변경 취소·다시 실행', 'Ctrl+Z / Ctrl+Y')}${kv('저장', 'Ctrl+S')}`

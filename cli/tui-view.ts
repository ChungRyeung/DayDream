import {pcCommand} from './rust-cli.ts'
import { isPaid,toolAccess } from '../shared/contracts.ts'
import { mayAnswer } from '../web/canvas-reply.js'
import { candidateLock, candidateAuthors } from '../web/candidate-gate.js'
import { attemptRows, roleAttempts } from '../web/attempts.js'
import { basename } from 'node:path'
import { consoleStatus, liveStatus, type Live } from './team-control.ts'
import { stripVTControlCharacters } from 'node:util'
import { clean, version, type Check, type Event, type Run, type view } from '../shared/contracts.ts'
import type { BotService } from '../daemon/bots.ts'
import type { Engine } from '../daemon/engine.ts'

export type RunView = ReturnType<typeof view>
import {activitySummary} from '../web/usage-activity.js'
export type BotView = ReturnType<BotService['detail']>
export type BotSummary = Pick<BotView, 'id' | 'name' | 'active' | 'pending' | 'paused' | 'dir'>
export type Hooks = Awaited<ReturnType<Engine['hookInfo']>>
export type DecisionWatch = {
  runId:string;version:number;action?:string;deadline?:string
  receiptId?:string;receiptVersion?:number;revision?:number
} | {
  botId:string;generation:number;itemId?:string;ruleId?:string;version:number
  decisionId?:string;deadline?:string;enabled?:boolean
}
export type Choice = {
  watch?:DecisionWatch
  title: string
  detail: string
  confirm: string
  commit: () => Promise<void>
  additional?: string
}
export type Draft = {
  title: string
  question: string
  text: string
  maxLength?: number
  submit: (text: string) => Promise<Choice>
}
export type Row = { id: string; name: string; dir: string; run?: RunView; bot?: BotSummary; project?:boolean }
export type State = {
  rows: Row[]
  projects?:boolean
  projectDir?:string
  id?: string
  panel: number
  column: number
  roleMode?: boolean
  historyAttempt?: string
  scroll: number
  prefix: boolean
  help: boolean
  bot?: BotView
  hooks?: Hooks
  patch?: string
  events: Event[]
  live?: Live
  liveQuestion?: string
  canvasQuestion?: string
  choice?: Choice
  draft?: Draft
  message: string
  busy: boolean
  offline: boolean
  request?: string
  features?: string[]
}
export const initial = (): State => ({
  rows: [],
  panel: 0,
  column: 0,
  scroll: 0,
  prefix: false,
  help: false,
  events: [],
  message: '',
  busy: false,
  offline: false,
})
export const selected = (s: State) => s.rows.find((r) => r.id === s.id)
export const supports = (s: State, name: string) => s.features?.includes(name) ?? true
export function canvasQuestions(s: State, run: RunView) {
  const roles = Object.values(run.team?.roles ?? {})
  const graph = run.input.graph
  if (!graph || !supports(s, 'canvas') || run.input.automation || run.input.localInference ||
      roles.some(x => isPaid(x.provider)) ||
      graph.nodes.some(x => x.kind === 'Agent' && isPaid(x.config.provider))) return []
  return roles.filter(role => role.question && mayAnswer(run, role))
}
export function canvasQuestion(s: State, run: RunView) {
  const questions = canvasQuestions(s, run)
  const current = roleColumns(s,run)?Object.values(run.team?.roles ?? {})[s.column]?.id:candidates(run)[s.column]?.id
  return questions.find(x => x.questionId === s.canvasQuestion) ??
    questions.find(x => x.id === current) ?? questions[0]
}
export const canIsolate = (s:State,run:RunView) =>
  supports(s,'manual_handoff') && run.allowedActions.includes('handoff') &&
  !run.team && !run.input.automation && !run.input.localInference && run.input.scope!=='read_only' &&
  !run.collected && run.state==='waiting_handoff' &&
  (run.route?.provider==='manual'||run.editLease?.status==='editing')
export const candidates = (r: Run) =>
  [...(r.team?.candidates ?? [])].sort((a, b) => {
    const rank = (key: string) => (key === 'A' ? 0 : key === 'B' ? 1 : 2)
    return rank(a.id) - rank(b.id)
  })
// Keep the literal A/B bindings even when only B is present. Custom node
// names use any unclaimed keys in the same order as their columns.
export function candidateKeys(r: Run) {
  if (!r.team) return ['a']
  const cs = candidates(r)
  const free = ['a', 'b'].filter((k) => !cs.some((c) => c.id === k.toUpperCase()))
  return cs.map((c) => (['A', 'B'].includes(c.id) ? c.id.toLowerCase() : (free.shift() ?? '')))
}
export const botEntries = (b: BotView) => [
  ...b.items.map((item) => ({ kind: 'item' as const, item, id: item.id })),
  ...b.rules.map((rule) => ({ kind: 'rule' as const, rule, id: rule.id })),
]
export function roleColumns(s:State, r:Run) {
  return !!r.team && (s.roleMode || !r.team.candidates.length)
}
export function panelCount(s: State) {
  const r = selected(s)?.run
  if (s.bot) return Math.max(1, botEntries(s.bot).length)
  return Math.max(1,r&&roleColumns(s,r)?Object.keys(r.team!.roles).length:r?.team?.candidates.length??0)
}
const states: Record<string, string> = {
  queued: '배정 대기',
  running: '실행 중',
  waiting_approval: '승인 대기',
  waiting_tool_approval: '검사 확인',
  waiting_selection: '후보 선택',
  review_blocked: '검토 보류',
  reject_pending: '반려 보류',
  waiting_hook_approval: '훅 확인',
  waiting_handoff: '직접 편집',
  cancelled: '취소됨',
  paused: '일시 정지',
  preparing: '최종 준비',
  failed: '실패',
  stopped: '중단',
  applied: '적용됨',
  applying: '적용 중',
  proposal_ready: '제안 완료',
  rejected: '반려됨',
  report_ready: '검토 완료',
  undone: '원복 완료',
  recovery_required: '복구 필요',
  needs_response: '응답 필요',
  done: '완료',
  waiting: '대기',
  passed: '통과',
  unverified: '미확인',
  unknown: '결과 미확인',
}
export const stateLabel = (state: string) => states[state] ?? state
const stamp = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString('ko-KR', { hour12: false }) : '')
const list = (...values: unknown[]) => values.filter(Boolean).join(' · ')
export function testLine(check: Check) {
  const cases = check.candidate
  if (!cases?.length) return list(stateLabel(check.status), check.reason)
  const failed = cases.filter((c) => c.status === 'failed').length
  const regressions = check.regressions?.length
  const existing = regressions === undefined ? undefined : failed - regressions
  const ids = new Set(cases.map((c) => c.id))
  const missed = check.base?.filter((c) => !ids.has(c.id)).length
  const skipped = cases.filter((c) => c.status === 'skipped').length
  const previous = check.reason === 'REMAINING_FAILURE'
  return list(
    '표준 검증',
    previous ? '기존 실패 있음' : stateLabel(check.status),
    cases.filter((c) => c.status === 'passed').length + '/' + cases.length,
    existing ? '기존 실패 ' + existing : '',
    regressions !== undefined ? '신규 실패 ' + regressions : '',
    skipped ? '건너뜀 ' + skipped : '',
    missed ? '누락 ' + missed : '',
    previous ? '' : check.reason,
  )
}
// Dynamic data never enters a terminal control sequence. Wrap in display cells
// rather than counting UTF-16 units, including Korean filenames and emoji.
export const plain = (s: string) =>
  clean(stripVTControlCharacters(s.replaceAll('\t', '  '))).replace(
    /[\u200b-\u200f\u2028\u2029\u2060-\u206f\ufeff]/gu,
    '',
  )
function span(c: string) {
  if (/\p{Mark}/u.test(c)) return 0
  return /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}|[\u{20000}-\u{3fffd}]/u.test(
    c,
  )
    ? 2
    : 1
}
function fit(value: string, width: number, pad = false) {
  let line = '',
    used = 0
  for (const c of plain(value).replaceAll('\n', ' ')) {
    if (used + span(c) > width) break
    line += c
    used += span(c)
  }
  return line + (pad ? ' '.repeat(Math.max(0, width - used)) : '')
}
function wrap(text: string, width: number) {
  const rows: string[] = []
  for (const source of plain(text).split('\n')) {
    let line = '',
      n = 0
    for (const c of source) {
      const w = span(c)
      if (n + w > width) {
        rows.push(line)
        line = ''
        n = 0
      }
      line += c
      n += w
    }
    rows.push(line)
  }
  return rows
}
function runPanel(s: State, r: RunView, index: number) {
  const byRole=roleColumns(s,r)
  const c = byRole?undefined:candidates(r)[index]
  const authors = c ? candidateAuthors(r,c.id) : []
  const current = c ? authors.find(x=>x.id===c.id) ?? authors[0] : Object.values(r.team?.roles ?? {})[index]
  const attempts=byRole&&current?roleAttempts(r,current.id):[]
  const history=byRole&&s.column===index&&s.historyAttempt
  const role = history?attempts.find(x=>x.attemptId===history):current
  if(history&&!role)return '회차 기록을 찾을 수 없습니다. Esc로 현재 회차에 복귀하세요.'
  const belongs = (id?:unknown) => !id || (c ? authors.some(x=>x.id===id) : !role || role.id===id)
  const name = c?.id ?? role?.id ?? r.route?.provider ?? '실행'
  const headline = list(
    (index === s.column ? '▶ ' : '  ') + (c ? (index+1)+'/'+(r.team?.candidates.length??1)+' ' : '') + name,
    role?.actualModel ?? role?.model ?? r.actualModel ?? r.route?.model,
    c ? (candidateLock(r,c) ? '잠금 · '+stateLabel(c.state)+' · '+candidateLock(r,c) : '검토 가능') : role?.state,
    c&&r.team?.selected === name ? '선택됨' : '',
  )
  const info = [headline]
  if(byRole&&role)info.push(list('역할', '#'+(attempts.indexOf(role)+1)+'/'+attempts.length,
    history?'이전 회차 · 읽기 전용':'현재 회차',role.provider,role.attemptId.slice(0,8)))
  else info.push(testLine(c?.check ?? r.check))
  const total=c?.usageTotal??role?.attemptUsage
  if(!history&&r.team?.usageTotal)info.push('실행 전송 '+r.team.usageTotal.sent+'건 · '+activitySummary(r.team.usageTotal.activity))
  if(total?.activity)info.push(activitySummary(total.activity))
  if(total)info.push(list(c?'후보 작성':history?'이전 시도':'현재 시도','전송 '+total.sent+' · 예약 '+total.reserved+' · 미전송 '+total.unsent,
    '입력 '+(total.input_tokens??'—')+' · 출력 '+(total.output_tokens??'—')+' · 미보고 '+total.unknown))
  if (c) for (const x of authors) {
    const usage = (x.attemptUsage??x.usage) as {input_tokens?:unknown;output_tokens?:unknown}|undefined
    const count = (n:unknown) => typeof n==='number' && Number.isSafeInteger(n) && n>=0 ? n : '미보고'
    info.push(list(x.id, x.provider, x.actualModel ?? x.model,
      x.sourceAttempt ? '재사용' : x.elapsedMs != null ? x.elapsedMs+' ms' : '',
      usage ? '입력 '+count(usage.input_tokens)+' · 출력 '+count(usage.output_tokens) : '사용량 미보고'))
  }
  if (s.panel === 0 && s.live && !history) {
    // Once candidates exist they occupy the columns. Keep other active
    // roles (e.g. the final reviewer) visible beside the selected candidate.
    for (const turn of consoleStatus(s.live, r)) {
      if (c ? index !== s.column : turn.role !== role?.id) continue
      info.push(list(turn.role, turn.provider, turn.model, turn.phase))
    }
  }
  if (s.panel === 0 && s.column === index && r.input.graph && !history) {
    const q = canvasQuestion(s, r)
    if (q) info.push(list('답변 대상', q.id, q.provider, q.question, q.questionExpiresAt))
    else if (!s.live?.controllable && Object.values(r.team?.roles ?? {}).some(x=>x.state === 'question'))
      info.push('이 질문은 PC 웹 캔버스에서 검토하세요.')
  }
  const paths = new Set(c?.groups?.flatMap((g) => g.paths) ?? (byRole?[]:r.review?.changed))
  const updated = r.input.tests?.filter((f) => paths.has(f)).length
  if (updated) info.push('기존 테스트 수정 ' + updated)
  if (s.panel === 1) {
    const prepared = s.patch!==undefined && !byRole && (!c || r.team?.selected===c.id)
    const diff = prepared ? s.patch : (c?.patch ?? role?.patch)
    return [
      ...info,
      prepared ? (r.review ? '최종본 '+r.review.finalHash : '선택 결과 '+r.patchHash) :
        (c?.patchHash ?? role?.patchHash ?? (byRole?'':r.patchHash) ?? ''),
      diff || '아직 표시할 차이가 없습니다.',
    ].join('\n')
  }
  if (s.panel === 2) {
    if (!supports(s, 'hooks')) return headline + '\n이 구성에는 훅 관리가 포함되지 않습니다.'
    if(history&&role)return [...info,'이 회차의 훅 실행 기록',
      ...attemptRows(r,role).filter(x=>x.kind==='hook').map(x=>list(stamp(x.at),x.text))].join('\n')
    const hooks = s.hooks
    const deciding = hooks?.request && r.allowedActions.includes('hook_decision')
    const assigned = hooks?.selected.filter((h) => !('nodeId' in h) || belongs(h.nodeId))
    return [
      headline,
      '실행 기록',
      ...(r.hookEvents ?? [])
        .filter((h) => belongs(h.nodeId)&&(!byRole||!h.nodeId||
          (h.attemptId?h.attemptId===role?.attemptId:attempts.length===1)))
        .map((h) => list(stamp(h.at), h.id, h.status, h.durationMs + ' ms')),
      '선택한 훅',
      hooks?.trust?.trusted?'같은 조건에서 실행 허용 · Ctrl+B 6 승인 회수':'저장한 승인 없음',
      ...(deciding ? [list(
        hooks.drift ? '훅 변경 감지 · Ctrl+B d 이전 고정본 사용 · Ctrl+B n 취소' : '',
        hooks.canTrust && !r.input.automation ? 'Ctrl+B 4 승인 저장' : '',
        hooks.canDisable ? (hooks.drift ? 'Ctrl+B 5 선택 훅 제외' : 'Ctrl+B 5 훅 없이 진행') : '필수 훅 제외 불가',
      )] : []),
      ...(assigned?.map((h) =>
        list(h.id, h.definition?.event, h.definition?.source, 'changed' in h && h.changed ? '변경됨' : ''),
      ) ?? []),
      '설정만 발견한 훅 · 실행 미확인',
      ...(hooks?.configured.map((h) => list(h.name, h.event, h.policy, h.status)) ?? []),
      ...(hooks?.warnings ?? []),
      '제공자 내부 훅은 관측할 수 없습니다.',
    ].join('\n')
  }
  if(byRole&&role){
    const rows=attemptRows(r,role,s.events,s.live?.runId===r.id?s.live.events:undefined)
    return [...info,role.reason,role.question,role.summary,role.sourceAttempt&&'재사용 · '+role.sourceAttempt,
      ...r.team!.reviews.filter(v=>v.roleId===role.id&&v.attemptId===role.attemptId)
        .map(v=>list(v.verdict,v.reason,v.summary)),
      '선택 회차 기록 · 최근 순',
      ...rows.reverse().map(row=>list(stamp(row.at),row.kind,row.route,row.text,row.files?.join(' · '))),
      '실행 '+r.id,'시도 '+role.attemptId].filter(Boolean).join('\n')
  }
  return [
    ...info,
    list(c?.reason, role?.reason, r.reason),
    role?.question ?? r.question,
    role?.summary ?? r.summary,
    ...(r.team?.candidates.length === 1
      ? Object.values(r.team.roles)
          .filter((x) => x !== role)
          .map((x) => list(x.id, x.provider, x.state, x.summary, x.question))
      : []),
    ...(r.team?.reviews ?? []).map((v) => list(v.roleId, v.verdict, v.reason, v.summary)),
    ...(r.trace ?? [])
      .filter((e) => belongs(e.id))
      .map((e) => list(stamp(e.at), e.id, e.state, e.detail)),
    '실행 공통 기록 · 최근 순',
    ...s.events.map((e) => list(stamp(e.at), stateLabel(e.state), e.phase)),
    r.receiptId && '영수증 ' + r.receiptId,
    r.postTest && '적용 후 검사 ' + stateLabel(r.postTest),
    r.rejection?.status === 'pending' && countdown(r.rejection.deadline)+'반려 철회 기한 ' + stamp(r.rejection.deadline),
    '실행 ' + r.id,
    '시도 ' + (c?.attemptId ?? role?.attemptId ?? r.attemptId),
    r.hostSessionId && '세션 ' + r.hostSessionId,
    r.requestKey && '요청 ' + r.requestKey,
  ]
    .filter(Boolean)
    .join('\n')
}
function botPanel(s: State, b: BotView) {
  const entries = botEntries(b),
    selected = entries[s.column]
  const top = [
    list(b.name, '@' + b.slug, b.paused ? '중지' : '활성', b.provider, b.model),
    '← → 항목과 규칙 이동',
  ]
  if (!selected) return [...top, '업무와 규칙이 없습니다.'].join('\n')
  const index = s.column + 1 + '/' + entries.length
  if (selected.kind === 'rule') {
    const r = selected.rule
    return [
      ...top,
      list(index, '자동화', r.name, r.enabled ? '활성' : '꺼짐'),
      list(r.config.kind, r.config.timeZone, '오늘 ' + r.today + '/' + r.config.dailyLimit),
      r.nextAt && '다음 ' + new Date(r.nextAt).toLocaleString('ko-KR'),
      r.reason,
      ...r.logs.map((e) => list(stamp(e.at), e.source, e.status, e.reason, e.runId)),
    ]
      .filter(Boolean)
      .join('\n')
  }
  const i = selected.item
  return [
    ...top,
    list(index, i.title, stateLabel(i.status)),
    i.text,
    i.criteria && '완료 조건 · ' + i.criteria,
    i.question?.text,
    ...(i.question?.choices ?? []).map((x, n) => n + 1 + '. ' + x),
    i.answer && '답변 · ' + i.answer,
    i.question?.deadline && countdown(i.question.deadline)+'철회 기한 ' + stamp(i.question.deadline),
    i.response,
    i.reason,
    i.runId && '연결된 실행 ' + i.runId,
  ]
    .filter(Boolean)
    .join('\n')
}
function countdown(deadline?:string) {
  if(!deadline)return ''
  const seconds=Math.ceil((Date.parse(deadline)-Date.now())/1000)
  return seconds>0 ? seconds+'초 남음 · ' : '기한 종료 · '
}
function available(s: State) {
  if (s.bot) {
    const e = botEntries(s.bot)[s.column]
    if (e?.kind === 'rule')
      return supports(s, 'bot_automations')
        ? e.rule.enabled || !s.bot.paused
          ? 't 규칙 켜기·끄기'
          : '봇 중지 중'
        : ''
    const q = e?.item.question
    return list(
      q && !s.bot.paused ? (q.decisionId ? 'u 답변 철회' : 'e 답변') : '',
      e?.item.runId ? 'g 연결 실행' : '',
    )
  }
  const r = selected(s)?.run
  if (!r) return ''
  if(s.historyAttempt)return '[ ] 회차 이동 · Esc 현재 회차 · 이전 회차에서는 입력할 수 없습니다.'
  const can = (k: string) => r.allowedActions.includes(k)
  const bindings = candidateKeys(r)
  const pending = canvasQuestions(s,r)
  const focus = roleColumns(s,r)?undefined:candidates(r)[s.column]
  const selectable = focus && !candidateLock(r,focus)
  const keys = r.team
    ? candidates(r)
        .slice(0, 2)
        .map((c, i) =>
          !candidateLock(r,c) ? bindings[i] : '',
        )
        .filter(Boolean)
        .join('/')
    : 'a'
  return list(
    r.team ? roleColumns(s,r)?'[ ] 회차 · Tab 후보':'Tab 역할별 기록' : '',
    r.team?.candidates.length && (can('approve') || can('prepare')) ?
      (selectable && can('prepare')?'g 묶음 선택 · ':'')+(selectable?'Enter 현재 후보 검토 · ':'')+'l 번호 선택':'',
    keys && (can('approve') || can('prepare')) ? keys + ' 후보 검토' : '',
    can('reject') ? 'x 반려' : '',
    can('withdraw') ? 'u 반려 철회' : '',
    can('undo') ? 'z 영수증 선택 및 Undo' : '',
    can('recover') ? 'r 복구' : '',
    can('proceed') ? 'f 합류' : '',
    (supports(s,'sessions') && can('revise_turn')) || s.live?.checkRevision?.stateVersion===r.stateVersion
      ? 'e 지시 변경 검토' : '',
    supports(s, 'manual_handoff') && can('handoff') ? 'Enter 셸 · o 편집기 · h 인계' : '',
    canIsolate(s,r) ? 'i 격리 셸 · m 격리 에이전트' : '',
    (supports(s,'hooks')&&can('hook_decision'))||(can('decide')&&toolAccess(r,'cli').allow)
      ? 'd 일회 허용 · n 거절' : can('decide')&&toolAccess(r,'cli').deny?'유료 전송은 PC에서 승인 · n 거절':'',
    (supports(s, 'sessions') && r.questionId && !isPaid(r.route?.provider)) ||
      (supports(s, 'role_retry') &&
        can('retry') &&
        Object.values(r.team?.roles ?? {}).some((x) => x.questionId))
      ? 'e 답변'
      : '',
    s.live?.questions?.length ? 'e 답변 · ] 다음 질문 · v 보류' : '',
    pending.length ? 'e 캔버스 답변 검토' + (pending.length > 1 ? ' · ] 다음 질문' : '') : '',
    s.live?.questions?.length && s.live.sharedAllowed ? 's 공통 답변' : '',
    s.live?.controllable || (supports(s, 'sessions') && !r.team && ((r.state === 'running' && !r.paused) || can('resume')))
      ? 'p 정지·재개'
      : '',
    can('cancel') ? 'c 취소' : '',
  )
}
const help = [
  'Ctrl+B 다음에 명령 키를 누르세요. 일반 입력은 에이전트로 전달되지 않습니다.',
  'Ctrl+B 뒤 w 프로젝트 목록 · Enter 선택 · Ctrl+B 뒤 0 전체 보기',
  '↑ ↓ 또는 j k   프로젝트 실행과 봇 선택',
  '← →   후보, 역할, 봇 업무와 자동화 규칙 선택',
  'Tab 후보·역할 전환   [ ] 역할 회차 이동   Esc 현재 회차로 복귀',
  '1 로그   2 Diff   3 훅   PgUp/PgDn 스크롤',
  '←→로 후보 이동 후 Ctrl+B Enter 검토 · Ctrl+B l 전체 후보 번호로 선택',
  'Ctrl+B g 현재 후보 묶음 번호 선택 · 포함·제외·필수 경로 검토 후 준비',
  'a/b 빠른 후보 선택   선택 전에는 준비만 합니다. 최종본 대조 후 y 승인, n 취소',
  'x 반려   u 10초 안에 반려 또는 봇 답변 철회',
  'z 영수증 끝 6자리로 전체 Undo · 뒤에 공백과 번호로 일부 Undo   r 미완료 복구 확인',
  'd 도구 또는 훅 일회 허용   n 거절   f 최소 성공 후 합류',
  '허용된 경우 4 동일 조건 훅 승인 저장   5 선택 훅 제외   6 저장 승인 회수',
  'p 단독·팀 일시정지·재개   c 실행 취소',
  '] 다음 역할 질문   e 개별 답변   s 공통 답변   v 보류',
  'Enter 셸   o VS Code   h 직접 편집 요청 또는 수집 · PC 사본 전용',
  'i 격리 셸   m 격리 에이전트 · PC 편집 사본에서 한 번 실행',
  '격리 작업은 로컬 Docker 이미지가 필요합니다. 지시를 직접 입력하고 실행과 저장을 따로 확인합니다.',
  'e 질문 답변   t 봇 규칙 켜기·끄기   g 연결 실행 이동',
  'Esc 취소   ? 도움말   q 화면 종료 · 데몬과 작업은 유지됩니다.',
].join('\n')
export function render(s: State, cols: number, height: number, color = true) {
  const width = Math.max(1, cols - 1)
  const accent = (line: string) => (color ? '\x1b[1;36m' + line + '\x1b[0m' : line)
  if (width < 39 || height < 10) return fit('창을 넓혀 주세요 · q 종료', width)
  const item = selected(s),
    r = item?.run,
    screen = s.choice ?? s.draft
  const bodyHeight = height - 5
  const left = width >= 80 && !screen && !s.help ? Math.min(31, Math.floor(width / 4)) : 0
  const pane = width - (left ? left + 3 : 0)
  const split = !!r && !screen && !s.help && pane >= 71 && panelCount(s) > 1
  const size = split ? Math.floor((pane - 3) / 2) : pane
  const first = split ? Math.min(s.column, panelCount(s) - 2) : s.column
  const contents = (index: number) => {
    if (s.help) return help
    if (s.choice) return s.choice.detail
    if (s.draft) return [s.draft.question, '', s.draft.text || '입력 대기 중'].join('\n')
    if (s.projects) return ['프로젝트 선택','',item?.dir??'현재 실행 또는 봇이 있는 폴더가 없습니다.',item?.name??'',
      '', '↑ ↓ 탐색 · Enter 열기 · Ctrl+B 후 0 전체 보기'].join('\n')
    if (s.bot) return botPanel(s, s.bot)
    const q = s.live?.questions?.find(x=>x.questionId===s.liveQuestion)
    const live = !s.historyAttempt && s.live?.controllable && s.live.runId === r?.id && !index && s.panel===0
      ? ['팀 · '+liveStatus(s.live).phase,q && ('['+q.role+'] '+q.question+' · '+q.expiresAt),''].filter(x=>x!==undefined).join('\n') : ''
    return r
      ? live + runPanel(s, r, index)
      : `진행할 항목이 없습니다. ${pcCommand} run 또는 PC 캔버스에서 실행을 시작하세요.`
  }
  const lines = wrap(contents(first), size)
  const other = split ? wrap(contents(first + 1), size) : []
  const max = Math.max(0, lines.length - bodyHeight, other.length - bodyHeight)
  s.scroll = Math.max(0, Math.min(s.scroll, max))
  const index = s.rows.findIndex((x) => x.id === s.id)
  const start = Math.max(0, Math.min(s.rows.length - bodyHeight, index - Math.floor(bodyHeight / 2)))
  const position = index >= 0 ? index + 1 + '/' + s.rows.length : ''
  const out = [
    accent(
      fit(
        list(
          'DayDream ' + version, s.projects?'프로젝트':s.projectDir?basename(s.projectDir):'전체 · ^B w',
          s.offline ? '연결 끊김' : 'PC',
          position,
          screen?.title ??
            (s.help ? '도움말' : s.bot ? '개인 봇' : (r?.team?(roleColumns(s,r)?'역할 · ':'후보 · '):'')+['1 실행 로그', '2 Diff', '3 훅'][s.panel]),
          max ? '줄 ' + (s.scroll + 1) + '/' + (max + 1) : '',
        ),
        width,
      ),
    ),
    fit(list(item?.name, r && stateLabel(r.state), item?.dir), width),
  ]
  for (let i = 0; i < bodyHeight; i++) {
    const entry = s.rows[start + i]
    let line = ''
    if (left) {
      const mark = entry?.id === s.id
      const row = entry
        ? list(
            (mark ? '▶ ' : '  ') + (entry.bot ? '봇 ' : basename(entry.dir) + ' '),
            (entry.run ? stateLabel(entry.run.state) : '') + ' ' + entry.name,
          )
        : ''
      const label = fit(row, left, true)
      line += (mark ? accent(label) : label) + ' │ '
    }
    line += fit(lines[s.scroll + i] ?? '', size, split)
    if (split) line += ' │ ' + fit(other[s.scroll + i] ?? '', size)
    out.push(line)
  }
  out.push(
    fit(
      s.message || (s.request && '요청 키 ' + s.request) || '읽기 전용 로그 · 일반 입력은 전달되지 않습니다.',
      width,
    ),
  )
  out.push(
    fit(
      s.busy
        ? '처리 중 · 중복 요청 차단'
        : s.choice
          ? countdown(s.choice.watch?.deadline)+s.choice.confirm
          : s.draft
            ? 'Enter 검토 · Esc 취소'
            : s.help
              ? '? 돌아가기'
              : available(s),
      width,
    ),
  )
  out.push(
    accent(
      fit(
        s.choice
          ? 'y 확인   n 취소   PgUp/Dn 검토'
          : s.prefix
            ? 'Ctrl+B · 명령 대기 중'
            : 'Ctrl+B 명령   ↑↓ 항목   ←→ 이동   Tab 후보/역할   1/2/3 화면   ? 도움말   q 종료',
        width,
      ),
    ),
  )
  return out.join('\r\n')
}

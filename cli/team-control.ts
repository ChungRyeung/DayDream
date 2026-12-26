import { clean, looksSecret, type Run } from '../shared/contracts.ts'
import type { connect } from './client.ts'
import type { WorkflowTTY } from '../daemon/workflow-tty.ts'
import type { RevisionOption } from '../daemon/revision-scope.ts'

export type LiveQuestion = {
  role: string
  attempt: string
  questionId: string
  question: string
  expiresAt: string
}
export type Live = {
  runId: string
  events?: import('../web/attempts.js').TransferEntry[]
  revision: number
  controllable: boolean
  paused: boolean
  pausing?: boolean
  draining?: string[]
  sharedAllowed?: boolean
  sharedRecipients?: string[]
  checkRevision?: {stateVersion:number;options:RevisionOption[]}
  questions?: LiveQuestion[]
  console?: Partial<ReturnType<WorkflowTTY['snapshot']>>
}
type Turn = ReturnType<WorkflowTTY['snapshot']>['turns'][number]
function turnLabel(turn: Turn) {
  if (turn.changing) return '요청 전환 중'
  if (turn.editing) return 'PC에서 직접 편집 중'
  if (turn.interactive) {
    if (!turn.attached) return 'PC에서 CLI 연결 대기'
    return turn.placed ? 'CLI 작업 전달됨 · 결과 채택 대기' : 'CLI 연결됨 · 작업 입력 대기'
  }
  if (turn.excerpt) return 'PC에서 발췌 승인 대기'
  if (turn.steering) return '현재 턴에 지시 전달 중'
  if (turn.steerable) return 'PC에서 현재 턴에 지시 가능'
  return turn.live ? '연결된 턴 실행 중' : '자동 실행 중'
}
// Use the same run, role and attempt as the PC canvas. Only report a
// summary here. Never mirror a terminal buffer, edit path or tool preview.
export function consoleStatus(v: Live, r: Pick<Run, 'id' | 'team'>) {
  const tty = v.console
  if (!tty || !v.controllable || v.runId !== r.id || !r.team) return []
  return Object.values(r.team.roles).flatMap(role => {
    const turn = tty.turns?.find(t => t.role === role.id)
    if (turn && turn.attempt !== role.attemptId) return []
    const phase = turn ? turnLabel(turn)
      : tty.armed?.includes(role.id) ? 'CLI 연결 예약'
      : tty.pendingNative?.includes(role.id) ? '현재 턴 연결 예약' : ''
    if (!phase) return []
    return [{ role: role.id, attempt: role.attemptId, call: turn?.call, phase,
      provider: turn?.provider ?? role.provider, model: turn?.model ?? role.model }]
  })
}
export function liveStatus(v: Live, r?: Pick<Run, 'id' | 'team'>) {
  const phase = v.pausing ? '정지 중 · ' + (v.draining ?? []).join(', ')
    : v.paused ? '정지됨' : v.controllable ? '진행 중' : '제어 종료 또는 제한'
  return { runId: v.runId, revision: v.revision, phase, questions: v.questions ?? [],
    ...(v.checkRevision ? {checkRevision:v.checkRevision} : {}),
    ...(r && v.console ? { console: { revision: v.console.revision, roles: consoleStatus(v,r) } } : {}) }
}
export function answerBody(v: Live, q: LiveQuestion, mode: string, text = '') {
  if (!v.controllable || Date.parse(q.expiresAt) <= Date.now()) throw Error('STALE_QUESTION')
  const base = { revision: v.revision, role: q.role, questionId: q.questionId, attempt: q.attempt }
  if (mode === 'defer') return { ...base, action: 'deferRole' }
  text = text.trim()
  if (!text || text.length > 1536 || looksSecret(text) || clean(text) !== text)
    throw Error('비밀값과 제어 문자가 없는 1~1536자 답변을 입력하세요.')
  return { ...base, action: 'answerRole', text, scope: mode === 'shared' ? 'shared' : 'role' }
}
export function audience(r: Pick<Run, 'team'>) {
  return Object.values(r.team?.roles ?? {}).map(a=>[a.id, a.provider, a.model].filter(Boolean).join(' · ')).join('\n')
}
export const sharedConsent = '위 역할에 공통 답변을 전달하고 영향을 받는 기존 결과를 무효화할 수 있습니다. 동의하십니까?'
export async function teamControl(
  client: Awaited<ReturnType<typeof connect>>, base: string, args: string[],
  prompt: (s: string) => Promise<string>, confirm: (s: string) => Promise<boolean>,
  print: (value: unknown) => void,
) {
  const [mode, key] = args
  const url = base + '/live'
  const [v,r] = await Promise.all([client.api<Live>(url), client.api<Run>(base)])
  if (!r.team || v.runId !== r.id) throw Error('TEAM_REQUIRED')
  if (!args.length) return print(liveStatus(v, r))
  if (!v.controllable) throw Error('LIVE_CONTROL_CLOSED')
  if (mode==='revise') {
    const plan=v.checkRevision
    const pick=plan?.options[Number(key)-1]
    if (!plan || !pick || plan.stateVersion!==r.stateVersion) throw Error('STALE_LIVE_CONTROL')
    console.error(clean([r.input.dir,r.input.goal,'수신 대상',...pick.recipients,
      '유지 · '+(pick.preserve.join(', ')||'없음'),'재검사 · '+pick.invalidate.join(', '),
      '기본 호출 '+pick.calls+'회 · 기존 예산 한도 유지'].join('\n')))
    const text=(await prompt('변경할 지시 > ')).trim()
    if (!text || text.length>1536 || clean(text)!==text || looksSecret(text)) throw Error('INVALID_INPUT')
    if (await confirm('기존 검사와 승인을 만료하고 변경한 역할을 다시 배정할까요?'))
      return print(liveStatus(await client.send<Live>(url,{revision:v.revision,stateVersion:r.stateVersion,
        action:'reviseCheck',text,audience:pick.digest}),r))
    return
  }
  if (mode === 'pause' || mode === 'resume') {
    if (args.length !== 1) throw Error('INVALID_COMMAND')
    return print(liveStatus(await client.send<Live>(url, { revision:v.revision, action:mode }), r))
  }
  const q = v.questions?.find(x=>x.questionId===key)
  if (!q) throw Error('STALE_QUESTION')
  console.error(clean([r.input.dir,r.input.goal,q.role,q.question,q.expiresAt].join('\n')))
  if (mode === 'shared') {
    if (!v.sharedAllowed) throw Error('공통 답변이 제한된 실행입니다.')
    console.error(clean(audience(r) + '\n대상 ' + (v.sharedRecipients ?? []).join(', ')))
  }
  const text = mode === 'defer' ? '' : await prompt('답변 > ')
  const body = answerBody(v,q,mode,text)
  if (await confirm(mode === 'shared' ? sharedConsent : mode === 'defer' ? '응답을 보류할까요?' : '이 역할에 답변하고 다시 요청할까요?'))
    return print(liveStatus(await client.send<Live>(url,body), r))
}

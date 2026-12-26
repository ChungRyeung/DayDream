import { e, clock, opt, chip, fold, label, errorText, icon, pathInfo } from './ui.js'
import { recipients } from './automations.js'
import { act, check, field, heading, note, actions, form } from './bot-views.js'

const kinds = {
  cron: '일정 · Cron',
  interval: '일정 · 간격',
  checkup: '둘러보기',
  event: 'GitHub · Bitbucket 이벤트',
  memory: '기억 정리',
}
const triggers = { always: '항상 진행', changed: '변경이 있을 때만', tests: '테스트 통과 시', failed_tests: '테스트 실패 시에만',registered:'PC에 등록한 조건이 참일 때' }
const githubEvents = {
  issue_comment: '내 이슈·PR 새 댓글',
  issue_opened: '내가 연 새 이슈',
  pull_opened: '내가 연 새 PR · 동일 저장소',
  workflow_failure: '내 GitHub Actions 실행 실패',
  bitbucket_pr:'Bitbucket Cloud · 내 새 PR · 서명 웹훅 전용',
}
const results = { launched: '실행 시작', needs_response: '내 응답 필요', pending: '대기 중' }
const sources = {
  schedule: '일정',
  answer: '답변 확정',
  manual: '지금 실행',
  cron: '일정',
  memory: '기억 정리',
  interval: '일정 간격',
  checkup: '둘러보기',
  event: '이벤트 조회',
  webhook: '웹훅',
  poll: '주기 조회',
  replay: '이벤트 재실행',
}
const byKey = (map, k) => (Object.hasOwn(map, k) ? e(map[k]) : label(k))
function timing(config) {
  const c = config
  if(c.eventType==='bitbucket_pr')return 'Bitbucket · '+c.repo+' · 내 새 PR을 받을 때'
  if (c.kind === 'cron') return c.cron
  if (c.kind === 'memory') return '새 대화가 있을 때 다음 날 03시 이후'
  return c.minutes + '분마다' + (c.repo ? ' · ' + c.repo + ' · ' + githubEvents[c.eventType || 'issue_comment'] : '')
}
function date(value, zone) {
  if (!value) return '—'
  return e(
    new Date(value).toLocaleString('ko-KR', {
      timeZone: zone,
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }),
  )
}
function logStats(r) {
  if (!r.logs.length) return ''
  const entries = r.logs.filter((log) => r.config.kind !== 'event' || log.event)
  const totals = (status) => entries.filter((log) => log.status === status).length
  const success = totals('success'), failure = totals('failed')
  const rate = success + failure ? Math.round(100 * success / (success + failure)) + '%' : '집계 대기'
  const polls = r.logs.filter((log) => r.config.kind === 'event' && !log.event)
  return note('보관 기록 · 성공 ' + success + ' · 실패 ' + failure + ' · 건너뜀 ' + totals('skipped') +
    ' · 결과 미확인 ' + totals('unknown') + ' · 성공률 ' + rate + ' (성공·실패 기준)') +
    (polls.length ? note('별도 이벤트 조회 ' + polls.length + '회 · 조회 실패 ' +
      polls.filter((log) => log.status === 'failed').length + '회') : '')
}
function workload(logs) {
  const seen=new Set()
  let totalMs=0,calls=0,cost=0,priced=0,input=0,output=0,unknown=0
  for(const row of logs) {
    if(!row.runId||seen.has(row.runId))continue
    seen.add(row.runId)
    totalMs+=row.roleMs??0
    calls+=row.calls??0
    input+=row.usage?.input??0
    output+=row.usage?.output??0
    unknown+=row.usage?.unknown??0
    if(Number.isFinite(row.estimatedWon)){priced++;cost+=row.estimatedWon}
  }
  if(!seen.size)return ''
  return note('실행 '+seen.size+'건 · 역할 누적 '+(totalMs/1000).toFixed(1)+'초 · 호출 '+calls+
    '회 · 입력 '+input.toLocaleString()+' / 출력 '+output.toLocaleString()+
    '토큰'+(unknown?' · 미보고 '+unknown+'회':'')+
    (priced?' · 단가 지정 '+priced+'건 약 '+cost.toLocaleString('ko-KR',{maximumFractionDigits:1})+'원':' · 비용 미지정'))
}
function byType(rules) {
  const reports=Object.entries(kinds).flatMap(([kind,title])=>{
    const logs=rules.filter(r=>r.config.kind===kind).flatMap(r=>r.logs)
    const body=workload(logs)
    return body?[heading(title)+body]:[]
  })
  return reports.length?fold('업무 유형별 사용량과 추정 비용',reports.join('')+
    note('현재 규칙 유형으로 보관 기록을 분류합니다. 재사용 역할은 제외합니다. 동시 처리 시간은 역할별로 합산하며 비용은 사용자가 지정한 단가로 계산합니다.')):''
}
function scopeSummary(bot) {
  if (!bot.rules.length) return ''
  const enabled = bot.rules.filter(r => r.enabled)
  const active = bot.paused || bot.inferenceBlocked ? [] : enabled
  const external = active.filter(r => r.config.kind === 'event')
  const prechecks = active.filter(r => ['tests','failed_tests','registered'].includes(r.config.precheck))
  const memory = active.filter(r => r.config.kind === 'memory' || r.config.useMemory)
  const entries = bot.rules.flatMap(r => r.logs)
  const waiting = entries.filter(x => x.status === 'queued' || x.status === 'pending').length
  const unknown = entries.filter(x => x.status === 'unknown')
  const latest = unknown.filter(x => x.runId).sort((a,b) => b.at.localeCompare(a.at))[0]
  return `<section class="bt-card">
    ${heading('현재 봇의 무인 실행 범위')}
    ${actions(chip('timer','활성 ' + active.length + ' / 설정상 켜짐 ' + enabled.length) +
       chip('branch','외부 이벤트 ' + external.length) + chip('list','자동 사전 검사 ' + prechecks.length) +
       chip('file','기억 사용 ' + memory.length))}
    ${note('최근 보관 기록 기준 · 대기 및 처리 중 ' + waiting + '건 · 결과 미확인 ' + unknown.length + '건')}
    ${unknown.length ? note('재실행 전에 이전 실행과 실제 작업 폴더를 확인하세요. 응답이 없더라도 일부 작업은 이미 실행됐을 수 있습니다.', 'ask') : ''}
    ${latest ? act('open-run','최근 미확인 실행 열기','next','tiny',latest.runId) : ''}
    ${external.length ? fold('외부 이벤트 수신 범위', external.map(({config:c,name}) =>
      note(name + ' · ' + timing(c) + ' · ' +
        (c.eventType === 'bitbucket_pr' ? '서명 웹훅 전용' : 'GitHub 주기 조회 · 설정 시 서명 웹훅도 수신'))).join('') +
      note('설정된 대상입니다. 실제 연결 상태는 각 규칙의 조회·발동 기록에서 확인하세요.'),true) : ''}
    ${note('캔버스 규칙 전체 중지와 별개로 동작합니다. 이 봇의 발동을 막으려면 봇을 중지하거나 해당 규칙을 끄세요. 이미 시작된 실행은 상세 화면에서 확인하세요.')}
  </section>`
}
function ruleCard(r, b) {
  const c = r.config
  const ready = r.enabled && !b.paused && !b.inferenceBlocked
  return `<article class="bt-card">
  <div class="bt-row">
  <div class="bt-title">${icon(c.kind === 'event' ? 'branch' : c.kind === 'memory' ? 'moon' : 'timer')}<h3>${e(r.name)}</h3></div>
  <span class="${ready ? 'ok' : 'muted'}">${ready ? '활성' : r.enabled ? '봇 중지 중' : '꺼짐'}</span></div>
  ${note([kinds[c.kind], timing(c), c.timeZone, triggers[c.precheck]].join(' · '))}
  ${actions(
    (ready && r.nextAt ? chip('timer', '다음 ' + date(r.nextAt, c.timeZone)) : '') +
      chip('list', '오늘 ' + (r.today ?? 0) + ' / ' + c.dailyLimit) +
      (c.dailyCalls?chip('timer','호출 예약 '+(r.todayCalls??0)+' / '+c.dailyCalls):'')+
      (c.version ? chip('flow', '워크플로우 v' + c.version) : '') +
      (c.useMemory ? chip('file', '기억 포함') : '') +
      (r.localOnly ? chip('lock', '로컬 전용') : ''),
  )}
  ${logStats(r)}
  ${workload(r.logs)}
  ${r.reason ? note(errorText(r.reason), 'ask') : ''}
  ${actions(
    (ready && c.eventType!=='bitbucket_pr' ? act('run', '지금 실행', 'play', 'tiny', r.id) : '') +
      (r.enabled || (!b.paused && !b.inferenceBlocked)
        ? act('toggle', r.enabled ? '끄기' : '켜기', r.enabled ? 'pause' : 'play', 'tiny', r.id)
        : '') +
      (!b.paused && !b.inferenceBlocked
        ? act('edit-rule', '수정·재승인', 'settings', 'tiny plain', r.id)
        : ''),
  )}
  ${fold(
    '실행 기록 · ' + r.logs.length,
    r.logs
      .map(
        (log) => `<div class="bt-log">
   <div class="bt-row"><b>${byKey(results, log.status)}</b><small>${byKey(sources, log.source)} · ${clock(log.at)}</small></div>
   ${log.reason ? note(errorText(log.reason)) : ''}
   ${note('규칙 v' + log.version + ' · 예정 ' + date(log.scheduledAt, c.timeZone) + ' · ' + c.timeZone + (log.replayOf ? ' · 원 회차 ' + log.replayOf : ''))}
   ${log.event ? fold('외부 참고 자료 · ' + log.event.repo + ' · ' + log.event.id, `<pre>${e([log.event.url, log.event.body].join('\n'))}</pre>`) : ''}
   ${actions(
     (log.runId ? act('open-run', '실행 상세', 'next', 'tiny', log.runId) : '') +
       (ready && log.replayable && !log.replayOf
         ? act('replay', '이 이벤트 다시 실행', 'redo', 'tiny', r.id, `data-log="${e(log.id)}"`)
         : ''),
   )}
   </div>`,
      )
      .join('') || note('아직 실행 기록이 없습니다.'),
  )}
 </article>`
}
export function rules(b) {
  const drafts = b.files.drafts ?? []
  return (
    heading(
      '자동화 · ' + b.rules.length,
      b.paused || b.inferenceBlocked ? '' : act('add-rule', '자동화 추가', 'plus', 'primary'),
    ) +
    (b.inferenceBlocked
      ? note('봇 설정에서 허용된 로컬 모델로 변경하고 자동화를 다시 검토하세요.', 'ask')
      : '') +
    note(
      b.paused
        ? '봇을 재개하면 켜 둔 규칙의 미래 일정이 다시 시작됩니다.'
        : '일정, GitHub와 Bitbucket 이벤트, 읽기 전용 둘러보기와 기억 정리를 설정할 수 있습니다.',
    ) +
    (b.resourceLimits?note('PC 전체 봇 작업 '+b.resourceLimits.total+'개 · 봇마다 '+b.resourceLimits.perBot+'개까지 동시 배정'):'')+
    scopeSummary(b)+
    byType(b.rules)+
    (b.rules.map((r) => ruleCard(r, b)).join('') ||
      `<div class="bt-empty">${icon('timer', 28)}<h3>자동화할 업무를 선택하세요</h3>
 ${note('저장한 흐름의 버전을 고정하고 다음 실행 시각과 전달 범위를 검토하세요.\n기억 정리는 별도의 워크플로우 없이 설정할 수 있습니다.')}</div>`) +
    (drafts.length
      ? heading('가져온 초안 · 모두 꺼짐') +
        note('내용을 검토하고 새 규칙을 직접 설정하세요. 가져온 명령과 외부 연결은 실행되지 않습니다.') +
        drafts.map((d) => fold(d.name, note(d.source) + `<pre>${e(d.text)}</pre>`)).join('')
      : '')
  )
}
export function ruleForm(b, flows, rule, webhook) {
  const c = rule?.config ?? {}
  const zones = [
    ...new Set([
      'Asia/Seoul',
      'UTC',
      Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(Intl.supportedValuesOf?.('timeZone') ?? []),
    ]),
  ]
  const selected = flows.find((f) => f.id === c.flowId) ?? flows[0]
  return form(
    heading(rule ? '자동화 수정' : '자동화 추가') +
      note(
        '모든 분기와 하위 흐름에 검증된 로컬 모델만 지정하세요. 캔버스의 Gemma 로컬 협업을 저장해 사용할 수 있습니다.',
      ) +
      `<label>시작 조건<select name="kind">${Object.entries(kinds)
        .map(([k, title]) => opt(k, title, c.kind, b.localOnly && k === 'event'))
        .join('')}</select></label>
 <div class="bt-stack" data-kinds="cron">
 ${field('cron', 'Cron 식', c.cron || '0 9 * * 1-5', 'required maxlength="96"')}
 ${note('분, 시, 일, 월, 요일 순서입니다. 예시 0 9 * * 1-5는 평일 오전 9시입니다.')}
 </div>
 <div class="bt-stack" data-kinds="interval checkup event">
 ${field('minutes', '조회 또는 실행 간격 (분)', c.minutes ?? 240, 'type="number" min="1" max="10080" required')}
 </div>
 <div class="bt-stack" data-kinds="event">
 ${field('repo', '저장소', c.repo, 'required placeholder="owner/repo" spellcheck="false"')}
 <label>서비스와 이벤트<select name="eventType">${Object.entries(githubEvents).map(([k, title]) => opt(k, title, c.eventType)).join('')}</select></label>
 ${note('Bitbucket은 PC에서 등록한 저장소와 계정 UUID를 사용합니다. 서명한 새 PR만 처리하며 조회 간격을 사용하지 않습니다.')}
 ${note('PC에서 gh auth login으로 연결하세요. 새 이슈·PR은 번호와 링크만 참고합니다. CI는 같은 저장소에서 직접 시작한 실패를 50건씩 나누고 오래된 실행의 재시도까지 순회합니다.')}
 ${note(webhook ? '웹훅 수신 포트가 열려 있습니다. 설정한 서비스의 경로만 연결하세요.' : 'GitHub는 주기 조회를 사용할 수 있습니다. Bitbucket은 PC 웹훅 설정이 필요합니다.', webhook ? 'ok' : '')}
 </div>
 <div data-kinds="checkup">${note('읽기 전용 워크플로우만 연결할 수 있습니다. 변경이 없으면 대화와 알림 없이 이력만 남깁니다.')}</div>
 <div data-kinds="memory">${note('새 대화가 있으면 다음 날 03시 이후 첫 기회에 기존 기억과 선별한 대화만 모델로 보냅니다. 도구를 사용하지 않습니다. ' + (b.mode === 'ask' ? '응답함에서 검토한 뒤 저장합니다.' : '검사를 통과하면 MEMORY.md만 자동 갱신합니다.'))}</div>
 <div class="bt-grid">
 ${field('timeZone', '시간대', c.timeZone ?? 'Asia/Seoul', 'required list="bt-zones"')}
 <datalist id="bt-zones">${zones.map((z) => opt(z, z)).join('')}</datalist>
 ${field('dailyLimit', '하루 최대 회차', c.dailyLimit ?? 4, 'required type="number" min="1" max="24"')}
 ${field('dailyCalls','하루 호출 예약 한도 · 선택',c.dailyCalls??'','type="number" min="1" max="2400" step="1"')}
 ${field('wonPerHour','역할 1시간당 추정 원가 · 원 · 선택',c.wonPerHour??'','type="number" min="0" max="100000000" step="1"')}
 </div>
 ${note('호출 한도는 실행 전에 회차 최대 호출 수만큼 차감합니다. 사용하지 않은 몫은 그날까지 돌아오지 않습니다. 원가는 보고용 추정치입니다.')}
 <div class="bt-stack" data-kinds="cron interval checkup event">
 <div class="bt-grid">
 <label>저장된 워크플로우<select name="flowId" required>${flows.map((f) => opt(f.id, f.name, selected?.id, false).replace('<option ', `<option data-version="${Number(f.version)}" `)).join('') || opt('', '캔버스에서 먼저 저장하세요', '')}</select></label>
 ${field('version', '고정 버전', c.version ?? selected?.version, `type="number" min="1" max="${Number(selected?.version ?? 1)}" required`)}
 </div>
 ${note('봇과 작업 폴더가 같은 워크플로우를 지정하세요. 이후 캔버스에서 수정해도 고정한 버전으로 실행합니다.')}
 ${check('useMemory', '역할과 활성 스킬 외에 장기 기억도 전달', c.useMemory)}
 </div>
 <div data-kinds="cron interval event"><label>실행 전 확인<select name="precheck">${Object.entries(triggers)
   .map(([k, t]) => opt(k, t, c.precheck))
   .join('')}</select></label>
 ${field('condition','등록한 조건 이름 · 해당 방식에서만 사용',c.condition??'','placeholder="changed-code" maxlength="48" spellcheck="false"')}
 ${note('PC에 등록한 조건은 파일 이름·크기, 변경 여부와 발동 유형만 받습니다. 별도 검토 후 사용하세요.')}
 ${note('사전 검사에는 내장 Node 또는 PC에 미리 지정한 네트워크 차단 이미지의 pytest·Vitest만 사용합니다. 테스트 파일이나 실행기 설정이 바뀌면 다시 승인하세요.')}</div>
 ${note('PC 휴면 중 놓친 활성 회차는 한 번으로 합칩니다. 명시적으로 꺼 둔 기간에는 실행되지 않습니다.')}
 <div id="bt-preview"></div>`,
    'preview-rule',
    '다음 실행과 권한 검토',
    'rules',
    'next',
  )
}
export function ruleInput(data) {
  const kind = data.get('kind')
  const c = {
    kind,
    timeZone: data.get('timeZone').trim(),
    dailyLimit: Number(data.get('dailyLimit')),
    precheck: kind === 'memory' ? 'always' : kind === 'checkup' ? 'changed' : data.get('precheck'),
    useMemory: kind !== 'memory' && data.has('useMemory'),
  }
  if (kind !== 'memory')
    Object.assign(c, { flowId: data.get('flowId'), version: Number(data.get('version')) })
  if(data.get('dailyCalls'))c.dailyCalls=Number(data.get('dailyCalls'))
  if(data.get('wonPerHour'))c.wonPerHour=Number(data.get('wonPerHour'))
  if(c.precheck==='registered')c.condition=(data.get('condition')||'').trim()
  if (kind === 'cron') c.cron = data.get('cron').trim()
  if (['checkup', 'event', 'interval'].includes(kind)) c.minutes = Number(data.get('minutes'))
  if (kind === 'event') {
    c.repo = data.get('repo').trim()
    const eventType = data.get('eventType')
    if (eventType !== 'issue_comment' && Object.hasOwn(githubEvents, eventType)) c.eventType = eventType
  }
  return c
}
export function reviewRule(b, c, p) {
  return `<div class="bt-card bt-review">
 ${heading(p.name)}
 ${pathInfo('작업 폴더', b.dir)}
 ${note([kinds[c.kind], timing(c), c.timeZone, '하루 ' + c.dailyLimit + '회 이내'].join(' · '))}
 ${heading(c.eventType==='bitbucket_pr'?'서명 웹훅으로만 시작':'다음 회차 · ' + c.timeZone)}
 ${c.dailyCalls?note('하루 최대 모델 호출 예약 '+c.dailyCalls+'회'):''}
 ${c.wonPerHour===undefined?'':note('역할별 누적 시간당 추정 원가 '+c.wonPerHour+'원')}
 ${actions(p.nextSlots.map((s) => chip('timer', date(s, c.timeZone))).join(''))}
 ${p.source ? note('연결 계정 · ' + p.source.login + ' / ' + p.source.repo) : ''}
 ${c.kind === 'event' ? note(c.eventType === 'bitbucket_pr'
   ? '서명된 새 PR 이벤트를 받습니다. 모델은 이 PC에서 실행하며 외부 이벤트 수신에는 별도 웹훅 설정이 필요합니다.'
   : '이벤트 조회는 GitHub와 통신합니다. 모델은 이 PC에서 실행합니다. 같은 규칙의 동일 이벤트는 조회와 웹훅으로 함께 도착해도 한 번만 대기열에 등록합니다.', 'ask') : ''}
 ${note('모델 · ' + p.models.join(' · '))}
 ${
   p.details
     ? `${note('회당 모델 호출 최대 ' + p.details.maxCalls + '회 · 동시 ' + p.details.maxParallel + '개 · 이 PC의 검증된 로컬 모델만 사용')}
 <p>${e(p.details.goal)}</p>${recipients(p.details)}`
     : ''
 }
 ${
   c.kind !== 'memory'
     ? fold(
         '봇 역할과 활성 스킬',
         `<pre>${e(b.role)}</pre>` +
           b.skills
             .filter((skill) => skill.enabled)
             .map((skill) => fold(skill.name, `<pre>${e(skill.text)}</pre>`))
             .join(''),
       )
     : ''
 }
 ${c.kind === 'memory' || c.useMemory ? fold('전달할 장기 기억', `<pre>${e(b.memory || '없음')}</pre>`) : ''}
 ${p.files.length ? fold('전달할 파일 · ' + p.files.length, `<pre>${e(p.files.join('\n'))}</pre>`, true) : ''}
 ${note(c.kind === 'memory' ? '기존 기억과 선별한 대화를 전달합니다.' : '봇의 역할과 활성 스킬' + (c.useMemory ? ', 장기 기억' : '') + '을 전달합니다. 질문이 있으면 답변을 기다립니다. 원본 적용에는 별도 승인이 필요합니다.')}
 ${p.details?.precheck ? fold(triggers[c.precheck] + ' · 사전 검사',
    `<pre>${e(p.details.precheck.command.join('\n'))}</pre>` +
    (p.details.precheck.source?`<pre>${e(p.details.precheck.source)}</pre>`:'')+
    note('테스트와 실행기 식별값 · ' + p.details.precheck.fingerprint), true) : ''}
 ${['tests', 'failed_tests'].includes(c.precheck) ? check('allowTests', '사전 확인 때마다 승인한 테스트를 최신 파일 사본으로 실행합니다. 제한 시간은 60초입니다.') : ''}
 ${c.precheck==='registered'?check('allowTests','위 조건을 실행마다 권한이 제한된 별도 프로세스에서 평가하도록 허용합니다.'):''}
 ${note('매회 승인 범위의 최신 자료를 이 PC의 로컬 모델에 전달합니다. 개인 구독 CLI는 사용하지 않습니다.', 'ask')}
 ${check('consent', '이 범위 내 미래 회차의 자동 실행과 모델 전송을 승인합니다.')}
 ${actions(act('save-rule', '승인하고 켜기', 'tick', 'primary'))}</div>`
}

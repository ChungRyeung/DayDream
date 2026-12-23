import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as pause } from 'node:timers/promises'
import {
  active,
  assignment,
  clean,
  prepareInput,
  retryInput,
  lineComment,
  roleId,
  teamInput,
  version,
  type Role,
  type TeamInput,
  id,
  runInput,
  selection,
  probeInput,
  type Run,
  type Event,
  type Review,
  type ReceiptView,
} from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { acknowledge, connect, pending, up } from './client.ts'
import { launchUi } from './ui.ts'
import { executeFlow, parseFlowCommand } from './flow.ts'
import { executeBot } from './bot.ts'
import { commandGuide, commands, exits } from './commands.ts'
import { readLease, validateLease, openLease } from './manual.ts'
import { pair, remoteOptions, rotate, terminal } from './remote.ts'

const help = `DayDream · 개인용 ${version} · 원본 변경은 최종 승인 후 실행

  .\\daydream.cmd                            웹 앱 열기 · 더블클릭으로도 실행
  .\\daydream.cmd tui                        전체 화면 터미널 · Ctrl+B 뒤에 명령 키
    ↑↓ 실행과 봇, ←→ 후보, 1/2/3 로그·Diff·훅, a/b 검토, x 반려, u 철회, ? 도움말, q 종료
  .\\daydream.cmd --json                     실행과 응답 대기 현황 조회
  .\\daydream.cmd --version                  버전 확인

  .\\daydream.cmd ui [--no-open]               집중 화면 시작 · 60초 동안 한 번만 쓸 수 있는 주소
  .\\daydream.cmd flow list                      캔버스 목록
  .\\daydream.cmd flow load <ID> [--version N]  배선 JSON 조회
  .\\daydream.cmd flow history <ID>             저장 버전 목록
  .\\daydream.cmd flow compare <ID> --from 1 --to 2
  .\\daydream.cmd flow copy <ID> [--version N] [--name "새 이름"]
  .\\daydream.cmd flow save <파일.json> [--id ID --version 현재번호] [--name "이름"]
  .\\daydream.cmd flow validate <ID 또는 파일.json> [--version N]     노드·포트 오류 점검
  .\\daydream.cmd flow plan <ID 또는 파일.json> [--version N]         수신자·실행 순서 확인
  .\\daydream.cmd flow run <ID 또는 파일.json> [--version N] [--preview|--send|--confirm 지문] [--watch]
  .\\daydream.cmd up | status | doctor [--dir "프로젝트"] | down
  .\\daydream.cmd up --remote-origin https://기기.네트워크.ts.net [--remote-port 8766]
  .\\daydream.cmd pair                         터미널에서 QR 발급과 6자리 대조 후 휴대폰 연결
  .\\daydream.cmd token rotate                 확인 후 모든 원격 기기와 대기 QR 회수
  .\\daydream.cmd bot ls | bot show <봇>        목록과 상세 정보. 봇은 ID 또는 고유 별칭
  .\\daydream.cmd bot state <봇> pause [--cancel-runs] | resume    봇 중지·재개
  .\\daydream.cmd bot auto <봇> <규칙ID> pause|resume|run           규칙 하나만 제어
  .\\daydream.cmd bot auto <봇> <규칙ID> replay <원래 회차ID>       과거 이벤트로 한 번 더 실행
    진행 중인 실행 취소와 과거 이벤트 재생은 별도 확인 또는 --preview 후 --confirm <지문>
  .\\daydream.cmd doctor --dir . --skills [--provider 이름] [--local-only] [--skill 이름 | --hook 이름]
    프로젝트 관리 스킬은 실행 중인 데몬에 연결한 상태에서 함께 확인합니다.
  .\\daydream.cmd run single --dir "프로젝트" --base current --file src/main.mjs "수정 요청"
    --scope proposal_only|applicable    기본값 proposal_only. 적용 가능 실행은 검사 필수
    --create 새파일 --remove 기존파일 --move 원본=새파일    삭제·이동 원본은 --file에도 지정
    --target "목표 테스트 이름"         기존 실패가 있어도 목표 통과를 확인한 뒤 별도 승인
    --provider codex|claude|gemini|ollama|lmstudio|manual 또는 --profile 프로필ID
    선택 기능 · --provider openai-api 또는 --profile openai.responses.paid.v1
      single과 명시 모델 전용 · 별도 API 과금 · 최대 출력 4096토큰 · 금액 미확인
      --preview로 확인 후 --confirm 지문 또는 대화형 별도 동의 필요
    --model 모델명 [--local-only]       로컬 서버는 모델 필수. 로그인 CLI의 기본 모델은 생략
    --skill 이름이나ID --hook 이름이나ID   여러 번 지정 가능. --choose 대화형 선택
    --base commit|current|selected      기본값은 Git HEAD, 커밋이 없으면 current
    --base checkpoint --checkpoint 실행ID    선택한 수정안만 새 세션에서 다시 검토
    --session 세션ID "추가 지시"          기존 범위로 새 턴
    --file <상대 경로>                 여러 번 지정 가능. 전송 및 편집할 파일
    --test <파일.test.mjs>             single은 로컬 검사 전용. 팀 실행은 각 역할에도 전송
    --preview                         전송 전에 요청과 자료 확인
    --send                            확인 질문 없이 선택한 수신자에게 전송
    --watch                           완료 또는 권한 대기까지 관찰
  .\\daydream.cmd run <팀 레시피> --dir . --file 코드 --test 테스트 [--scope applicable] "요청"
    plan-and-code    --plan 로컬모델 --code AI
    fix-and-test     역할 생략 시 Gemma 4 계획 · Codex 구현 · Claude Code 테스트 · Codex 리뷰
                     직접 지정 시 --code AI --test-agent AI
    best-of-n        --a AI --b AI [--min-success 1|2]
    local-to-review  --plan 로컬모델 --review AI --coverage AI    읽기 전용, --test 생략 가능
    AI는 codex|claude|gemini[:모델] 또는 ollama:모델|lmstudio:모델. 로컬 전용은 --local-only
    [--plan AI] [--review AI] [--coverage AI] [--advisory review|coverage] [--role-skill 역할=ID]
    [--max-calls 횟수] [--timeout-sec 초] [--max-cost-usd 금액] [--preview | --confirm 지문 | --send]
  .\\daydream.cmd proceed <실행 ID>           최소 성공 수를 충족한 뒤 남은 후보 중단 요청
  .\\daydream.cmd diff <실행 ID> [역할 | --role 역할 | --candidate 후보]   checks <실행 ID> [--candidate 후보]
  .\\daydream.cmd comment <실행 ID> --role 역할 --file 파일 --line 번호 [--side old|new] "검토 의견"
  .\\daydream.cmd retry <실행 ID> --role 역할 [--memo 지시] [--assignment AI] [--answer-id 질문ID] [--watch]
  .\\daydream.cmd ls [--all] [--watch]      .\\daydream.cmd request <요청 키>
  .\\daydream.cmd watch <실행 ID>            .\\daydream.cmd cancel <실행 ID>
  .\\daydream.cmd watch <실행 ID> [--submission 제출ID] --context     .\\daydream.cmd context <세션 ID>
  .\\daydream.cmd context <세션 ID> --pin "규칙" [--hours 24] | --forget 기억ID | --exclude 자료 | --reset
  .\\daydream.cmd send <세션 ID> "추가 지시" [--next] [--send] [--watch]
  .\\daydream.cmd answer <질문 ID> "답변" [--send] [--watch]
  .\\daydream.cmd pause <실행 ID> | resume <실행 ID>
  .\\daydream.cmd open <실행 ID> [single] [--shell | --code]   직접 편집권이 있는 수동 사본
  .\\daydream.cmd open <실행 ID> --takeover    모델 응답 종료 후 PC 편집 요청
  .\\daydream.cmd handoff <실행 ID> [single]      저장한 편집 사본 수집
  .\\daydream.cmd hooks <실행 ID> [--candidate 후보 | --role 역할]
  .\\daydream.cmd hooks <실행 ID> [--allow-once | --trust | --disable | --cancel | --revoke]
  .\\daydream.cmd decide <권한 ID> [--preview | --allow-once | --deny]
    검사 정의 변경은 --review-changes, 추가 리뷰 전송은 --confirm <미리보기 지문>으로 확인
  .\\daydream.cmd export <실행 ID> --kind patch|report --to <새 .patch 또는 .json 파일>
  .\\daydream.cmd prepare <실행 ID> [--candidate 후보ID] [--group ID ... | --all-groups] [--full]
  .\\daydream.cmd diff <실행 ID> --final     .\\daydream.cmd approve <실행 ID> [--candidate 후보] [--post-test|--no-post-test]
  .\\daydream.cmd reject <실행 ID> [--retract]   반려 후 10초 안에 철회 가능
  .\\daydream.cmd receipt <영수증 ID>         .\\daydream.cmd undo <실행 ID> [--receipt ID] [--partial --group <그룹 ID>]
  .\\daydream.cmd recover <영수증 ID> [--preview | --keep-current]
  .\\daydream.cmd export <실행 ID> --kind backup --receipt <영수증 ID> --to <새 .json 파일>
  .\\daydream.cmd gc [--days 3] [--dry-run]
  변경 명령은 PC 확인을 요구합니다. --preview로 확인 지문을 조회할 수 있습니다.

예제
  .\\daydream.cmd run fix-and-test --dir . --file total.mjs --test total.test.mjs --plan ollama:gemma4:12b --code codex --test-agent claude --review codex --scope applicable --watch "배송비 중복 계산을 고쳐줘"
  .\\daydream.cmd run single --dir ".\\templates\\금액 계산" --base current --file total.mjs --test total.test.mjs --watch "배송비를 주문당 한 번만 더해줘"

--json으로 결과를 출력할 수 있습니다. Ctrl+C는 관찰만 종료합니다.

${commandGuide}`
const print = (value: unknown) => console.log(clean(JSON.stringify(value, null, 2)))
async function prompt(question: string) {
  if (!process.stdin.isTTY) throw new Error('INTERACTIVE_CONFIRMATION_REQUIRED')
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return (await rl.question(question)).trim()
  } finally {
    rl.close()
  }
}
async function confirm(question: string) {
  return (await prompt(question + ' [y/N] ')).toLowerCase() === 'y'
}
const fileName = (name: string) => name.replace(/^\.[\\/]/, '').replaceAll('\\', '/')
function parseAssignment(value: string, skills?: string[]): Role {
  const split = value.indexOf(':')
  const provider = split < 0 ? value : value.slice(0, split)
  const model = split < 0 ? undefined : value.slice(split + 1)
  if (['ollama', 'lmstudio'].includes(provider) && !model) throw new Error('MODEL_REQUIRED')
  return assignment.parse({ provider, model, skills })
}
function describeTeam(run: Run) {
  const t = run.team!
  const lines = [
    [
      run.input.recipe,
      run.input.scope,
      '호출 ' + t.calls + '/' + t.maxCalls,
      '최소 성공 ' + t.minSuccess,
      '대기 ' + t.waitMs + 'ms',
    ].join(' · '),
    '확인된 토큰  입력 ' +
      t.usage.input +
      ' / 출력 ' +
      t.usage.output +
      ' / 캐시 ' +
      t.usage.cached +
      ' · 미집계 ' +
      t.usage.unknown +
      '회',
  ]
  if (run.input.graph) {
    lines.push(
      '캔버스  ' +
        run.input.graph.name +
        ' · ' +
        (run.input.flowVersion ? 'v' + run.input.flowVersion : '초안'),
      '실행 지문  ' + run.graphHash,
      '환경 지문  ' + run.snapshotHash,
    )
    for (const entry of run.trace ?? [])
      lines.push([entry.at, entry.id, entry.state, entry.detail, entry.hash].filter(Boolean).join(' · '))
  }
  for (const r of Object.values(t.roles)) {
    lines.push(
      [
        r.id,
        r.provider,
        r.actualModel ?? r.model ?? '기본 모델',
        r.state,
        r.reason,
        r.verdict,
        r.sourceAttempt ? '재사용' : '',
        r.required === false ? '참고' : '',
        r.elapsedMs !== undefined ? r.elapsedMs + 'ms' : undefined,
      ]
        .filter(Boolean)
        .join(' · '),
    )
    if (r.summary) lines.push('  ' + r.summary)
    if (r.question && run.input.graph)
      lines.push('  ' + r.question + '\n  캔버스에서 해당 지시를 보완해 새 실행을 시작하세요.')
    else if (r.question)
      lines.push(
        '  [응답 필요] ' +
          r.question +
          '\n  .\\daydream.cmd retry ' +
          run.id +
          ' --role ' +
          r.id +
          ' --answer-id ' +
          r.questionId +
          ' --memo "답변"',
      )
    if (r.patchHash) lines.push('  .\\daydream.cmd diff ' + run.id + ' --role ' + r.id)
  }
  for (const c of t.candidates) {
    const tests = c.check.candidate
    const passed = tests?.filter((test) => test.status === 'passed').length
    lines.push(
      [
        c.id === t.selected ? '선택' : '후보',
        c.id,
        c.state,
        c.reason,
        c.check.status,
        c.check.reason,
        tests?.length ? '통과 ' + passed + '/' + tests.length : undefined,
      ]
        .filter(Boolean)
        .join(' · '),
    )
    for (const g of c.groups)
      lines.push(
        '  ' +
          [
            g.id,
            g.required ? '필수' : '',
            c.id === t.selected && t.selectedGroups?.includes(g.id) ? '선택' : '',
            ...g.paths,
          ]
            .filter(Boolean)
            .join(' · '),
      )
    if (run.state === 'waiting_selection' && c.state === 'passed')
      lines.push('  .\\daydream.cmd prepare ' + run.id + ' --candidate ' + c.id)
  }
  for (const r of t.reviews) {
    lines.push(
      [r.roleId, r.scope, r.required ? '필수' : '참고', r.verdict, r.reason, r.targetHash]
        .filter(Boolean)
        .join(' · '),
    )
    for (const finding of r.findings) lines.push('  ' + JSON.stringify(finding))
  }
  for (const c of t.comments)
    lines.push([c.stale ? '지난 의견' : '의견', c.role, c.path, c.side, c.line, c.text].join(' · '))
  if (t.canProceed && ['running', 'waiting_tool_approval'].includes(run.state))
    lines.push('느린 후보 중단 후 계속  .\\daydream.cmd proceed ' + run.id)
  console.log(clean(lines.join('\n')))
}
function brief(run: Run) {
  console.log(
    clean(
      [run.id, run.state, run.phase, run.check.status, run.check.reason, run.reason]
        .filter(Boolean)
        .join('  '),
    ),
  )
  if (run.team) describeTeam(run)
  if (run.state === 'reject_pending' && run.rejection)
    console.log(
      '반려 보류 · ' + run.rejection.deadline + ' 이전 철회  .\\daydream.cmd reject ' + run.id + ' --retract',
    )
  if (run.route)
    console.log(
      clean(
        [
          run.route.provider,
          run.actualModel ?? run.route.model ?? '기본 모델',
          run.delivery,
          '세션',
          run.hostSessionId,
        ].join(' · '),
      ),
    )
  if (run.state === 'waiting_hook_approval')
    console.log(
      '훅 확인  .\\daydream.cmd hooks ' + run.id + '   결정  .\\daydream.cmd decide ' + run.hookRequest?.id,
    )
  if (run.state === 'waiting_handoff') console.log('수동 편집 위치  .\\daydream.cmd open ' + run.id)
  if (run.state === 'paused') console.log('재개  .\\daydream.cmd resume ' + run.id)
  if (run.summary) console.log(clean(run.summary))
  if (run.question)
    console.log(
      '확인 필요 · ' + clean(run.question) + '\n답변  .\\daydream.cmd answer ' + run.questionId + ' "답변"',
    )
  if (run.patchHash) console.log('패치 확인  .\\daydream.cmd diff ' + run.id)
  if (run.state === 'waiting_tool_approval')
    console.log(
      (run.tool?.stage === 'review' ? '추가 리뷰 전송 허용 또는 거절' : '검사 허용 또는 거절') +
        '  .\\daydream.cmd decide ' +
        run.tool?.id,
    )
  if (run.watchedChanges) console.log('모델 실행 중 선택 파일 또는 Git 상태 변경이 감지됐습니다.')
  if (run.state === 'waiting_approval')
    console.log(
      '최종 차이  .\\daydream.cmd diff ' + run.id + ' --final\n적용 검토  .\\daydream.cmd approve ' + run.id,
    )
  if (run.state === 'review_blocked')
    console.log('적용 보류 · 문제 해결 후  .\\daydream.cmd prepare ' + run.id + ' --full')
  if (run.receiptId) console.log('영수증  .\\daydream.cmd receipt ' + run.receiptId)
  if (run.state === 'recovery_required') console.log('복구  .\\daydream.cmd recover ' + run.receiptId)
  if (run.state === 'proposal_ready') console.log('검사 결과  .\\daydream.cmd checks ' + run.id)
}
export async function runCli(args = process.argv.slice(2), getClient = connect) {
  if (args.length === 1 && args[0] === '--version') {
    console.log('DayDream ' + version)
    return
  }
  if (args.includes('--recover') && args.includes('undo')) {
    const message =
      '.\\daydream.cmd undo --recover는 실행하지 않습니다. .\\daydream.cmd ls --all에서 미완료 영수증을 확인하고 .\\daydream.cmd recover <영수증 ID>를 사용하세요.'
    if (args.includes('--json')) print({ message, changed: false })
    else console.error(message)
    process.exitCode = 2
    return
  }
  const opening = args.find((x) => x !== '--json') === 'open'
  if (args.includes('--edit-in-code')) throw Error('INVALID_COMMAND')
  const {
    values: v,
    positionals: [cmd, arg, ...rest],
  } = parseArgs({
    args: opening ? args.map((a) => (a === '--code' ? '--edit-in-code' : a)) : args,
    allowPositionals: true,
    options: {
      'no-open': { type: 'boolean' },
      shell: { type: 'boolean' },
      'edit-in-code': { type: 'boolean' },
      takeover: { type: 'boolean' },
      'remote-origin': { type: 'string' },
      'remote-port': { type: 'string' },
      name: { type: 'string' },
      id: { type: 'string' },
      version: { type: 'string' },
      from: { type: 'string' },
      'no-post-test': { type: 'boolean' },
      plan: { type: 'string' },
      code: { type: 'string' },
      'test-agent': { type: 'string' },
      review: { type: 'string' },
      coverage: { type: 'string' },
      a: { type: 'string' },
      b: { type: 'string' },
      advisory: { type: 'string', multiple: true },
      'role-skill': { type: 'string', multiple: true },
      'max-calls': { type: 'string' },
      'max-cost-usd': { type: 'string' },
      'min-success': { type: 'string' },
      'timeout-sec': { type: 'string' },
      candidate: { type: 'string' },
      role: { type: 'string' },
      memo: { type: 'string' },
      line: { type: 'string' },
      side: { type: 'string' },
      assignment: { type: 'string' },
      'answer-id': { type: 'string' },
      'all-groups': { type: 'boolean' },
      retract: { type: 'boolean' },
      dir: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      profile: { type: 'string' },
      'local-only': { type: 'boolean' },
      skills: { type: 'boolean' },
      choose: { type: 'boolean' },
      skill: { type: 'string', multiple: true },
      hook: { type: 'string', multiple: true },
      session: { type: 'string' },
      checkpoint: { type: 'string' },
      context: { type: 'boolean' },
      submission: { type: 'string' },
      pin: { type: 'string' },
      forget: { type: 'string' },
      exclude: { type: 'string' },
      reset: { type: 'boolean' },
      hours: { type: 'string' },
      trust: { type: 'boolean' },
      disable: { type: 'boolean' },
      cancel: { type: 'boolean' },
      'cancel-runs': { type: 'boolean' },
      revoke: { type: 'boolean' },
      next: { type: 'boolean' },
      create: { type: 'string', multiple: true },
      remove: { type: 'string', multiple: true },
      move: { type: 'string', multiple: true },
      target: { type: 'string', multiple: true },
      group: { type: 'string', multiple: true },
      receipt: { type: 'string' },
      confirm: { type: 'string' },
      full: { type: 'boolean' },
      partial: { type: 'boolean' },
      final: { type: 'boolean' },
      days: { type: 'string' },
      'accept-existing': { type: 'boolean' },
      'post-test': { type: 'boolean' },
      'keep-current': { type: 'boolean' },
      'review-changes': { type: 'boolean' },
      file: { type: 'string', multiple: true },
      test: { type: 'string', multiple: true },
      scope: { type: 'string' },
      base: { type: 'string' },
      watch: { type: 'boolean' },
      json: { type: 'boolean' },
      send: { type: 'boolean' },
      preview: { type: 'boolean' },
      all: { type: 'boolean' },
      help: { type: 'boolean' },
      'allow-once': { type: 'boolean' },
      deny: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      kind: { type: 'string' },
      to: { type: 'string' },
    },
  })
  if (v.help || cmd === 'help') {
    if (v.json) print({ version, commands, exitCodes: exits, usage: help })
    else console.log(help)
    return
  }
  if (!cmd || cmd === 'tui') {
    if (arg !== undefined || Object.keys(v).some((k) => k !== 'json')) throw Error('INVALID_COMMAND')
    if (!v.json && !terminal().interactive) {
      console.log(help)
      return
    }
    const { tui, summary } = await import('./tui.ts')
    if (v.json) {
      try {
        return print(await summary(await getClient()))
      } catch (err) {
        print({ version, ready: false, error: (err as Error).message })
        throw err
      }
    }
    if (getClient === connect) await up()
    return tui(await getClient())
  }
  const isTeam = cmd === 'run' && arg !== 'single'
  const roleFlags = {
    plan: v.plan,
    code: v.code,
    test: v['test-agent'],
    A: v.a,
    B: v.b,
    review: v.review,
    coverage: v.coverage,
  }
  const teamOpts = [
    ...Object.values(roleFlags),
    v.advisory,
    v['role-skill'],
    v['max-calls'],
    v['min-success'],
    v['max-cost-usd'],
    v['timeout-sec'],
  ]
  const invalid = (condition: unknown) => {
    if (condition) throw new Error('INVALID_COMMAND')
  }
  invalid(cmd !== 'up' && (v['remote-origin'] !== undefined || v['remote-port'] !== undefined))
  invalid(v.takeover && (cmd !== 'open' || rest.length > 0 || v.shell || v['edit-in-code'] || v.json))
  invalid(cmd !== 'open' && (v.shell || v['edit-in-code']))
  if (cmd === 'open' || cmd === 'handoff') {
    invalid(rest.length > 1 || (v.shell && v['edit-in-code']) || (v.json && (v.shell || v['edit-in-code'])))
    invalid(
      Object.keys(v).some((k) => !['json', 'shell', 'edit-in-code', 'watch', 'takeover'].includes(k)) ||
        (cmd === 'open' && v.watch),
    )
    invalid(rest.length && !['single', 'manual'].includes(rest[0]) && !id.safeParse(rest[0]).success)
    if ((v.shell || v['edit-in-code']) && !terminal().interactive) throw Error('EDITOR_TTY_REQUIRED')
  }
  if (cmd === 'bot') return executeBot(arg, rest, v, getClient, { print, confirm })
  invalid(v['cancel-runs'])
  if (cmd === 'pair' || cmd === 'token') {
    invalid((cmd === 'pair' ? arg !== undefined : arg !== 'rotate') || rest.length || Object.keys(v).length)
    return (cmd === 'pair' ? pair : rotate)(getClient, terminal())
  }
  const path = (runId: string) => '/runs/' + id.parse(runId)
  const show = (r: Run) => (v.json ? print(r) : brief(r))
  if (cmd === 'flow')
    return executeFlow(parseFlowCommand(arg, rest, v), getClient, { print, confirm, started })
  invalid([v.name, v.version, v.from, v.id].some((x) => x !== undefined))
  invalid(v['no-post-test'] && (cmd !== 'approve' || v['post-test']))
  const validNode = (value: string) =>
    /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(value) && !Object.hasOwn(Object.prototype, value)
  invalid(v.candidate !== undefined && v.candidate !== 'C+T' && !validNode(v.candidate))
  invalid(v.role !== undefined && !validNode(v.role))
  invalid(!isTeam && teamOpts.some((value) => value !== undefined))
  invalid(cmd !== 'watch' && v.submission !== undefined)
  invalid(cmd !== 'ui' && v['no-open'])
  invalid(cmd !== 'reject' && v.retract)
  invalid(cmd !== 'prepare' && v['all-groups'])
  invalid(cmd !== 'prepare' && cmd !== 'undo' && v.group)
  invalid(v.group && v['all-groups'])
  invalid(v.candidate !== undefined && !['prepare', 'approve', 'diff', 'checks', 'hooks'].includes(cmd))
  invalid(v.role !== undefined && !['retry', 'comment', 'diff', 'hooks'].includes(cmd))
  invalid(v.role !== undefined && v.candidate !== undefined)
  invalid((v.assignment !== undefined || v['answer-id'] !== undefined) && cmd !== 'retry')
  invalid((v.line !== undefined || v.side !== undefined) && cmd !== 'comment')
  invalid(v.memo !== undefined && !['retry', 'comment'].includes(cmd))
  invalid(v.final && (cmd !== 'diff' || v.role !== undefined || rest.length))
  invalid(cmd === 'run' && !runInput.shape.recipe.safeParse(arg).success)
  // Reject malformed commands before bootstrapping or contacting the daemon.
  const plain = ['up', 'down', 'status', 'doctor', 'ui', 'ls', 'gc']
  const byId = [
    'request',
    'watch',
    'context',
    'send',
    'answer',
    'pause',
    'resume',
    'open',
    'handoff',
    'hooks',
    'decide',
    'diff',
    'checks',
    'prepare',
    'reject',
    'approve',
    'receipt',
    'undo',
    'recover',
    'cancel',
    'export',
    'proceed',
    'comment',
    'retry',
  ]
  if (plain.includes(cmd)) invalid(arg !== undefined)
  else if (cmd !== 'run') {
    invalid(!byId.includes(cmd) || !id.safeParse(arg).success)
    invalid(rest.length && !['comment', 'diff', 'answer', 'send', 'open', 'handoff'].includes(cmd))
  }
  if (cmd === 'diff')
    invalid(rest.length > 1 || (rest.length && (v.candidate !== undefined || v.role !== undefined)))
  if (cmd === 'diff' && rest.length) invalid(rest[0] !== 'C+T' && !validNode(rest[0]))
  if (cmd === 'comment' || cmd === 'retry') roleId.parse(v.role)
  if (cmd === 'comment') invalid(v.file?.length !== 1 || !v.line || (rest.length && v.memo !== undefined))
  if (cmd === 'ui') {
    invalid(Object.keys(v).some((key) => !['json', 'no-open'].includes(key)))
    return launchUi(!!v['no-open'], !!v.json)
  }
  let team: TeamInput | undefined
  if (isTeam) {
    invalid(
      [v.provider, v.profile, v.model, v.session, v.skill, v.hook, v.choose, v.checkpoint, v.next].some(
        (x) => x !== undefined,
      ),
    )
    const roles: TeamInput['roles'] = {}
    for (const [role, value] of Object.entries(roleFlags))
      if (value !== undefined) roles[roleId.parse(role)] = parseAssignment(value)
    if (arg === 'fix-and-test' && !Object.keys(roles).length && !v['local-only']) {
      roles.plan = { provider: 'ollama', model: 'gemma4:12b' }
      roles.code = { provider: 'codex' }
      roles.test = { provider: 'claude' }
      roles.review = { provider: 'codex' }
    }
    for (const value of v.advisory ?? []) {
      const role = roleId.parse(value)
      const entry = roles[role]
      if (!entry || !['review', 'coverage'].includes(role)) throw new Error('INVALID_ADVISORY')
      entry.required = false
    }
    for (const option of v['role-skill'] ?? []) {
      const sep = option.indexOf('=')
      if (sep <= 0 || sep === option.length - 1) throw new Error('INVALID_ROLE_SKILL')
      const entry = roles[roleId.parse(option.slice(0, sep))]
      if (!entry) throw new Error('INVALID_ROLE_SKILL')
      entry.skills = [...(entry.skills ?? []), option.slice(sep + 1)]
    }
    const number = (s?: string) => (s === undefined ? undefined : s.trim() ? Number(s) : NaN)
    team = teamInput.parse({
      roles,
      maxCalls: number(v['max-calls']),
      minSuccess: number(v['min-success']),
      timeoutSec: number(v['timeout-sec']),
      maxCostUsd: number(v['max-cost-usd']),
    })
    if (!v.test?.length && arg !== 'local-to-review') throw new Error('TEST_REQUIRED')
    if (!rest.join(' ').trim()) throw new Error('GOAL_REQUIRED')
  }
  if (cmd === 'up') {
    invalid(Object.keys(v).some((key) => !['json', 'remote-origin', 'remote-port'].includes(key)))
    return print(await up(remoteOptions(v['remote-origin'], v['remote-port'])))
  }
  if (cmd === 'doctor') {
    // Allow a local installation diagnosis even before the first daemon boot.
    const withResources = !!(v.skills || v.skill || v.hook)
    const dir = v.dir || withResources ? resolve(v.dir ?? '.') : undefined
    const options = probeInput.parse({
      dir,
      skills: withResources,
      localOnly: v['local-only'],
      provider: v.provider,
    })
    type Report = Awaited<ReturnType<typeof import('../daemon/server.ts').diagnose>>
    function report(info: Report) {
      const r = info.resources
      if (!r) return print(info)
      if (v.skill || v.hook) {
        const skills = r.skills.filter((x) => v.skill?.includes(x.name) || v.skill?.includes(x.id))
        const hooks = r.hooks.filter((x) => v.hook?.includes(x.name) || v.hook?.includes(x.id))
        if (!skills.length && !hooks.length) throw new Error('RESOURCE_NOT_FOUND')
        return print({ project: info.project, skills, hooks, warnings: r.warnings })
      }
      if (v.json) return print(info)
      const lines = [
        '프로젝트  ' + info.project?.root,
        '연결  ·  작업 실행기 ' + info.job + '  ·  파일 적용 ' + info.effects,
      ]
      for (const p of info.profiles) {
        lines.push(
          [
            p.provider,
            p.support,
            p.version,
            p.auth,
            p.localOnlyVerified ? '로컬 전용 확인' : '',
            ...p.reasons,
          ]
            .filter(Boolean)
            .join('  '),
        )
        if (p.models.length) lines.push('  ' + p.models.join(', '))
      }
      lines.push('스킬 ' + r.skills.length + '개 · --skill 이름 또는 ID로 상세 보기')
      for (const s of r.skills)
        lines.push(
          [s.name, s.compatibility, s.duplicate ? '동명' : '', s.version, s.id, s.source, ...s.issues]
            .filter(Boolean)
            .join('  '),
        )
      lines.push('훅 ' + r.hooks.length + '개 · 설정 발견과 실행 확인은 별도로 기록합니다.')
      for (const h of r.hooks) lines.push([h.name, h.policy, h.event, h.id, h.source, ...h.issues].join('  '))
      console.log(clean([...lines, ...r.warnings].join('\n')))
    }
    try {
      const { api } = await getClient()
      return report(await api<Report>('/providers/probe', options))
    } catch (err) {
      if ((err as Error).message !== 'DAEMON_OFFLINE') throw err
    }
    return report(await (await import('../daemon/server.ts')).diagnose(dir, options))
  }
  const { api, send } = await getClient()
  async function consent(label: string, digest: string, info: unknown) {
    if (v.preview) {
      print({ info, confirm: digest })
      return false
    }
    if (v.confirm !== undefined) {
      if (v.confirm !== digest) throw new Error('STALE_CONFIRMATION')
      return true
    }
    console.error(clean(JSON.stringify(info, null, 2)))
    console.error('확인 지문 ' + digest)
    return confirm(label)
  }
  function receiptResult(r: ReceiptView) {
    print(r)
    if (['partial', 'pending', 'undoing', 'preparing'].includes(r.state)) process.exitCode = 6
    if (['aborted_before_write', 'failed_rolled_back'].includes(r.state)) process.exitCode = 3
    if (r.postTest && r.postTest !== 'passed' && r.state === 'applied') {
      const why =
        r.postEvidence?.input === 'changed'
          ? '적용 직후 원본 입력이 변경되어 격리 사본의 결과를 사용할 수 없습니다.'
          : '사후 검사에서 통과를 확인하지 못했습니다.' +
            (r.postEvidence ? ' 격리 사본 · ' + clean(r.postEvidence.reason ?? r.postTest) : '')
      console.error(
        why +
          ' 적용은 유지됩니다. .\\daydream.cmd undo ' +
          r.runId +
          ' --preview 로 영수증과 원복 범위를 확인하세요.',
      )
    }
  }
  async function watch(runId?: string, read = api) {
    let after = 0,
      canProceed = false
    while (true) {
      const events = await read<Event[]>((runId ? path(runId) : '') + '/events?after=' + after)
      for (const e of events) {
        after = runId ? e.seq : e.globalId
        if (!v.json) console.error(e.at.slice(11, 19), e.runId, e.phase)
        else if (!runId) console.log(JSON.stringify(e))
      }
      if (runId) {
        const result = await read<Run>(path(runId))
        if (!v.json && result.team?.canProceed && !canProceed && result.state === 'running')
          console.error('최소 성공 수 충족 · 느린 후보 중단 후 계속  .\\daydream.cmd proceed ' + runId)
        canProceed = !!result.team?.canProceed
        if (
          ['paused', 'waiting_hook_approval', 'waiting_handoff', 'waiting_tool_approval'].includes(
            result.state,
          ) ||
          !active.includes(result.state)
        ) {
          if (['failed', 'unknown', 'stopped'].includes(result.state)) process.exitCode = 1
          if (result.state === 'review_blocked') process.exitCode = 3
          if (result.state === 'recovery_required') process.exitCode = 6
          return show(result)
        }
      }
      await pause(500)
    }
  }
  if (cmd === 'status') return print(await api('/health'))
  if (cmd === 'down') return print(await api('/shutdown', {}))
  if (cmd === 'gc') {
    const days = Number(v.days ?? 3)
    const preview = await api<{ items: unknown[]; previewHash: string }>('/gc/preview?days=' + days)
    if (v['dry-run']) return print(preview)
    if (!(await consent('보호되지 않은 작업 사본만 정리할까요?', preview.previewHash, preview.items))) return
    const result = await send<{ status: string }>('/gc', { days, previewHash: preview.previewHash })
    if (result.status !== 'completed') process.exitCode = 1
    return print(result)
  }
  if (cmd === 'ls') {
    const runs = await api<Run[]>('/runs')
    if (v.all || v.json) {
      const web =
        getClient === connect &&
        (await api<{ features: string[] }>('/health')).features.includes('web_outbox')
          ? await api<{ key: string }[]>('/ui/outbox')
          : []
      print({
        runs,
        unconfirmed: [...new Set([...pending(), ...web.map((row) => row.key)])],
        ...(web.length ? { web } : {}),
      })
    } else if (!runs.length) console.log('실행 기록이 없습니다.')
    else runs.forEach(brief)
    if (v.watch) await watch()
    return
  }

  type Preview = {
    context: {
      mode: string
      planHash: string
      route: NonNullable<Run['route']>
      bytes: number
      testOnly: string[]
      files: { path: string; hash: string }[]
      skills: unknown[]
      hooks: unknown[]
    }
    instruction: string
    files: unknown[]
  }
  async function approved(plan: Preview) {
    const paid = plan.context.route.provider === 'openai-api'
    const billing = '기존 CLI 로그인과 별도 API 과금 · 한 번 호출 · 최대 출력 4096토큰 · 금액 미확인'
    if (paid) {
      if (
        !(v.provider === 'openai-api' || v.profile === 'openai.responses.paid.v1') ||
        cmd !== 'run' ||
        arg !== 'single' ||
        !v.model ||
        plan.context.route.model !== v.model ||
        plan.context.route.profile !== 'openai.responses.paid.v1'
      )
        throw Error('DIRECT_SCOPE_DENIED')
      console.error(billing)
    } else if (v.provider === 'openai-api' || v.profile === 'openai.responses.paid.v1')
      throw Error('PROFILE_MISMATCH')
    if (v.preview) {
      print(paid ? { ...plan, billing } : plan)
      return false
    }
    const { route, bytes, testOnly, files, skills, hooks } = plan.context
    console.error(
      clean(
        [
          ...(plan.context.mode === 'sanitized'
            ? ['회수된 문맥은 제외했습니다. 이전 수정안과 대화 없이 선택 파일에서 다시 시작합니다.']
            : []),
          '수신자  ' +
            [
              route.provider,
              route.profile,
              route.model ?? '기본 모델',
              route.auth,
              route.localOnly ? '로컬 전용' : '',
            ]
              .filter(Boolean)
              .join(' · '),
          '전달 자료  ' +
            files.map((f) => f.path + ' [' + f.hash.slice(0, 12) + ']').join(', ') +
            ' · ' +
            bytes +
            ' bytes',
          '검사 전용  ' + (testOnly.join(', ') || '없음'),
          '스킬  ' + JSON.stringify(skills),
          '호스트 훅  ' + JSON.stringify(hooks),
          '지시문  ' + plan.instruction,
          '전송 지문  ' + plan.context.planHash,
        ].join('\n'),
      ),
    )
    if (v.confirm && v.confirm !== plan.context.planHash) throw new Error('STALE_CONFIRMATION')
    if (paid) {
      if (v.confirm && /^[0-9a-f]{64}$/.test(v.confirm)) return true
      if (v.send || v.json || !terminal().interactive) throw Error('DIRECT_CONSENT_REQUIRED')
      return confirm('표시한 파일과 지시문을 별도 과금 API로 한 번 전송할까요?')
    }
    return (
      v.send ||
      !!v.confirm ||
      (await confirm(
        route.provider === 'manual' ? '사본을 준비할까요?' : '위 지시와 선택 파일 전체를 전송할까요?',
      ))
    )
  }
  async function teamConsent(url: string, body: object) {
    type Summary = import('../daemon/team-plan.ts').TeamPlan['summary']
    const plan = await api<Summary>(url, body)
    if (!/^[a-f0-9]{64}$/.test(plan.planHash)) throw new Error('INVALID_PLAN')
    if (v.preview) {
      print(plan)
      return
    }
    if (v.confirm !== undefined && v.confirm !== plan.planHash) throw new Error('STALE_CONFIRMATION')
    console.error(clean(JSON.stringify(plan, null, 2)))
    if (
      !v.send &&
      !v.confirm &&
      !(await confirm('위 수신자에게 선택한 코드와 테스트, 지시문 및 역할 간 결과를 전송할까요?'))
    )
      return
    return plan.planHash
  }
  async function started(r: Run, read = api) {
    if (!v.watch) return show(r)
    console.error('실행 ID ' + r.id)
    return watch(r.id, read)
  }
  if (cmd === 'send' || cmd === 'answer' || (cmd === 'run' && arg === 'single' && v.session)) {
    if (
      v.checkpoint ||
      v.base ||
      v.model ||
      v.profile ||
      v.provider ||
      v.file ||
      v.test ||
      v.dir ||
      v.skill ||
      v.hook ||
      v.scope ||
      v.move ||
      v.create ||
      v.remove ||
      v.target ||
      v.choose
    )
      throw new Error('SESSION_SCOPE_CHANGED')
    let goal = rest.join(' ')
    if (!goal && cmd !== 'answer') throw new Error('GOAL_REQUIRED')
    let r: Run
    if (cmd === 'answer') r = await api<Run>('/questions/' + id.parse(arg))
    else {
      const { head } = await api<{ head: string }>('/sessions/' + id.parse(v.session ?? arg))
      r = await api<Run>(path(head))
    }
    if (r.route?.provider === 'openai-api') throw Error('DIRECT_SCOPE_DENIED')
    if (cmd === 'answer') {
      console.error(
        clean(
          '실행 ' +
            r.id +
            ' · ' +
            r.route?.provider +
            ' · ' +
            r.input.dir +
            '\n' +
            r.question +
            '\n만료 ' +
            r.questionExpiresAt,
        ),
      )
      if (!goal) goal = await prompt('답변 > ')
      if (!goal) throw new Error('GOAL_REQUIRED')
    }
    if (v['local-only'] && !r.route?.localOnly) throw new Error('LOCAL_ONLY_REQUIRED')
    if (!r.hostSessionId) throw new Error('SESSION_NOT_FOUND')
    const target = '/sessions/' + r.hostSessionId
    const body = {
      parentId: r.id,
      stateVersion: r.stateVersion,
      goal,
      allowSend: true,
      questionId: cmd === 'answer' ? arg : undefined,
    }
    if (v.next) {
      if (cmd === 'answer') throw new Error('INVALID_COMMAND')
      if (v.preview) {
        print({ next: true, recipient: r.route, dir: r.input.dir, files: r.input.files, goal })
        return
      }
      if (
        !v.send &&
        !(await confirm(
          clean(JSON.stringify({ recipient: r.route, files: r.input.files, goal })) +
            '\n현재 실행의 결과와 대화를 이어받아 다음 턴에 보낼까요?',
        ))
      )
        return
      return print(await send(target + '/messages', { ...body, next: true }))
    }
    const plan = await api<Preview>(target + '/preview', body)
    if (!(await approved(plan))) return
    return started(await send<Run>(target + '/messages', { ...body, planHash: plan.context.planHash }))
  }
  if (cmd === 'run') {
    const goal = rest.join(' ')
    if (v.scope === 'applicable' && !v.test?.length && !v.checkpoint) throw new Error('TEST_REQUIRED')
    if (!goal && !v.preview) throw new Error('GOAL_REQUIRED')
    if ((v.base === 'checkpoint') !== !!v.checkpoint) throw new Error('CHECKPOINT_REQUIRED')
    const checkpoint = v.checkpoint ? await api<Run>(path(v.checkpoint)) : undefined
    let provider = v.provider,
      model = v.model,
      skills = v.skill,
      hooks = v.hook
    const dir = resolve(v.dir ?? checkpoint?.input.dir ?? '.')
    if (v.choose) {
      if (v.profile) throw new Error('PROFILE_MISMATCH')
      const opts = probeInput.parse({ dir, skills: true, provider, localOnly: v['local-only'] })
      type Entry = { id: string; name: string; source: string; executable?: boolean }
      const info = await api<{
        profiles: { provider: string; available: boolean; reasons: string[]; models: string[] }[]
        resources: { skills: Entry[]; hooks: Entry[] }
      }>('/providers/probe', opts)
      console.error(clean(JSON.stringify(info.profiles, null, 2)))
      provider ??= await prompt('사용할 제공자 이름 > ')
      const selected = info.profiles.find((p) => p.provider === provider)
      if (!selected?.available) throw new Error(selected?.reasons[0] ?? 'PROVIDER_UNAVAILABLE')
      if (provider !== 'manual') {
        model ??= (await prompt('모델명 (CLI 기본값은 Enter) > ')) || undefined
        const choose = async (label: string, items: Entry[]) => {
          if (!items.length) return
          console.error(clean(items.map((i) => i.id + ' · ' + i.name + ' · ' + i.source).join('\n')))
          const ids = await prompt(label + ' ID (쉼표로 구분, 생략은 Enter) > ')
          return ids ? ids.split(',').map((v) => v.trim()) : undefined
        }
        skills ??= await choose('스킬', info.resources.skills)
        hooks ??= await choose(
          '호스트 훅',
          info.resources.hooks.filter((h) => h.executable),
        )
      }
    }
    if (!provider && !v.profile && checkpoint) throw new Error('CHECKPOINT_RECIPIENT_REQUIRED')
    const paid = provider === 'openai-api' || v.profile === 'openai.responses.paid.v1'
    if (paid && (!model || !v.model)) throw Error('MODEL_REQUIRED')
    if (
      paid &&
      (v['local-only'] ||
        !['openai-api', undefined].includes(provider) ||
        !['openai.responses.paid.v1', undefined].includes(v.profile))
    )
      throw Error('DIRECT_SCOPE_DENIED')
    const files = v.file ?? checkpoint?.input.files ?? []
    if (!files.length && !v.create?.length) {
      if (v.send || !process.stdin.isTTY) throw new Error('FILE_REQUIRED')
      const path = await prompt(
        '전달할 파일의 상대 경로를 입력하세요. 여러 파일은 --file을 반복해 지정하세요.\n> ',
      )
      if (!path) throw new Error('FILE_REQUIRED')
      files.push(path)
    }
    const base =
      checkpoint?.input.base ??
      v.base ??
      ((await api<{ head: string | null }>('/project', { dir })).head ? 'commit' : 'current')
    const input = selection.parse({
      dir,
      files: files.map(fileName),
      create: v.create?.map(fileName),
      remove: v.remove?.map(fileName),
      moves: v.move?.map((value) => {
        const [from, to, extra] = value.split('=')
        if (!from || !to || extra !== undefined) throw new Error('INVALID_MOVE')
        return { from: fileName(from), to: fileName(to) }
      }),
      tests: (v.test ?? checkpoint?.input.tests ?? []).map(fileName),
      base,
    })
    const info = await api<{
      root: string
      head: string | null
      baseHash: string
      send: string[]
      testOnly: string[]
      gitChanges?: { path: string; headToIndex: string; indexToDisk: string }[]
    }>('/preview', input)
    if (v.preview && !goal) return print(info)
    const body = runInput.parse({
      ...input,
      dir: info.root,
      provider,
      profile: v.profile,
      model,
      skills,
      hooks,
      localOnly: v['local-only'],
      checkpoint: v.checkpoint,
      goal,
      recipe: arg,
      team,
      scope: v.scope ?? (arg === 'local-to-review' ? 'read_only' : 'proposal_only'),
      targets: v.target,
      expectedHash: info.baseHash,
      allowSend: true,
    })
    console.error(
      clean(
        '원본  ' +
          info.root +
          '\n기준  ' +
          input.base +
          ' · ' +
          info.baseHash +
          '\n작업 범위  ' +
          body.scope +
          ' · 적용 전 별도 승인\n' +
          JSON.stringify({
            create: body.create,
            remove: body.remove,
            moves: body.moves,
            git: info.gitChanges,
          }),
      ),
    )
    if (team) {
      const planHash = await teamConsent('/plan', body)
      if (!planHash) return
      return started(await send<Run>('/runs', { ...body, planHash }))
    }
    const plan = await api<Preview>('/plan', body)
    if (!(await approved(plan))) return
    return started(
      await send<Run>('/runs', {
        ...body,
        planHash: plan.context.planHash,
        ...(paid ? { allowPaid: true } : {}),
      }),
    )
  }
  if (cmd === 'retry') {
    const r = await api<Run>(path(arg))
    const role = roleId.parse(v.role)
    if (!r.team?.roles[role]) throw new Error('UNKNOWN_ROLE')
    if (v['local-only'] && !r.input.localOnly) throw new Error('LOCAL_ONLY_REQUIRED')
    const retryFlags = [
      'role',
      'memo',
      'answer-id',
      'assignment',
      'local-only',
      'preview',
      'send',
      'confirm',
      'watch',
      'json',
    ]
    invalid(Object.keys(v).some((k) => !retryFlags.includes(k)))
    const body = retryInput.parse({
      role,
      stateVersion: r.stateVersion,
      memo: v.memo,
      assignment:
        v.assignment === undefined ? undefined : parseAssignment(v.assignment, r.team.roles[role].skills),
      answerId: v['answer-id'],
    })
    const target = path(arg) + '/retry'
    const planHash = await teamConsent(target + '/preview', body)
    if (!planHash) return
    return started(await send<Run>(target, { ...body, planHash }))
  }
  if (cmd === 'comment') {
    const run = await api<Run>(path(arg))
    const role = roleId.parse(v.role)
    const attempt = run.team?.roles[role]
    if (!attempt?.patchHash) throw new Error('PATCH_NOT_AVAILABLE')
    const body = lineComment.parse({
      stateVersion: run.stateVersion,
      role,
      attemptId: attempt.attemptId,
      patchHash: attempt.patchHash,
      path: fileName(v.file![0]),
      side: v.side ?? 'new',
      line: Number(v.line),
      text: v.memo ?? rest.join(' '),
    })
    if (v.preview) return print(body)
    return show(await send<Run>(path(arg) + '/comments', body))
  }
  if (cmd === 'proceed') {
    const r = await api<Run>(path(arg))
    if (!r.team?.canProceed || !['running', 'waiting_tool_approval'].includes(r.state))
      throw new Error('CANNOT_PROCEED')
    if (v.preview) return print(r.team)
    return started(await send<Run>(path(arg) + '/proceed', { stateVersion: r.stateVersion }))
  }
  if (cmd === 'request') {
    const result = await api('/requests/' + arg)
    acknowledge(arg)
    return print(result)
  }

  if (cmd === 'context') {
    const target = '/sessions/' + arg
    const s = await api<{ revision: number }>(target)
    const actions = [v.pin, v.forget, v.exclude, v.reset].filter((x) => x !== undefined)
    if (!actions.length) return print(s)
    if (actions.length !== 1) throw new Error('INVALID_COMMAND')
    return print(
      await send(target + '/context', {
        revision: s.revision,
        action: v.pin ? 'pin' : v.forget ? 'forget' : v.exclude ? 'exclude' : 'reset',
        text: v.pin ?? v.exclude,
        item: v.forget,
        hours: v.hours ? Number(v.hours) : undefined,
      }),
    )
  }
  const decisionRun = cmd === 'decide' ? await api<Run>('/tool-requests/' + arg) : undefined
  if (cmd === 'hooks' || decisionRun?.hookRequest?.id === arg) {
    const target = path(decisionRun?.id ?? arg) + '/hooks'
    const current = await api<{
      stateVersion: number
      request?: { id: string; fingerprint: string }
      selected: { changed: boolean }[]
      graphRoles?: { id: string; provider: string; hooks: string[] }[]
    }>(target)
    const actions = [v.trust, v['allow-once'], v.disable, v.cancel, v.revoke].filter(Boolean)
    if (v.deny) throw new Error('INVALID_DECISION')
    const node = v.candidate ?? v.role
    if (node !== undefined) {
      if (actions.length) throw new Error('INVALID_DECISION')
      const run = await api<Run>(path(arg))
      if (!run.team) throw new Error('TEAM_REQUIRED')
      if (run.stateVersion !== current.stateVersion) throw new Error('STALE_RUN')
      const candidate = v.candidate === undefined ? undefined : run.team.candidates.find((c) => c.id === node)
      const role =
        v.role === undefined || !Object.hasOwn(run.team.roles, node) ? undefined : run.team.roles[node]
      if (!candidate && !role) throw new Error(v.role !== undefined ? 'UNKNOWN_ROLE' : 'UNKNOWN_CANDIDATE')
      return print({
        ...current,
        node,
        attemptId: (candidate ?? role)!.attemptId,
        providerHookInvocations: null,
        hostHooks: run.input.graph
          ? role
            ? (current.graphRoles?.find((x) => x.id === node)?.hooks ?? [])
            : (current.graphRoles ?? [])
          : 'not_assigned',
      })
    }
    if (cmd === 'decide' && current.request?.id !== arg) throw new Error('STALE_DECISION')
    if (!actions.length || v.preview) return print(current)
    if (actions.length !== 1) throw new Error('INVALID_DECISION')
    const { request, stateVersion } = current
    if (current.graphRoles && (v.revoke || v.trust || v.disable)) throw Error('INVALID_DECISION')
    if (v.revoke) return print(await send(target + '/revoke', { stateVersion }))
    if (!request) throw new Error('STALE_DECISION')
    if (!v.cancel && current.selected.some((h) => h.changed)) throw new Error('RESOURCE_CHANGED')
    const decision = v.trust ? 'trust' : v.disable ? 'disable' : v.cancel ? 'cancel' : 'allow_once'
    if (v.trust || v['allow-once']) {
      if (!v.confirm) {
        console.error(clean(JSON.stringify(current, null, 2)))
        console.error('훅 지문 ' + request.fingerprint)
      }
      if (v.confirm && v.confirm !== request.fingerprint) throw new Error('STALE_CONFIRMATION')
      if (
        !v.confirm &&
        !(await confirm(v.trust ? '표시한 훅 지문을 저장하고 허용할까요?' : '이번 실행에 한 번 허용할까요?'))
      )
        return
    }
    const r = await send<Run>(target, { stateVersion, fingerprint: request.fingerprint, decision })
    return started(r)
  }
  if (cmd === 'open') {
    const r = await api<Run & { allowedActions: string[] }>(path(arg))
    if (v.takeover) {
      if (!terminal().interactive) throw Error('EDITOR_TTY_REQUIRED')
      if (!r.allowedActions?.includes('takeover')) throw Error('TAKEOVER_UNAVAILABLE')
      console.log(clean(r.input.dir), r.id)
      if (!(await confirm('모델 응답이 끝난 뒤 이 작업의 PC 전용 편집 사본을 준비할까요?'))) return
      return started(await send<Run>(path(arg) + '/takeover', { stateVersion: r.stateVersion }))
    }
    const lease = await readLease(api, r, rest[0])
    print(lease)
    if (v.shell || v['edit-in-code']) return openLease(api, r, v.shell ? 'shell' : 'code', rest[0])
    return
  }
  if (['pause', 'resume', 'handoff'].includes(cmd)) {
    const r = await api<Run>(path(arg))
    if (cmd === 'handoff') validateLease(r, rest[0])
    return started(await send<Run>(path(arg) + '/' + cmd, { stateVersion: r.stateVersion }))
  }
  if (cmd === 'watch') {
    if (v.submission !== undefined && (await api<Run>(path(arg))).submissionId !== id.parse(v.submission))
      throw new Error('SUBMISSION_MISMATCH')
    return v.context ? print(await api(path(arg) + '/context')) : watch(arg)
  }
  if (cmd === 'receipt') return receiptResult(await api<ReceiptView>('/receipts/' + arg))
  if (cmd === 'prepare') {
    const run = await api<Run>(path(arg))
    if (!run.team && (v.candidate !== undefined || v.group || v['all-groups']))
      throw new Error('TEAM_REQUIRED')
    const body = prepareInput.parse({
      stateVersion: run.stateVersion,
      full: !!v.full,
      candidate: v.candidate,
      groupIds: v.group,
      allGroups: v['all-groups'],
    })
    if (v.preview) return print(body)
    await send(path(arg) + '/prepare', body)
    return watch(arg)
  }
  if (cmd === 'reject') {
    const run = await api<Run>(path(arg))
    if (v.retract) {
      const d = run.rejection
      if (!d || d.status !== 'pending' || run.state !== 'reject_pending') throw new Error('STALE_DECISION')
      if (v.preview) return print(d)
      return show(
        await send<Run>(path(arg) + '/withdraw', { stateVersion: run.stateVersion, decisionId: d.id }),
      )
    }
    if (
      !(await consent(
        '반려를 요청할까요? 10초 안에 철회할 수 있습니다.',
        hashBody(['reject', run.id, run.stateVersion]),
        {
          id: arg,
          goal: run.input.goal,
          root: run.input.dir,
        },
      ))
    )
      return
    return show(
      await send(path(arg) + '/reject', { stateVersion: run.stateVersion, generation: run.generation ?? 0 }),
    )
  }
  if (cmd === 'approve' || (cmd === 'diff' && v.final)) {
    const selected = cmd === 'approve' || v.candidate !== undefined ? await api<Run>(path(arg)) : undefined
    if (v.candidate !== undefined && selected?.team?.selected !== v.candidate)
      throw new Error('CANDIDATE_REVIEW_REQUIRED')
    const f = await api<
      Review & { stateVersion: number; patch: string; root: string; state: string; staleReason?: string }
    >(path(arg) + '/final')
    if (selected && selected.stateVersion !== f.stateVersion) throw new Error('STALE_APPROVAL')
    if (cmd === 'diff') {
      if (v.json) return print(f)
      console.error(f.state, f.reviewHash, '만료 ' + f.expiresAt)
      if (f.staleReason) console.error(f.staleReason + ' · prepare로 최종본을 다시 준비하세요.')
      process.stdout.write(f.patch)
      return
    }
    if (f.state !== 'waiting_approval' || f.staleReason || Date.parse(f.expiresAt) <= Date.now())
      throw new Error('STALE_APPROVAL')
    const postTest = v['no-post-test']
      ? false
      : (v['post-test'] ??
        selected?.input.graph?.nodes.find((n) => n.kind === 'Apply')?.config.postTest ??
        false)
    const { patch, ...review } = f
    if (!v.json) console.error(patch)
    const confirmation = hashBody(['apply', arg, f.reviewHash, postTest, !!v['accept-existing']])
    if (
      !(await consent('표시된 최종 변경을 원본에 적용할까요?', confirmation, {
        ...review,
        postTest,
        ...(v.json ? { patch } : {}),
      }))
    )
      return
    if (
      f.existing.length &&
      !v['accept-existing'] &&
      (!process.stdin.isTTY ||
        v.confirm ||
        !(await confirm('목표 외 기존 실패 ' + f.existing.length + '건을 유지한 채 적용할까요?')))
    )
      throw new Error('EXISTING_FAILURE_CONFIRMATION_REQUIRED')
    return receiptResult(
      await send(path(arg) + '/apply', {
        stateVersion: f.stateVersion,
        reviewHash: f.reviewHash,
        generation: f.generation,
        postTest,
        acceptExisting: f.acceptExisting,
      }),
    )
  }
  if (cmd === 'undo') {
    const run = await api<Run>(path(arg))
    const receiptId = id.parse(v.receipt ?? run.receiptId)
    const url = '/receipts/' + receiptId
    const receipt = await api<ReceiptView>(url)
    if (receipt.runId !== arg) throw new Error('RECEIPT_MISMATCH')
    if (Boolean(v.partial) !== Boolean(v.group?.length)) throw new Error('GROUP_REQUIRED')
    const groups = v.group?.map((g) => id.parse(g))
    if (
      !(await consent('선택한 변경을 백업 시점으로 되돌릴까요?', hashBody(['undo', receipt, groups]), {
        receipt,
        groups: groups ?? '남은 전체',
      }))
    )
      return
    return receiptResult(await send(url + '/undo', { version: receipt.version, groups }))
  }
  if (cmd === 'recover') {
    const url = '/receipts/' + arg
    const report = await api<{ receipt: ReceiptView; observation: string }>(url + '/inspect')
    const keep = v['keep-current']
    const action = keep ? 'confirm-kept' : 'recover'
    if (
      !(await consent(
        keep
          ? '현재 상태를 그대로 유지하고 복구 잠금을 해제할까요?'
          : '중단된 작업의 확인된 변경을 복원할까요?',
        hashBody([action, report.observation]),
        report,
      ))
    )
      return
    return receiptResult(
      await send(url + '/' + action, { version: report.receipt.version, observation: report.observation }),
    )
  }
  if (cmd === 'diff' && (rest.length || v.role !== undefined || v.candidate !== undefined)) {
    const r = await api<Run>(path(arg))
    const t = r.team
    if (!t) throw new Error('TEAM_REQUIRED')
    const node = v.role ?? v.candidate ?? rest[0]
    const candidate = v.role === undefined ? t.candidates.find((c) => c.id === node) : undefined
    const role = v.candidate === undefined && Object.hasOwn(t.roles, node) ? t.roles[node] : undefined
    const result = candidate ?? role
    if (!result?.patch) throw new Error('PATCH_NOT_AVAILABLE')
    if (v.json)
      return print({
        node,
        kind: candidate ? 'candidate' : 'role',
        attemptId: result.attemptId,
        patchHash: result.patchHash,
        patch: result.patch,
      })
    process.stdout.write(result.patch)
    return
  }
  if (cmd === 'diff') {
    const result = await api<{ patch: string }>(path(arg) + '/diff')
    if (v.json) return print(result)
    // Workspace validation already rejects escape and bidi controls.
    process.stdout.write(result.patch)
    return
  }
  if (cmd === 'checks' && v.candidate !== undefined) {
    const r = await api<Run>(path(arg))
    const candidate = r.team?.candidates.find((c) => c.id === v.candidate)
    if (!candidate) throw new Error('UNKNOWN_CANDIDATE')
    return print({
      candidate: candidate.id,
      patchHash: candidate.patchHash,
      check: candidate.check,
      state: candidate.state,
      reason: candidate.reason,
    })
  }
  if (cmd === 'checks') return print(await api(path(arg) + '/checks'))
  if (cmd === 'cancel') {
    const r = await api<Run>(path(arg))
    return show(await send(path(arg) + '/cancel', { stateVersion: r.stateVersion }))
  }
  if (cmd === 'export' && v.to && v.kind) {
    const r = await api<Run>(path(arg))
    let receiptId: string | undefined, backupHash: string | undefined
    if (v.kind === 'backup') {
      receiptId = id.parse(v.receipt)
      const receipt = await api<ReceiptView>('/receipts/' + receiptId)
      if (receipt.runId !== arg || !receipt.backupHash) throw new Error('BACKUP_NOT_AVAILABLE')
      backupHash = receipt.backupHash
      if (
        !(await consent(
          '사용자 전용 JSON 파일로 원본 내용과 복구 정보를 내보낼까요?',
          hashBody([receiptId, backupHash, resolve(v.to)]),
          { destination: resolve(v.to), receipt },
        ))
      )
        return
    }
    const result = await send<{ status: string }>(path(arg) + '/exports', {
      receiptId,
      backupHash,
      kind: v.kind,
      destination: resolve(v.to),
      patchHash: r.patchHash,
      stateVersion: r.stateVersion,
    })
    if (result.status !== 'completed') process.exitCode = 1
    return print(result)
  }
  if (cmd === 'decide') {
    if (v.deny && v['allow-once']) throw new Error('INVALID_DECISION')
    const r = decisionRun!
    const tool = r.tool
    if (!tool || r.state !== 'waiting_tool_approval') throw new Error('STALE_DECISION')
    const reviewTransfer = tool.stage === 'review'
    const recipients = reviewTransfer
      ? Object.values(r.team?.roles ?? {})
          .filter((role) =>
            r.input.graph
              ? role.nodeRole === 'review' && /\.(final|finalChecks)$/.test(role.target ?? '')
              : ['review', 'coverage'].includes(role.id),
          )
          .map((role) => ({ role: role.id, provider: role.provider, model: role.model }))
      : undefined
    if (v.preview)
      return print({
        runId: r.id,
        root: r.input.dir,
        stage: tool.stage,
        command: tool.command,
        recipients,
        patch: tool.reviewPatch,
        sensitive: tool.sensitive,
        expiresAt: tool.expiresAt,
        confirm: tool.fingerprint,
      })
    if (v.confirm !== undefined && v.confirm !== tool.fingerprint) throw new Error('STALE_CONFIRMATION')
    console.error(
      clean(
        [
          reviewTransfer
            ? '허용하면 최종 병합본의 파일 전체와 검사 결과를 검토 역할에 전송합니다.'
            : tool.stage === 'final'
              ? '최종 병합본과 관련 입력을 새 사본에서 검사합니다.'
              : r.input.graph?.nodes.some((n) => n.kind === 'Check' && n.config.redGreen)
                ? '한 번 허용하면 기준본, 테스트 추가본, 구현 통합본, 전체 회귀를 최대 네 번 검사합니다. 자동 수정 후에는 다시 묻습니다.'
                : '한 번 허용하면 기준본과 후보본에서 각각 검사합니다.',
          reviewTransfer
            ? '수신자  ' + JSON.stringify(recipients)
            : '신뢰하는 프로젝트와 검토한 코드만 실행하세요. Node 권한 제한은 완전한 OS 격리를 제공하지 않습니다.',
          r.input.dir,
          tool.command.join(' '),
          '지문 ' + tool.fingerprint,
          '만료 ' + tool.expiresAt,
        ].join('\n'),
      ),
    )
    if (!v.deny && (!v['allow-once'] || tool.sensitive))
      console.error(tool.reviewPatch ?? (await api<{ patch: string }>(path(r.id) + '/diff')).patch)
    if (reviewTransfer && !v.deny && v['allow-once'] && !v.confirm)
      throw new Error('TRANSFER_CONFIRMATION_REQUIRED')
    if (
      !reviewTransfer &&
      tool.sensitive &&
      !v.deny &&
      !v['review-changes'] &&
      (v['allow-once'] || !(await confirm('검사 정의 또는 설정 변경을 검토하고 이 지문을 신뢰할까요?')))
    )
      throw new Error('REVIEW_REQUIRED')
    const allow =
      !v.deny &&
      (v['allow-once'] ||
        (await confirm(
          reviewTransfer
            ? '표시한 수신자에게 최종본과 추가 변경을 한 번 전송할까요?'
            : '이 검사 실행을 허용할까요?',
        )))
    const result = await send<Run>('/tool-requests/' + arg + '/decision', {
      decision: allow ? 'allow_once' : 'deny',
      stateVersion: r.stateVersion,
      fingerprint: tool.fingerprint,
      acceptedChanges: tool.sensitive && allow ? tool.binding : undefined,
    })
    return watch(result.id)
  }
  throw new Error('INVALID_COMMAND')
}
const tips: Record<string, string> = {
  DIRECT_CONSENT_REQUIRED:
    '별도 과금 API는 --preview를 검토하고 --confirm 지문을 지정하거나 대화형 터미널에서 승인하세요.',
  DIRECT_SCOPE_DENIED: '직접 API는 PC에서 명시한 모델로 단독 실행만 가능합니다.',
  DIRECT_API_DISABLED: 'PC 설정에서 별도 과금 API 프로필 활성 여부를 확인하세요.',
  NOT_IN_HANDOFF: '직접 편집 대기 중인 수동 실행의 single 작업본만 열 수 있습니다.',
  TAKEOVER_UNAVAILABLE: '단일 실행의 모델 응답을 기다리는 동안에만 편집을 요청할 수 있습니다.',
  DELIVERY_UNCONFIRMED: '이전 요청의 전달 여부가 미확인입니다. 제공자 이력과 요청 키를 대조하세요.',
  EDITOR_TTY_REQUIRED: '편집기와 셸은 대화형 PC 터미널에서 실행하세요.',
  EDITOR_UNAVAILABLE: 'VS Code 설치 경로를 확인하세요.',
  BOT_NOT_FOUND: 'bot ls에서 봇의 ID 또는 고유 별칭을 확인하세요.',
  BOT_RULE_NOT_FOUND: 'bot show <봇>에서 이 봇에 등록된 규칙 ID를 확인하세요.',
  BOT_EVENT_NOT_FOUND: '해당 규칙의 기록에서 이벤트가 있는 원래 회차 ID를 선택하세요.',
  STALE_BOT: '봇 설정이 바뀌었습니다. bot show <봇>으로 상태를 확인하세요.',
  STALE_BOT_VERSION: '봇이나 규칙의 상태가 바뀌었습니다. bot show <봇>으로 현재 상태를 확인하세요.',
  BOT_GH_NOT_INSTALLED: 'GitHub CLI를 설치하거나 AC_GH_EXE에 gh.exe의 전체 경로를 지정하세요.',
  BOT_GH_LOGIN_OR_ACCESS: 'gh auth status에서 인증 계정과 GitHub 저장소 읽기 권한을 확인하세요.',
  BOT_GITHUB_SOURCE_CHANGED: '연결할 때의 GitHub 계정과 저장소가 맞는지 PC에서 확인하세요.',
  BOT_WEBHOOK_SECRET_REQUIRED: 'AC_BOT_WEBHOOK_SECRET에 32바이트 이상의 임의 비밀값을 설정하세요.',
  BOT_WEBHOOK_LISTEN_FAILED: '선택 수신기용 8767 포트 사용 여부를 확인하세요.',
  REMOTE_ORIGIN_INVALID: '경로 없이 HTTPS 주소를 --remote-origin에 지정하세요.',
  REMOTE_PORT_INVALID: '8765와 8767을 제외한 1024~65535 포트를 사용하세요. 기본값은 8766입니다.',
  REMOTE_ALREADY_ENABLED: 'PC의 휴대폰 연결에서 기존 원격 연결을 끈 후 주소를 변경하세요.',
  REMOTE_DISABLED: 'PC의 휴대폰 연결에서 원격 제어를 먼저 켜세요.',
  REMOTE_LISTEN_FAILED: '원격 전용 포트를 사용할 수 없습니다. 사용 중인 포트를 확인하세요.',
  PAIR_TTY_REQUIRED: '출력 리디렉션 없이 이 PC의 대화형 터미널에서 실행하세요.',
  PAIR_WIDER_TERMINAL_REQUIRED: '터미널 창을 키운 뒤 다시 실행하세요.',
  PAIRING_EXPIRED: '연결 요청이 만료됐거나 다른 창에서 처리했습니다. 등록 기기를 확인하세요.',
  PAIR_EXPIRED: '연결 요청이 만료됐습니다. pair로 다시 연결하세요.',
  PAIR_DECIDED: '다른 창에서 처리한 요청입니다. PC에서 등록 기기를 확인하세요.',
  FLOW_NOT_FOUND: '저장한 캔버스가 없습니다. flow list에서 ID를 확인하세요.',
  FLOW_VERSION_NOT_FOUND: 'flow history <ID>로 저장 버전을 확인하세요.',
  STALE_FLOW_VERSION: '다른 버전이 저장됐습니다. flow history와 flow compare로 변경을 확인하세요.',
  INVALID_FLOW_ID: 'flow list에서 확인한 캔버스의 ID를 입력하세요.',
  INVALID_FLOW_FILE: '1 MiB 이내 UTF-8 JSON 파일의 실제 경로를 확인하세요.',
  INVALID_FLOW_VERSION:
    '새 캔버스는 ID와 버전 없이 저장하세요. 기존 캔버스를 갱신하려면 --id와 --version을 함께 지정하세요.',
  MODEL_REQUIRED: 'doctor에서 확인한 로컬 모델 ID를 --model 또는 --역할 제공자:모델ID 형식으로 지정하세요.',
  INVALID_INPUT: '요청 값을 확인하세요. .\\daydream.cmd help',
  INVALID_ROLE_SKILL: '이미 배정한 역할에 --role-skill code=스킬ID 형식으로 지정하세요.',
  INVALID_ADVISORY: '검토 역할을 먼저 배정하고 --advisory review 또는 --advisory coverage를 지정하세요.',
  ROLE_REQUIRED: '레시피에 필요한 역할과 제공자를 빠짐없이 지정하세요. .\\daydream.cmd help',
  LOCAL_PLANNER_REQUIRED: '--plan ollama:모델ID 또는 --plan lmstudio:모델ID로 로컬 계획 역할을 배정하세요.',
  TEAM_REQUIRED: '이 동작은 팀 실행에서만 사용할 수 있습니다.',
  STALE_DECISION: '보류 중인 결정을 확인하세요. 확정된 반려는 철회할 수 없습니다.',
  CANNOT_PROCEED: '진행 중인 후보의 최소 성공 수와 실행 상태를 확인하세요.',
  CANDIDATE_REVIEW_REQUIRED:
    '준비된 후보와 다릅니다. prepare <실행ID> --candidate <후보>로 준비하고 다시 검토하세요.',
  VERIFIED_CANDIDATE_REQUIRED: '검증을 통과한 후보를 --candidate로 선택하세요.',
  DEPENDENCY_REQUIRED: '필수 묶음을 포함하거나 --all-groups로 전체를 선택하세요.',
  CODE_GROUP_REQUIRED: '코드 변경 묶음을 하나 이상 선택하세요.',
  UNKNOWN_ROLE: '실행에 배정된 역할 ID를 --role로 지정하세요.',
  SUBMISSION_MISMATCH: '해당 실행의 제출 번호를 확인하세요.',
  TRANSFER_CONFIRMATION_REQUIRED:
    'decide <권한 ID> --preview로 수신자와 변경분을 확인한 뒤 --allow-once --confirm <지문>으로 추가 전송을 허용하세요.',
  UNKNOWN_CANDIDATE: '실행에 있는 후보 ID를 --candidate로 지정하세요.',
  PATCH_NOT_AVAILABLE: '패치가 생성된 역할이나 후보를 지정하세요.',
  PLAN_CHANGED: '실행 계획이 바뀌었습니다. 다시 미리보기하고 전송 대상을 확인하세요.',
  STALE_CONFIRMATION: '요청이 바뀌었습니다. --preview로 새 지문을 확인하세요.',
  UI_OPEN_FAILED: '터미널에 표시한 주소를 이 PC의 브라우저에서 60초 안에 여세요.',
  LOCAL_ONLY_REQUIRED: '--local-only는 Ollama 또는 LM Studio의 확인된 로컬 모델만 사용할 수 있습니다.',
  LOCAL_ONLY_UNVERIFIED: '서버의 클라우드 차단과 로컬 모델 파일을 확인하세요.',
  CONTEXT_REVOKED: '전송 권한이 바뀌었습니다. 새 세션에서 허용할 자료를 다시 선택하세요.',
  SESSION_SCOPE_CHANGED:
    '같은 세션은 수신자와 파일 범위를 유지합니다. 변경하려면 새 실행이나 체크포인트 분기를 사용하세요.',
  CHECKPOINT_REQUIRED: '--base checkpoint --checkpoint 실행ID를 함께 지정하세요.',
  CHECKPOINT_RECIPIENT_REQUIRED: '분기할 때는 --provider 또는 --profile로 수신자를 직접 지정하세요.',
  STALE_QUESTION: '이미 응답했거나 만료된 질문입니다. 세션의 최신 실행을 확인하세요.',
  RESOURCE_CHANGED: '선택한 스킬·훅이 변경됐습니다. 변경 사항을 검토한 뒤 새로 실행하세요.',
  CLAUDE_LOGIN_REQUIRED:
    '기존 Claude 로그인이 유효하지 않습니다. Claude Code에서 로그인한 뒤 doctor --provider claude로 확인하세요.',
  LOCAL_INFERENCE_REQUIRED: '개인 봇·자동화·원격 실행에는 모든 역할에 검증된 로컬 모델을 지정하세요.',
  RESEARCH_MODEL_RESTRICTED:
    '연구·평가 전용 모델입니다. 일반 작업은 ollama:gemma4:12b 등 적합한 모델을 지정하세요.',
  CLAUDE_PRODUCT_SCOPE:
    'DayDream 자체 소스에는 구독 Claude Code를 사용하지 않습니다. 로컬 모델을 선택하세요.',
  GEMINI_NOT_FOUND: 'Gemini CLI를 찾지 못했습니다. 설치한 공식 CLI의 경로를 확인하세요.',
  GEMINI_LOGIN_REQUIRED:
    '개인 무료·Google AI Pro·Ultra의 Gemini CLI 로그인은 2026년 6월 18일 종료됐습니다. 기존 조직용 Code Assist 이용 자격을 확인하세요.',
  GEMINI_CONSUMER_SUNSET:
    'Gemini CLI의 개인 Google 로그인 지원이 종료됐습니다. 개인 계정만 있다면 캔버스에서 세 AI 협업을 선택하세요.',
  GEMINI_INELIGIBLE: '기존 조직용 Code Assist 사용 자격과 조직 정책을 확인하세요.',
  GEMINI_PROJECT_REQUIRED: '조직의 Code Assist용 Google Cloud 프로젝트 설정과 권한을 확인하세요.',
  CLAUDE_BILLING_RESTRICTED: 'Claude Code 사용량과 결제 설정을 확인하세요. 자동으로 API로 전환하지 않습니다.',
  LOCAL_SERVER_OFFLINE: '이 PC에서 선택한 로컬 모델 서버를 시작한 뒤 진단하세요.',
  LOCAL_LINK_UNVERIFIED: 'LM Link 비활성 상태를 확인할 수 없습니다.',
  HOOK_REVOKED: '훅 실행 권한이 회수됐습니다. 새 실행에서 다시 확인하세요.',
  LOCAL_NO_EDITS:
    '모델이 변경된 파일을 반환하지 않아 패치를 만들지 않았습니다. 바꿀 코드와 결과를 구체적으로 지정하세요.',
  LOCAL_CONTEXT_LIMIT:
    '모델의 입력 한도를 초과했습니다. 파일 범위를 줄이거나 문맥이 더 큰 모델을 선택하세요.',
  SKILL_MODEL_MISMATCH: '선택한 스킬이 요구하는 모델을 --model로 지정하세요.',
  UNSUPPORTED_MODEL: 'doctor에서 사용할 수 있는 모델 ID를 확인하세요.',
  RESOURCE_NOT_FOUND: '해당 항목을 찾지 못했습니다. doctor --dir . --skills로 목록을 확인하세요.',
  UNSAFE_FILE_ATTRIBUTES: '별도 권한이나 특수 속성이 있는 대상은 자동 교체하지 않습니다.',
  GROUP_REQUIRED: '--partial 및 --group <그룹 ID>를 함께 지정하세요.',
  STALE_APPROVAL: '최종본을 다시 준비한 후 검토하세요.',
  UNDO_CONFLICT:
    '적용 후 원본이 바뀌었습니다. 전체 Undo를 중단했습니다. 영수증에서 안전한 그룹을 선택하세요.',
  DAEMON_OFFLINE: '먼저 .\\daydream.cmd up 을 실행하세요.',
  VERSION_MISMATCH:
    '다른 버전의 데몬이 실행 중입니다. 기존 작업을 마친 뒤 이전 설치 폴더에서 데몬을 종료하고 DayDream을 다시 여세요.',
  COMMIT_REQUIRED: 'Git 커밋이 없는 폴더는 --base current 로 실행하세요.',
  INTERACTIVE_CONFIRMATION_REQUIRED:
    '터미널에서 확인하거나 전송 시 --send, 검사 시 --allow-once 또는 --deny 를 명시하세요.',
  INVALID_COMMAND: '명령과 ID를 확인하세요. .\\daydream.cmd help',
  TEST_REQUIRED: '코딩 팀과 적용 가능한 단독 실행은 --test로 프로젝트 검사를 지정해야 합니다.',
  FILE_REQUIRED: '--file <상대 경로> 로 전송할 파일을 지정하세요.',
  BASE_CHANGED: '선택한 자료가 바뀌었습니다. 미리보기를 다시 확인한 뒤 새 요청을 만드세요.',
  GOAL_REQUIRED: '수정할 내용을 큰따옴표 안에 입력하세요.',
  REQUEST_NOT_FOUND: '현재 저장소에 접수 기록이 없습니다. 자동으로 다시 전송하지 않습니다.',
  PORT_IN_USE: '8765 포트의 소유자를 확인하세요. 토큰을 보내지 않았습니다.',
  UNSAFE_PATH: '폴더 및 파일 경로를 확인하세요. 링크와 상위 경로는 허용하지 않습니다.',
}
if (import.meta.main)
  runCli().catch((err) => {
    const code = err.name === 'ZodError' ? 'INVALID_INPUT' : String(err.message)
    console.error(clean(code), tips[code] ?? '')
    process.exitCode = exitCode(code, err.status, err.code)
  })
export function exitCode(code: string, status?: number, kind?: string) {
  if (status === 423 || /RECOVERY_REQUIRED|PROJECT_LOCKED/.test(code)) return 6
  if (
    /^(DAEMON_OFFLINE|PORT_IN_USE|PORT_UNAVAILABLE|WRONG_DAEMON|VERSION_MISMATCH|STARTUP_FAILED|STARTUP_TIMEOUT)$/.test(
      code,
    )
  )
    return 5
  if (
    status === 401 ||
    status === 403 ||
    /AUTH_REQUIRED|LOGIN_REQUIRED|LOCAL_ONLY|SECRET_DETECTED|HOOK_REVOKED|SCOPE_CHANGED|POLICY_CHANGED|^REVIEW_REQUIRED$|UNSAFE_PATH|TRANSFER_CONFIRMATION_REQUIRED|DIRECT_SCOPE_DENIED|DIRECT_AUTH_REJECTED|DIRECT_CONSENT_REQUIRED|DIRECT_API_DISABLED|EDITOR_TTY_REQUIRED|NOT_IN_HANDOFF/.test(
      code,
    )
  )
    return 4
  if (
    status === 409 ||
    /^(STALE_|CANDIDATE_REVIEW_REQUIRED|BASE_CHANGED|RESOURCE_CHANGED|PLAN_CHANGED|UNDO_CONFLICT)/.test(code)
  )
    return 3
  if (
    kind?.startsWith('ERR_PARSE_ARGS') ||
    status === 400 ||
    /^(INVALID_|UNKNOWN_|TEAM_REQUIRED|MODEL_REQUIRED|GROUP_REQUIRED|TEST_REQUIRED|FILE_REQUIRED|GOAL_REQUIRED|CHECKPOINT_REQUIRED|CHECKPOINT_RECIPIENT_REQUIRED|PROFILE_MISMATCH|RECEIPT_MISMATCH|SUBMISSION_MISMATCH)/.test(
      code,
    )
  )
    return 2
  return 1
}

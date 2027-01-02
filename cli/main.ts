import { isPaid, paidByProfile, paidProfiles } from '../shared/contracts.ts'
import { toolAccess } from '../shared/contracts.ts'
import { parseArgs } from 'node:util'
import {m7,m8,m9,milestone,requireM7Profile} from '../daemon/rust-host.ts'
import {nativeArgs,nativeError,markResult,pcCommand} from './rust-cli.ts'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as pause } from 'node:timers/promises'
import {
  active,
  canReviseTurn,
  assignment,
  clean,
  prepareInput,
  retryInput,
  pcLineComment,canvasLineComment,
  roleId,
  teamInput,
  version,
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
import { hashBody,home as profileHome } from '../shared/local.ts'
import { candidateLineAuthors } from '../web/candidate-gate.js'
import { acknowledge, connect, pending, up } from './client.ts'
import { launchUi } from './ui.ts'
import { teamControl } from './team-control.ts'
import { executeFlow, parseFlowCommand } from './flow.ts'
import { executeBot } from './bot.ts'
import { commandGuide, commands, exits } from './commands.ts'
import { readLease, validateLease, openLease } from './manual.ts'
import { pair, remoteOptions, rotate, terminal } from './remote.ts'

const help = `DayDream · 개인용 ${version} · 원본 변경은 최종 승인 후 실행

  ${m9?pcCommand+' ui':m8?'.\\DayDream-M8.cmd web':pcCommand}                            웹 앱 열기
  ${pcCommand} native                     Windows 네이티브 작업실 · 실행, 참여 CLI, 검토 및 Undo
  ${pcCommand} native-recovery            데몬 없이 DB 확인과 영수증 복구 · Windows
  ${pcCommand} tui                        전체 화면 터미널 · Ctrl+B 뒤에 명령 키
    ↑↓ 실행과 봇, ←→ 후보, 1/2/3 로그·Diff·훅, a/b 검토, x 반려, u 철회, ? 도움말, q 종료
  ${pcCommand} --json                     실행과 응답 대기 현황 조회
  ${pcCommand} --version                  버전 확인

  ${pcCommand} ui [--usage | --swarm] [--no-open]  집중 화면 · 사용량 · 다단계 스웜 초안
  ${pcCommand} flow list                      캔버스 목록
  ${pcCommand} flow load <ID> [--version N]  배선 JSON 조회
  ${pcCommand} flow history <ID>             저장 버전 목록
  ${pcCommand} flow compare <ID> --from 1 --to 2
  ${pcCommand} flow copy <ID> [--version N] [--name "새 이름"]
  ${pcCommand} flow save <파일.json> [--id ID --version 현재번호] [--name "이름"]
  ${pcCommand} flow validate <ID 또는 파일.json> [--version N]     노드·포트 오류 점검
  ${pcCommand} flow plan <ID 또는 파일.json> [--version N]         수신자·실행 순서 확인
  ${pcCommand} flow run <ID 또는 파일.json> [--version N] [--preview|--send|--confirm 지문] [--watch]
  ${pcCommand} up | status | doctor [--dir "프로젝트"] | down
  ${pcCommand} doctor --provider antigravity --acp [--capabilities-only | --resume-check]
    AC_AGY_EXE에 공식 agy.exe 절대 경로 지정 · 기능만 조회하거나 빈 세션 확인
  ${pcCommand} open <실행 ID> --brief --provider claude|gemini|antigravity [--file 상대경로] [--include-goal]
    직접 편집 대기 중인 사본의 인계 자료를 PC 터미널에만 표시합니다. --file 반복 가능
  ${pcCommand} up --remote-origin https://기기.네트워크.ts.net [--remote-port 8766]
  ${pcCommand} pair                         터미널에서 QR 발급과 6자리 대조 후 휴대폰 연결
  ${pcCommand} token rotate                 확인 후 모든 원격 기기와 대기 QR 회수
  ${pcCommand} bot ls | bot show <봇>        목록과 상세 정보. 봇은 ID 또는 고유 별칭
  ${pcCommand} bot state <봇> pause [--cancel-runs] | resume    봇 중지·재개
  ${pcCommand} bot auto <봇> <규칙ID> pause|resume|run           규칙 하나만 제어
  ${pcCommand} bot auto <봇> <규칙ID> replay <원래 회차ID>       과거 이벤트로 한 번 더 실행
    진행 중인 실행 취소와 과거 이벤트 재생은 별도 확인 또는 --preview 후 --confirm <지문>
  ${pcCommand} doctor --dir . --skills [--provider 이름] [--local-only] [--skill 이름 | --hook 이름]
    프로젝트 관리 스킬은 실행 중인 데몬에 연결한 상태에서 함께 확인합니다.
  ${pcCommand} run single --dir "프로젝트" --base current --file src/main.mjs "수정 요청"
    --scope proposal_only|applicable    기본값 proposal_only. 적용 가능 실행은 검사 필수
    --create 새파일 --remove 기존파일 --move 원본=새파일    삭제·이동 원본은 --file에도 지정
    --target "목표 테스트 이름"         기존 실패가 있어도 목표 통과를 확인한 뒤 별도 승인
    --provider codex|claude|gemini|ollama|lmstudio|isolated|manual 또는 --profile 프로필ID
    선택 기능 · --provider openai-api|anthropic-api|gemini-api|xai-api 또는 --profile 프로필ID
      single과 명시 모델 전용 · 별도 API 과금 · 최대 출력 4096토큰 · 금액 미확인
      --preview로 확인 후 --confirm 지문 또는 대화형 별도 동의 필요
    --model 모델명 [--local-only]       로컬 서버는 모델 필수. 로그인 CLI의 기본 모델은 생략
    --local-steps 2~6 [--local-check [--local-detail]]   단일 로컬 실행에서 추가 읽기 허용. 중간 검사는 매번 승인 필요
    --skill 이름이나ID --hook 이름이나ID   여러 번 지정 가능. --choose 대화형 선택
    --base commit|current|selected      기본값은 Git HEAD, 커밋이 없으면 current
    --base checkpoint --checkpoint 실행ID    선택한 수정안만 새 세션에서 다시 검토
    --session 세션ID "추가 지시"          기존 범위로 새 턴
    --file <상대 경로>                 여러 번 지정 가능. 전송 및 편집할 파일
    --test <파일.test.mjs>             single은 로컬 검사 전용. 팀 실행은 각 역할에도 전송
    --preview                         전송 전에 요청과 자료 확인
    --send                            확인 질문 없이 선택한 수신자에게 전송
    --watch                           완료 또는 권한 대기까지 관찰
  ${pcCommand} run <팀 레시피> --dir . --file 코드 --test 테스트 [--scope applicable] "요청"
    plan-and-code    --plan 로컬모델 --code AI
    fix-and-test     역할 생략 시 Gemma 4 계획 · Codex 구현 · Claude Code 테스트 · Codex 리뷰
                     직접 지정 시 --code AI --test-agent AI
    best-of-n        --a AI --b AI [--min-success 1|2]
    local-to-review  --plan 로컬모델 --review AI --coverage AI    읽기 전용, --test 생략 가능
    AI는 codex|claude|gemini[:모델] 또는 ollama:모델|lmstudio:모델|isolated:모델. 로컬 전용은 --local-only
    [--plan AI] [--review AI] [--coverage AI] [--advisory review|coverage] [--role-skill 역할=ID]
    [--max-calls 횟수] [--timeout-sec 초] [--max-cost-usd 금액] [--preview | --confirm 지문 | --send]
  ${pcCommand} proceed <실행 ID>           최소 성공 수를 충족한 뒤 남은 후보 중단 요청
  ${pcCommand} diff <실행 ID> [역할 | --role 역할 | --candidate 후보]   checks <실행 ID> [--candidate 후보]
  ${pcCommand} comment <실행 ID> --role 작성자 [--candidate 후보] --file 파일 --line 번호 [--side old|new] "검토 의견"
  ${pcCommand} comment <실행 ID> --resolve-note 메모ID | --reopen-note 메모ID
  ${pcCommand} retry <실행 ID> --role 역할 [--memo 지시] [--assignment AI] [--answer-id 질문ID] [--watch]
  ${pcCommand} ls [--all] [--watch]      ${pcCommand} request <요청 키>
  ${pcCommand} watch <실행 ID>            ${pcCommand} cancel <실행 ID>
  ${pcCommand} watch <실행 ID> [--submission 제출ID] --context     ${pcCommand} context <세션 ID>
  ${pcCommand} context <세션 ID> --pin "규칙" [--hours 24] | --forget 기억ID | --exclude 자료 | --reset
  ${pcCommand} send <세션 ID> "추가 지시" [--next] [--send] [--watch]
    --next       현재 응답 뒤에 순서대로 전달할 지시 예약 (최대 8개)
    --revise     검사·적용 준비 중인 결과를 만료하고 지시를 변경해 새 턴 시작
    --source-turn 실행ID   같은 세션에서 이전 지시 원문을 선택해 다시 첨부
  ${pcCommand} context <세션 ID> --withdraw 요청키   전송 대기 중인 지시 취소
  ${pcCommand} answer <질문 ID> "답변" [--send] [--watch]
  ${pcCommand} live <실행 ID> [answer|shared|defer <질문 ID>]    팀·캔버스 진행과 응답
  ${pcCommand} live <실행 ID> revise <범위 번호>    검사 중 지시 변경 · live의 checkRevision.options 순서
  ${pcCommand} isolate <실행 ID> shell|agent [--role 역할] [--file 경로]    편집 사본의 오프라인 격리 실행
  ${pcCommand} isolate <실행 ID> agent --role 역할 --workflow [--file 경로]    PC에서 로컬 역할 인계·격리·제출
  ${pcCommand} consult <실행 ID> gemini --model 모델 [--file 경로]    조직용 CLI 상담·이어서 질문
  ${pcCommand} consult <실행 ID> antigravity [--file 경로]    PC 전용 ACP 단일 상담
  ${pcCommand} advise <실행 ID> <노드 ID>                   PC에서 자문 후 답변 선택
  ${pcCommand} advise <실행 ID> role:<로컬 역할>             보류한 담당자에게 자문 예약
  ${pcCommand} deps-pin pytest|vitest --dir 폴더             격리 의존성 승인 지문 표시
  ${pcCommand} files binary <후보> <대상> --dir 폴더 [--preview]    PC 전용 바이너리 생성·교체
  ${pcCommand} files remove <대상> --dir 폴더 [--preview]           PC 전용 바이너리 삭제
  ${pcCommand} files move <원본> <목적지> --dir 폴더 [--preview]   폴더·파일 이동, 대소문자 변경
  ${pcCommand} files list | files inspect <파일 영수증 ID>
  ${pcCommand} worktree list | worktree release <실행 ID> [--preview]    중단된 비공개 Git 작업본 정리
  ${pcCommand} files undo|recover|keep <파일 영수증 ID> [--preview]
  ${pcCommand} writes                       적용·복구 중인 작업과 operation ID
  ${pcCommand} writes stop <operation ID>   이번 작업만 안전하게 중단 요청
    파일 쓰기는 PC 대화형 승인 또는 --confirm <계획 지문>이 필요합니다.
  ${pcCommand} pause <실행 ID> | resume <실행 ID>
  ${pcCommand} open <실행 ID> [single] [--shell | --code]   직접 편집권이 있는 수동 사본
  ${pcCommand} open <실행 ID> --takeover    모델 응답 종료 후 PC 편집 요청
  ${pcCommand} handoff <실행 ID> [single]      저장한 편집 사본 수집
  ${pcCommand} hooks <실행 ID> [--candidate 후보 | --role 역할]
  ${pcCommand} hooks <실행 ID> [--allow-once | --trust | --disable | --cancel | --revoke]
  ${pcCommand} decide <권한 ID> [--preview | --allow-once | --deny]
    검사 정의 변경은 --review-changes, 추가 리뷰 전송은 --confirm <미리보기 지문>으로 확인
  ${pcCommand} export <실행 ID> --kind patch|report --to <새 .patch 또는 .json 파일>
  ${pcCommand} prepare <실행 ID> [--candidate 후보ID] [--group ID ... | --all-groups] [--full] [--preview]
    --preview는 선택한 경로와 제외한 경로, 누락된 필수 묶음과 의존 이유를 보여줍니다.
  ${pcCommand} diff <실행 ID> --final     ${pcCommand} approve <실행 ID> [--candidate 후보] [--post-test|--no-post-test]
  ${pcCommand} reject <실행 ID> [--retract]   반려 후 10초 안에 철회 가능
  ${pcCommand} receipt <영수증 ID>         ${pcCommand} undo <실행 ID> [--receipt ID] [--partial --group <그룹 ID>]
  ${pcCommand} recover <영수증 ID> [--preview | --keep-current]
  ${pcCommand} database inspect              데몬 중지 후 읽기 전용 조회
  ${pcCommand} run single --dir 경로 --file 파일 --preview
    첫 프로젝트 등록 검토 후 --project-confirm 지문으로 등록만 수행
  ${pcCommand} database resume --confirm 지문   전환 중단 시 현재 DB 유지
  ${pcCommand} database recover <영수증 ID> [--keep-current] [--confirm 지문]
    코드 UUID, file-UUID, batch-UUID 지원. 묶음은 자식 복구 후 일시 정지하며 --keep-current로 종료합니다.
  ${pcCommand} skill-root list --dir 작업폴더
  ${pcCommand} skill-root add|remove 검색폴더 --dir 작업폴더 [--preview | --confirm 지문]
  ${pcCommand} export <실행 ID> --kind backup --receipt <영수증 ID> --to <새 .json 파일>
  ${pcCommand} gc [--days 3] [--dry-run]
  변경 명령은 PC 확인을 요구합니다. --preview로 확인 지문을 조회할 수 있습니다.

예제
  ${pcCommand} run fix-and-test --dir . --file total.mjs --test total.test.mjs --plan ollama:gemma4:12b --code codex --test-agent claude --review codex --scope applicable --watch "배송비 중복 계산을 고쳐줘"
  ${pcCommand} run single --dir ".\\templates\\금액 계산" --base current --file total.mjs --test total.test.mjs --watch "배송비를 주문당 한 번만 더해줘"

--json으로 결과를 출력할 수 있습니다. Ctrl+C는 관찰만 종료합니다.

${m8?commandGuide.replaceAll('daydream ',pcCommand+' '):commandGuide}`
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
function parseAssignment(value: string, skills?: string[]) {
  const split = value.indexOf(':')
  const provider = split < 0 ? value : value.slice(0, split)
  const model = split < 0 ? undefined : value.slice(split + 1)
  if (['ollama', 'lmstudio','isolated'].includes(provider) && !model) throw new Error('MODEL_REQUIRED')
  return assignment.parse({ provider, model, skills })
}
function describeTeam(run: Run) {
  const t = run.team!
  const lines = [
    [
      run.input.recipe,
      run.input.scope,
      '배정 ' + t.calls + '/' + t.maxCalls,
      ...(t.usageTotal?['전송 '+t.usageTotal.sent+' · 응답 대기 '+t.usageTotal.pending+' · 예약 '+t.usageTotal.reserved+' · 미전송 '+t.usageTotal.unsent]:[]),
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
    if(r.attemptUsage)lines.push('  시도 전송 '+r.attemptUsage.sent+'회 · 입력 '+(r.attemptUsage.input_tokens??'—')+
      ' · 출력 '+(r.attemptUsage.output_tokens??'—')+' · 역할 누계 '+(r.roleUsage?.sent??r.attemptUsage.sent)+'회')
    if(t.instructionHash&&r.question)lines.push('  공통 지시와 수신자를 유지합니다. 대상을 바꾸려면 PC에서 다시 계획하세요.')
    if (r.question && run.input.graph)
      lines.push('  ' + r.question + `\n  ${pcCommand} tui에서 실행을 선택한 뒤 Ctrl+B e로 답변 검토 · 제한된 작업은 PC 웹 캔버스에서 확인하세요.`)
    else if (r.question)
      lines.push(
        '  [응답 필요] ' +
          r.question +
          `\n  ${pcCommand} retry ` +
          run.id +
          ' --role ' +
          r.id +
          ' --answer-id ' +
          r.questionId +
          ' --memo "답변"',
      )
    if (r.patchHash) lines.push(`  ${pcCommand} diff ` + run.id + ' --role ' + r.id)
  }
  for (const c of t.candidates) {
    const tests = c.check.candidate
    const passed = tests?.filter((test) => test.status === 'passed').length
    lines.push(
      [
        c.id === t.selected ? '선택' : '후보',
        c.id,
        c.usageTotal?'작성 전송 '+c.usageTotal.sent+'회 · 입력 '+(c.usageTotal.input_tokens??'—')+' · 출력 '+(c.usageTotal.output_tokens??'—'):undefined,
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
            g.reason,
            ...(g.requires??[]).map(edge=>'함께 선택 '+edge.id+' ('+edge.reason+')'),
            c.id === t.selected && t.selectedGroups?.includes(g.id) ? '선택' : '',
            ...g.paths,
          ]
            .filter(Boolean)
            .join(' · '),
      )
    if (run.state === 'waiting_selection' && c.state === 'passed')
      lines.push(`  ${pcCommand} prepare ` + run.id + ' --candidate ' + c.id)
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
    lines.push([c.stale ? '지난 의견' : c.resolvedAt?'해결됨':'의견',c.id,c.candidate?.id,c.role,c.path,c.side,c.line,c.text].filter(Boolean).join(' · '))
  if (t.canProceed && ['running', 'waiting_tool_approval'].includes(run.state))
    lines.push(`느린 후보 중단 후 계속  ${pcCommand} proceed ` + run.id)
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
      '반려 보류 · ' + run.rejection.deadline + ` 이전 철회  ${pcCommand} reject ` + run.id + ' --retract',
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
      `훅 확인  ${pcCommand} hooks ` + run.id + `   결정  ${pcCommand} decide ` + run.hookRequest?.id,
    )
  if (run.state === 'waiting_handoff') console.log(`수동 편집 위치  ${pcCommand} open ` + run.id)
  if (run.state === 'paused') console.log(`재개  ${pcCommand} resume ` + run.id)
  if (run.summary) console.log(clean(run.summary))
  if (run.question)
    console.log(
      '확인 필요 · ' + clean(run.question) + `\n답변  ${pcCommand} answer ` + run.questionId + ' "답변"',
    )
  if (run.patchHash) console.log(`패치 확인  ${pcCommand} diff ` + run.id)
  if (run.state === 'waiting_tool_approval')
    console.log(
      (run.tool?.command[0]==='paid.node'?'유료 API 승인 · PC에서 검토 / 거절 --deny':run.tool?.stage === 'review' ? '추가 리뷰 전송 허용 또는 거절' : '검사 허용 또는 거절') +
        `  ${pcCommand} decide ` +
        run.tool?.id,
    )
  if (run.watchedChanges) console.log('모델 실행 중 선택 파일 또는 Git 상태 변경이 감지됐습니다.')
  if (run.state === 'waiting_approval')
    console.log(
      `최종 차이  ${pcCommand} diff ` + run.id + ` --final\n적용 검토  ${pcCommand} approve ` + run.id,
    )
  if (run.state === 'review_blocked')
    console.log(`적용 보류 · 문제 해결 후  ${pcCommand} prepare ` + run.id + ' --full')
  if (run.receiptId) console.log(`영수증  ${pcCommand} receipt ` + run.receiptId)
  if (run.state === 'recovery_required') console.log(`복구  ${pcCommand} recover ` + run.receiptId)
  if (run.state === 'proposal_ready') console.log(`검사 결과  ${pcCommand} checks ` + run.id)
}
export async function runCli(args = process.argv.slice(2), getClient = connect, launcher=false) {
  if(m7)requireM7Profile(profileHome)
  const native=m8?await nativeArgs<ReturnType<typeof legacyArgs>>(args,launcher):undefined
  if (native?native.route==='version':args.length === 1 && args[0] === '--version') {
    console.log('DayDream ' + version)
    return
  }
  if (native?native.route==='deprecated':args.includes('--recover') && args.includes('undo')) {
    const message =
      `${pcCommand} undo --recover는 실행하지 않습니다. ${pcCommand} ls --all에서 미완료 영수증을 확인하고 ${pcCommand} recover <영수증 ID>를 사용하세요.`
    if (args.includes('--json')) print({ message, changed: false })
    else console.error(message)
    process.exitCode = 2
    return
  }
  function legacyArgs() {
    const opening = args.find((x) => x !== '--json') === 'open'
    if (args.includes('--edit-in-code')) throw Error('INVALID_COMMAND')
    return parseArgs({
    args: opening ? args.map((a) => (a === '--code' ? '--edit-in-code' : a)) : args,
    allowPositionals: true,
    options: {
      'no-open': { type: 'boolean' },
      usage: { type: 'boolean' },
      swarm: { type: 'boolean' },
      'project-confirm': {type:'string'},
      shell: { type: 'boolean' },
      'edit-in-code': { type: 'boolean' },
      workflow: { type: 'boolean' },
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
      'resolve-note': { type:'string' },
      'reopen-note': { type:'string' },
      line: { type: 'string' },
      side: { type: 'string' },
      assignment: { type: 'string' },
      'answer-id': { type: 'string' },
      'all-groups': { type: 'boolean' },
      retract: { type: 'boolean' },
      dir: { type: 'string' },
      provider: { type: 'string' },
      acp: { type: 'boolean' },
      'capabilities-only': { type: 'boolean' },
      brief: {type:'boolean'},
      'include-goal': {type:'boolean'},
      'resume-check': { type: 'boolean' },
      model: { type: 'string' },
      profile: { type: 'string' },
      'local-only': { type: 'boolean' },
      'local-steps': { type: 'string' },
      'local-check': { type: 'boolean' },
      'local-detail': { type: 'boolean' },
      skills: { type: 'boolean' },
      choose: { type: 'boolean' },
      skill: { type: 'string', multiple: true },
      hook: { type: 'string', multiple: true },
      session: { type: 'string' },
      'source-turn': { type: 'string' },
      withdraw: { type: 'string' },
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
      revise: { type: 'boolean' },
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
  }
  const { values: v, positionals: [cmd, arg, ...rest] } = native?.parsed??legacyArgs()
  if (native?native.route==='help':v.help || cmd === 'help') {
    if (v.json) print({ version, commands, exitCodes: exits, usage: help })
    else console.log(help)
    return
  }
  if(v['project-confirm']!==undefined&&(cmd!=='run'||arg!=='single'||v.checkpoint||
    !/^[a-f0-9]{64}$/.test(v['project-confirm'])))throw Error('INVALID_COMMAND')
  if(cmd==='skill-root'){
    if(!arg||!['add','remove','list'].includes(arg)||rest.length!==(arg==='list'?0:1)||
      Object.keys(v).some(k=>!['dir','json','preview','confirm'].includes(k))||
      (v.preview&&v.confirm)||(arg==='list'&&v.confirm))throw Error('INVALID_COMMAND')
    const {api,send}=await getClient()
    const path='/skills/roots', body={dir:resolve(v.dir??'.'),action:arg,path:rest[0]?resolve(rest[0]):undefined}
    const result=await api<{fingerprint?:string}>(path,body)
    if(arg==='list'||v.preview||(!v.confirm&&(!terminal().interactive||v.json)))return print(result)
    if(!result.fingerprint||(v.confirm!==undefined&&v.confirm!==result.fingerprint))throw Error('STALE_CONFIRMATION')
    if(!v.confirm) {
      print(result)
      if(!await confirm('이 프로젝트의 스킬 검색 경로만 변경할까요?'))return
    }
    return print(await send(path,{...body,confirm:result.fingerprint}))
  }
  if(native?native.route==='recovery':cmd==='native-recovery'){
    if(arg!==undefined||Object.keys(v).some(k=>k!=='json'))throw Error('INVALID_COMMAND')
    const {launchRecovery}=await import('../daemon/native-recovery.ts')
    await launchRecovery()
    if(v.json)print({opened:true,protocol:3,mode:'recovery_only'})
    else console.log('DayDream · 오프라인 복구')
    return
  }
  if (cmd==='database') {
    if(!arg||!['inspect','resume','recover'].includes(arg)||
       Object.keys(v).some(k=>!['json','keep-current','confirm'].includes(k))||
       (arg!=='recover'&&(rest.length||v['keep-current']))||
       (arg==='recover'&&(rest.length!==1||!id.safeParse(rest[0].replace(/^(?:file|batch)-/,'')).success))||
       (arg==='inspect'&&v.confirm!==undefined)||(arg==='resume'&&!v.confirm))
      throw Error('INVALID_COMMAND')
    const {recoveryOnly}=await import('../daemon/recovery-only.ts')
    return print(await recoveryOnly(rest[0],!!v['keep-current'],v.confirm))
  }
  if(cmd==='worktree'){
    if(!arg||!['list','release'].includes(arg)||rest.length!==(arg==='list'?0:1)||
      Object.keys(v).some(k=>!['json','preview','confirm'].includes(k))||
      (v.preview&&v.confirm!==undefined)||(arg==='list'&&(v.preview||v.confirm!==undefined)))
      throw Error('INVALID_COMMAND')
    const {api,send}=await getClient()
    if(arg==='list')return print(await api('/worktrees'))
    const url='/worktrees/'+id.parse(rest[0])+'/release'
    const plan=await api<{fingerprint:string}>(url,{})
    if(v.preview||(v.confirm===undefined&&(v.json||!terminal().interactive)))return print(plan)
    if(!plan.fingerprint||(v.confirm!==undefined&&v.confirm!==plan.fingerprint))throw Error('STALE_CONFIRMATION')
    if(v.confirm===undefined) {
      print(plan)
      if(!await confirm('이 시도의 비공개 Git 작업본과 소유권이 확인된 임시 복사본을 정리할까요?'))return
    }
    return print(await send(url,{confirm:plan.fingerprint}))
  }
  if(cmd==='writes'){
    if(Object.keys(v).some(k=>k!=='json') ||
      (arg===undefined?rest.length!==0:arg!=='stop'||rest.length!==1||!id.safeParse(rest[0]).success))
      throw Error('INVALID_COMMAND')
    const {api,send}=await getClient()
    return print(arg==='stop'?await send('/writes/'+id.parse(rest[0])+'/stop',{}):await api('/writes'))
  }
  if(cmd==='files'){
    if(!arg||!['binary','move','remove','list','inspect','undo','recover','keep'].includes(arg)||
      Object.keys(v).some(k=>!['dir','json','preview','confirm'].includes(k))||
      (v.preview&&v.confirm!==undefined))throw Error('INVALID_COMMAND')
    const initial=['binary','move','remove'].includes(arg)
    const read=['list','inspect'].includes(arg)
    if(initial!==!!v.dir || (read&&(v.preview||v.confirm!==undefined)) ||
      rest.length!==(arg==='list'?0:arg==='binary'||arg==='move'?2:1) ||
      (!initial&&arg!=='list'&&!/^file-[a-f0-9-]{36}$/.test(rest[0])))throw Error('INVALID_COMMAND')
    const {api,send}=await getClient()
    if(read)return print(await api('/files'+(arg==='inspect'?'/'+rest[0]:'')))
    const input=initial?{kind:arg,root:resolve(v.dir!),from:fileName(rest[0]),to:rest[1]?fileName(rest[1]):undefined}
      :{kind:arg,id:rest[0]}
    const result=await api<{fingerprint:string}>('/files/preview',input)
    if(v.preview||(v.confirm===undefined&&(v.json||!terminal().interactive)))return print(result)
    if(!result.fingerprint||(v.confirm!==undefined&&v.confirm!==result.fingerprint))throw Error('STALE_CONFIRMATION')
    if(v.confirm===undefined){
      print(result)
      const question=arg==='keep'?'현재 디스크 상태와 임시 경로를 그대로 두고 복구 잠금을 해제할까요?':
        arg==='undo'||arg==='recover'?'표시한 파일 작업을 원래 상태로 되돌릴까요?':
          '이 계획의 모든 경로를 이번 한 번만 승인하고 원본을 변경할까요?'
      if(!await confirm(question))return
    }
    try { return print(await send('/files/apply',{input,confirm:result.fingerprint})) }
    catch(error) {
      if(!v.json)console.error('files list로 파일 영수증을 확인하세요. partial 상태는 files recover <ID>로 복구할 수 있습니다.')
      throw error
    }
  }
  if(cmd==='advise'){
    if(!arg||rest.length!==1||Object.keys(v).length||!terminal().interactive)throw Error('INVALID_COMMAND')
    const {advise}=await import('./advise.ts')
    return advise((await getClient()).api,id.parse(arg),rest[0],prompt,confirm)
  }
  if(cmd==='consult'){
    if(!arg||rest.length!==1||!['gemini','antigravity'].includes(rest[0])||
      Object.keys(v).some(k=>!['model','file'].includes(k))||
      (rest[0]==='gemini'?!v.model:v.model!==undefined)||!terminal().interactive)throw Error('INVALID_COMMAND')
    const {consult}=await import('./official-handoff.ts')
    return consult((await getClient()).api,id.parse(arg),rest[0],v.model,v.file??[],prompt,confirm)
  }
  if(cmd==='deps-pin'){
    if((arg!=='pytest'&&arg!=='vitest')||rest.length||Object.keys(v).some(k=>k!=='dir'))
      throw Error('INVALID_COMMAND')
    const {dependencyPreview}=await import('../daemon/offline-checks.ts')
    return print(await dependencyPreview(resolve(v.dir??'.'),arg))
  }
  if(v.workflow&&cmd!=='isolate')throw Error('INVALID_COMMAND')
  if(cmd==='isolate'){
    if(!arg||rest.length!==1||!['shell','agent'].includes(rest[0])||Object.keys(v).some(k=>!['file','role','workflow'].includes(k))||
      (v.workflow&&(!v.role||rest[0]!=='agent'))||
      (v.role!==undefined&&!/^[a-zA-Z0-9_.-]{1,64}$/.test(v.role)))
      throw Error('INVALID_COMMAND')
    const {isolate}=await import('./isolate.ts')
    return isolate((await getClient()).api,id.parse(arg),rest[0],v.file??[],prompt,confirm,v.role,!!v.workflow)
  }
  if(v.brief||v['include-goal']){
    if(cmd!=='open'||!v.brief||!arg||rest.length||!v.provider||
      !['claude','gemini','antigravity'].includes(v.provider)||
      Object.keys(v).some(k=>!['provider','brief','include-goal','file'].includes(k)))
      throw Error('INVALID_COMMAND')
    if(!terminal().interactive)throw Error('ACP_TTY_REQUIRED')
    const {showOfficialHandoff}=await import('./official-handoff.ts')
    const {api}=await getClient()
    return showOfficialHandoff(api,id.parse(arg),v.provider,v.file??[],!!v['include-goal'],confirm)
  }
  if (v.acp || v['resume-check']||v['capabilities-only']) {
    if (
      cmd !== 'doctor' ||
      arg !== undefined ||
      !v.acp ||
      v.provider !== 'antigravity' ||
      (v['capabilities-only']&&v['resume-check'])||
      Object.keys(v).some((k) => !['provider', 'acp', 'resume-check','capabilities-only'].includes(k))
    )
      throw Error('INVALID_COMMAND')
    if (!terminal().interactive) throw Error('ACP_TTY_REQUIRED')
    const { checkAntigravity } = await import('./antigravity.ts')
    const result = await checkAntigravity(!!v['resume-check'], confirm,!!v['capabilities-only'])
    if (result) print(result)
    return
  }
  if (native?native.route==='native':cmd === 'native') {
    if (arg !== undefined || Object.keys(v).some(k => k !== 'json')) throw Error('INVALID_COMMAND')
    if (getClient === connect) await up()
    const {api}=await getClient()
    const project=m9?process.env.DAYDREAM_M9_PROJECT:undefined
    const result=await api<{opened:boolean;protocol:number}>('/native/workbench',
      project?{dir:project,draft:process.env.DAYDREAM_M9_DRAFT}:{}).catch(error=>{
      if(error.status===404)throw Error('NATIVE_DAEMON_REQUIRED')
      throw error
    })
    if(!result.opened||result.protocol!==3)throw Error('NATIVE_VIEW_PROTOCOL')
    if(v.json)print(result)
    else console.log('DayDream · Windows')
    return
  }
  if (native?['summary','tui'].includes(native.route):!cmd || cmd === 'tui') {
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
  if (native?native.route==='device':cmd === 'pair' || cmd === 'token') {
    invalid((cmd === 'pair' ? arg !== undefined : arg !== 'rotate') || rest.length || Object.keys(v).length)
    return (cmd === 'pair' ? pair : rotate)(getClient, terminal())
  }
  const path = (runId: string) => '/runs/' + id.parse(runId)
  if (cmd === 'live') {
    invalid(Object.keys(v).some(k=>k!=='json') || (rest.length &&
      (rest.length!==2 || (rest[0]==='revise' ? !/^[1-9]\d*$/.test(rest[1]) :
        !['answer','shared','defer'].includes(rest[0]) || !id.safeParse(rest[1]).success))))
    const target = path(arg)
    return teamControl(await getClient(),target,rest,prompt,confirm,print)
  }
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
  invalid(v.withdraw !== undefined && (cmd !== 'context' || !id.safeParse(v.withdraw).success))
  invalid(v.revise && (cmd !== 'send' || v.next))
  invalid(
    v['source-turn'] !== undefined && (cmd !== 'send' || v.next || !id.safeParse(v['source-turn']).success),
  )
  invalid(cmd !== 'ui' && (v['no-open']||v.usage||v.swarm))
  invalid(cmd !== 'reject' && v.retract)
  invalid(cmd !== 'prepare' && v['all-groups'])
  invalid(cmd !== 'prepare' && cmd !== 'undo' && v.group)
  invalid(v.group && v['all-groups'])
  invalid(v.candidate !== undefined && !['prepare', 'approve', 'diff', 'checks', 'hooks','comment'].includes(cmd))
  invalid(v.role !== undefined && !['retry', 'comment', 'diff', 'hooks'].includes(cmd))
  invalid(cmd!=='comment' && v.role !== undefined && v.candidate !== undefined)
  invalid((v.assignment !== undefined || v['answer-id'] !== undefined) && cmd !== 'retry')
  invalid((v.line !== undefined || v.side !== undefined) && cmd !== 'comment')
  invalid(v.memo !== undefined && !['retry', 'comment'].includes(cmd))
  invalid(v.final && (cmd !== 'diff' || v.role !== undefined || rest.length))
  invalid(cmd === 'run' && !runInput.shape.recipe.safeParse(arg).success)
  // Reject malformed commands before bootstrapping or contacting the daemon.
  const plain = ['up', 'down', 'status', 'doctor', 'ui', 'ls', 'gc']
  const byId = [
    'request',
    'origin',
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
  if (cmd === 'retry') roleId.parse(v.role)
  const noteId=v['resolve-note']??v['reopen-note']
  if(noteId!==undefined)invalid(cmd!=='comment'||!id.safeParse(noteId).success||rest.length||
    (v['resolve-note']!==undefined&&v['reopen-note']!==undefined)||
    Object.keys(v).some(flag=>!['resolve-note','reopen-note','json','preview'].includes(flag)))
  else if (cmd === 'comment') invalid(!v.role || v.file?.length !== 1 || !v.line || (rest.length && v.memo !== undefined))
  if (cmd === 'ui') {
    invalid((v.usage&&v.swarm)||Object.keys(v).some((key) => !['json', 'no-open','usage','swarm'].includes(key)))
    return launchUi(!!v['no-open'], !!v.json,v.usage?'usage':v.swarm?'swarm':undefined)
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
            isPaid(p.provider)
              ? '별도 API 과금 · 인증 미확인'
              : p.modelSource === 'claude-candidates'
                ? '버전별 후보 · 계정 권한 미확인'
                : p.modelSource === 'codex-bundled'
                  ? '내장 목록'
                  : p.modelSource === 'codex-cli'
                    ? 'CLI 목록'
                    : '',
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
  const { api, send: rawSend } = await getClient()
  const send = <T>(path:string,body:object,onJournal?:(key:string)=>void) =>
    rawSend<T>(path,body,onJournal,getClient===connect&&terminal().interactive&&!v.json?confirm:undefined)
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
    if(m8)markResult('receipt',r.state)
    else if (['partial', 'pending', 'undoing', 'preparing'].includes(r.state)) process.exitCode = 6
    else if (['aborted_before_write', 'failed_rolled_back'].includes(r.state)) process.exitCode = 3
    if (r.postTest && r.postTest !== 'passed' && r.state === 'applied') {
      const why =
        r.postEvidence?.input === 'changed'
          ? '적용 직후 원본 입력이 변경되어 격리 사본의 결과를 사용할 수 없습니다.'
          : '사후 검사에서 통과를 확인하지 못했습니다.' +
            (r.postEvidence ? ' 격리 사본 · ' + clean(r.postEvidence.reason ?? r.postTest) : '')
      console.error(
        why +
          ` 적용은 유지됩니다. ${pcCommand} undo ` +
          r.runId +
          ' --preview 로 영수증과 원복 범위를 확인하세요.',
      )
    }
  }
  async function watch(runId?: string, source = api, initialCursor=0) {
    let after = initialCursor,
      canProceed = false
    let missingAt: number | undefined
    let disconnected=false
    // Only repeat a GET on the same authenticated client. All state changes
    // continue to go through the journal and require their own confirmation.
    async function read<T>(url:string):Promise<T>{
      for(let retry=0;;retry++){
        try{
          const result=await source<T>(url)
          if(disconnected)console.error('다시 연결했습니다. 마지막으로 표시한 순번부터 이어갑니다.')
          disconnected=false
          return result
        }catch(error){
          const e=error as {status?:number;name?:string;cause?:{code?:string}}
          const transient=e.name==='TimeoutError'||['ECONNRESET','ECONNREFUSED','EPIPE','UND_ERR_SOCKET',
            'ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT'].includes(e.cause?.code??'')
          if(e.status||!transient||retry>=6)throw error
          if(!disconnected)console.error('연결이 끊겼습니다. 진행 상태 조회만 다시 시도합니다.')
          disconnected=true
          await pause(Math.min(500*2**retry,5000))
        }
      }
    }
    while (true) {
      let events: Event[]
      try{
        events=await read<Event[]>((runId ? path(runId) : '') + '/events?after=' + after)
      }catch(err){
        if((err as Error).message!=='STALE_CURSOR')throw err
        console.error('보존된 이벤트 범위가 바뀌어 현재 상태와 순번을 다시 받습니다.')
        const snapshot=await read<{runs:Run[];cursor:number}>('/runs/snapshot')
        if(!runId){
          if(v.json)print(snapshot)
          else snapshot.runs.forEach(brief)
          after=snapshot.cursor
          continue
        }
        const run=snapshot.runs.find(r=>r.id===runId)??await read<Run>(path(runId))
        after=run.latestCursor
        if(!v.json&&active.includes(run.state))brief(run)
        events=[]
      }
      for (const e of events) {
        if (runId && (e.runId !== runId || e.seq !== after + 1)) {
          const fresh = await read<Run>(path(runId))
          console.error('이벤트 순번이 끊겨 현재 실행 상태부터 다시 표시합니다.')
          after = fresh.latestCursor
          if (!v.json && active.includes(fresh.state)) brief(fresh)
          break
        }
        after = runId ? e.seq : e.globalId
        if (!v.json) console.error(e.at.slice(11, 19), e.runId, e.phase)
        else if (!runId) console.log(JSON.stringify(e))
      }
      if (runId) {
        const result = await read<Run>(path(runId))
        if (after < result.latestCursor && (events.length || missingAt !== after)) {
          missingAt=events.length ? undefined : after
          continue
        }
        if (after !== result.latestCursor) {
          console.error('지난 기록을 읽을 수 없어 최신 상태로 동기화했습니다.')
          after = result.latestCursor
        }
        if (!v.json && result.team?.canProceed && !canProceed && result.state === 'running')
          console.error(`최소 성공 수 충족 · 느린 후보 중단 후 계속  ${pcCommand} proceed ` + runId)
        canProceed = !!result.team?.canProceed
        if (
          ['paused', 'waiting_hook_approval', 'waiting_handoff', 'waiting_tool_approval'].includes(
            result.state,
          ) ||
          !active.includes(result.state)
        ) {
          if(m8)markResult('run',result.state)
          else if (['failed', 'unknown', 'stopped'].includes(result.state)) process.exitCode = 1
          else if (result.state === 'review_blocked') process.exitCode = 3
          else if (result.state === 'recovery_required') process.exitCode = 6
          return show(result)
        }
      }
      if (!runId && events.length >= 200) continue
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
    if(m8)markResult('export',result.status)
    else if (result.status !== 'completed') process.exitCode = 1
    return print(result)
  }
  if (cmd === 'ls') {
    const snapshot=v.watch ? await api<{runs:Run[];cursor:number}>('/runs/snapshot') : undefined
    const runs = snapshot?.runs ?? await api<Run[]>('/runs')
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
    if (snapshot) await watch(undefined,api,snapshot.cursor)
    return
  }

  type Preview = {
    context: {
      localView?: import('../daemon/local-trace.ts').LocalView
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
  async function approved(plan: Preview, provider = v.provider, model = v.model) {
    const target = plan.context.route.provider
    const paid = isPaid(target)
    const billing = '기존 CLI 로그인과 별도 API 과금 · 한 번 호출 · 최대 출력 4096토큰 · 금액 미확인'
    if (paid) {
      if (
        !(provider === target || paidByProfile(v.profile) === target) ||
        (provider !== undefined && provider !== target) ||
        (v.profile !== undefined && v.profile !== paidProfiles[target]) ||
        cmd !== 'run' ||
        arg !== 'single' ||
        !model ||
        plan.context.route.model !== model ||
        plan.context.route.profile !== paidProfiles[target]
      )
        throw Error('DIRECT_SCOPE_DENIED')
      console.error(billing)
    } else if (isPaid(provider) || paidByProfile(v.profile)) throw Error('PROFILE_MISMATCH')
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
          ...(plan.context.localView?[
            '첫 호출의 입력 범위  '+JSON.stringify(plan.context.localView),
            ...(v['local-steps']?['추가 읽기 허용 · 최대 '+v['local-steps']+'회'+
              (v['local-check']?' · 중간 검사 개별 승인 후 결과 건수 전달':'')+
              (v['local-detail']?' · 실패 분류, 비교 연산과 허용 파일의 위치 포함':'')]:[]),
          ]:[]),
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
    if (isPaid(r.route?.provider)) throw Error('DIRECT_SCOPE_DENIED')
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
    if (v.revise) {
      if (!canReviseTurn(r)) throw new Error('STALE_TURN')
      console.error(clean('이전 검사와 승인 만료 · 지시 변경 후 재작업 · '+(r.changed??[]).join(', ')))
    }
    const body = {
      parentId: r.id,
      stateVersion: r.stateVersion,
      reviseVersion: v.revise ? r.instructionVersion ?? r.turn ?? 1 : undefined,
      goal,
      allowSend: true,
      questionId: cmd === 'answer' ? arg : undefined,
      sourceTurn: v['source-turn'],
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
            '\n먼저 예약한 지시가 끝난 뒤 같은 수신자에게 새 턴으로 보낼까요? 별도의 모델 호출입니다.',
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
    if (!goal && !v.preview && !v['project-confirm']) throw new Error('GOAL_REQUIRED')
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
        model ??=
          (await prompt(
            isPaid(provider) ? '별도 과금 API 모델 ID (필수) > ' : '모델명 (CLI 기본값은 Enter) > ',
          )) || undefined
        if (isPaid(provider) && (!model || !selected.models.includes(model)))
          throw Error(model ? 'UNSUPPORTED_MODEL' : 'MODEL_REQUIRED')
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
    const paid = isPaid(provider) ? provider : paidByProfile(v.profile)
    if (paid && !model) throw Error('MODEL_REQUIRED')
    if (
      paid &&
      (v['local-only'] ||
        (provider !== undefined && provider !== paid) ||
        (v.profile !== undefined && v.profile !== paidProfiles[paid]))
    )
      throw Error('DIRECT_SCOPE_DENIED')
    const files = v.file ?? checkpoint?.input.files ?? []
    if (!files.length && !v.create?.length && !checkpoint?.input.create?.length) {
      if (v.send || !process.stdin.isTTY) throw new Error('FILE_REQUIRED')
      const path = await prompt(
        '전달할 파일의 상대 경로를 입력하세요. 여러 파일은 --file을 반복해 지정하세요.\n> ',
      )
      if (!path) throw new Error('FILE_REQUIRED')
      files.push(path)
    }
    const first=arg==='single'&&!checkpoint?
      await api<{root:string;registration?:number;head:string|null}>('/project',{dir}):undefined
    const base =
      checkpoint?.input.base ??
      v.base ??
      ((first??await api<{ head: string | null }>('/project', { dir })).head ? 'commit' : 'current')
    const input = selection.parse({
      dir,
      files: files.map(fileName),
      create: v.create?.map(fileName) ?? checkpoint?.input.create,
      remove: v.remove?.map(fileName) ?? checkpoint?.input.remove,
      moves: v.move?.map((value) => {
        const [from, to, extra] = value.split('=')
        if (!from || !to || extra !== undefined) throw new Error('INVALID_MOVE')
        return { from: fileName(from), to: fileName(to) }
      }) ?? checkpoint?.input.moves,
      tests: (v.test ?? checkpoint?.input.tests ?? []).map(fileName),
      base,
    })
    if(first?.registration===0) {
      const {firstProject}=await import('./project-registration.ts')
      if(!await firstProject(api,{...input,dir:first.root},{
        interactive:terminal().interactive&&!v.preview&&!v.json&&!v.send&&!v.confirm,
        localOnly:!!v['local-only'],scope:v.scope,confirm:v['project-confirm'],prompt,ask:confirm,print,
      }))return
    } else if(v['project-confirm'])throw Error('PROJECT_REVISION_CHANGED')
    const info = await api<{
      root: string
      head: string | null
      baseHash: string
      send: string[]
      testOnly: string[]
      projectPolicy?:Record<string,unknown>
      gitChanges?: { path: string; headToIndex: string; indexToDisk: string }[]
    }>('/preview', input)
    if (v.preview && !goal) return print(info)
    let requestedScope=v.scope
    if(!requestedScope&&arg==='single'&&input.tests.length&&!checkpoint&&terminal().interactive&&
      !v.preview&&!v.json&&!v.send&&!v.confirm&&info.projectPolicy?.writable!==false) {
      requestedScope=await confirm('이번 요청에서 최종 승인 후 원본을 변경할 수 있게 할까요? 거절하면 제안만 작성합니다.')?
        'applicable':'proposal_only'
    }
    const body = runInput.parse({
      ...input,
      dir: info.root,
      provider,
      profile: v.profile,
      model,
      skills,
      hooks,
      localOnly: v['local-only'],
      ...(v['local-steps']!==undefined?{localSteps:Number(v['local-steps'])}:{}),
      ...(v['local-check']?{localCheck:true}:{}),
      ...(v['local-detail']?{localDetail:true}:{}),
      checkpoint: v.checkpoint,
      goal,
      recipe: arg,
      team,
      scope: requestedScope ?? (arg === 'local-to-review' ? 'read_only' : 'proposal_only'),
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
            projectPolicy: info.projectPolicy,
          }),
      ),
    )
    if (team) {
      const planHash = await teamConsent('/plan', body)
      if (!planHash) return
      return started(await send<Run>('/runs', { ...body, planHash }))
    }
    const plan = await api<Preview>('/plan', body)
    if (!(await approved(plan, provider, model))) return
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
    if(noteId) {
      const note=run.team?.comments.find(n=>n.id===noteId)
      if(!note||note.stale)throw Error('STALE_PATCH')
      const body={stateVersion:run.stateVersion,comment:noteId,resolved:!!v['resolve-note']}
      if(v.preview)return print({...body,note})
      return show(await send<Run>(path(arg)+'/comments/status',body))
    }
    const role = run.input.graph ? v.role! : roleId.parse(v.role)
    const attempt = run.team?.roles[role]
    if (!attempt?.patchHash) throw new Error('PATCH_NOT_AVAILABLE')
    const candidate=run.team?.candidates.find(c=>c.id===v.candidate)
    if(v.candidate&&!candidate)throw Error('STALE_PATCH')
    const body = (run.input.graph?canvasLineComment:pcLineComment).parse({
      stateVersion: run.stateVersion,
      role,
      candidate:candidate?{id:candidate.id,attemptId:candidate.attemptId,patchHash:candidate.patchHash}:undefined,
      attemptId: attempt.attemptId,
      patchHash: attempt.patchHash,
      path: fileName(v.file![0]),
      side: v.side ?? 'new',
      line: Number(v.line),
      text: v.memo ?? rest.join(' '),
    })
    if(candidate&&!candidateLineAuthors(run,candidate,body).some(a=>a.id===role))throw Error('LINE_AUTHOR_CHANGED')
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
  if(cmd==='origin'){
    const target=path(arg)+'/origin'
    const info=await api<{state:string;digest?:string}>(target)
    print(info)
    if(info.state!=='pending'||v.preview||v.json)return
    if(await confirm('Git 변경 원인을 직접 조사했으며 이 실행을 격리하고 새 기준만 허용할까요?'))
      return print(await send(target+'/ack',{digest:info.digest,cause:'investigated',freshOnly:true}))
    return
  }
  if (cmd === 'request') {
    const result = await api('/requests/' + arg)
    acknowledge(arg)
    return print(result)
  }

  if (cmd === 'context') {
    const target = '/sessions/' + arg
    const s = await api<{ revision: number; head: string }>(target)
    const actions = [v.pin, v.forget, v.exclude, v.reset, v.withdraw].filter((x) => x !== undefined)
    if (!actions.length) return print(s)
    if (actions.length !== 1) throw new Error('INVALID_COMMAND')
    if (v.withdraw) {
      const { stateVersion } = await api<Run>(path(s.head))
      return print(await send(target + '/messages/' + id.parse(v.withdraw) + '/cancel', { stateVersion }))
    }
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
      drift?:{canDisable?:boolean}
      canTrust: boolean
      canDisable: boolean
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
          hostHooks: run.team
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
    if (v.revoke) return print(await send(target + '/revoke', { stateVersion }))
    if (!request) throw new Error('STALE_DECISION')
    if (v.trust && !current.canTrust) throw Error('ALLOW_ONCE_REQUIRED')
    if (v.disable && !current.canDisable) throw Error('HOOK_REQUIRED')
    if (!v.cancel && !current.drift && current.selected.some((h) => h.changed)) throw new Error('RESOURCE_CHANGED')
    if(current.drift&&v.disable){
      if(!current.drift.canDisable)throw Error('HOOK_REQUIRED')
      console.error('변경된 선택 훅만 이번 실행에서 제외합니다.')
    }else if(current.drift&&!v.cancel){
      if(!v['allow-once'])throw Error('ALLOW_ONCE_REQUIRED')
      console.error('변경된 디스크 본문은 사용하지 않습니다. 이번 실행은 이전 고정본으로만 계속합니다.')
    }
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
    if (r.team && cmd !== 'handoff') return teamControl({api,send},path(arg),[cmd],prompt,confirm,print)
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
    if (v.preview) return print(await api(path(arg) + '/prepare/preview', body))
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
    if(m8)markResult('export',result.status)
    else if (result.status !== 'completed') process.exitCode = 1
    return print(result)
  }
  if (cmd === 'decide') {
    if (v.deny && v['allow-once']) throw new Error('INVALID_DECISION')
    const r = decisionRun!
    const tool = r.tool
    if (!tool || r.state !== 'waiting_tool_approval') throw new Error('STALE_DECISION')
    const access=toolAccess(r,'cli')
    if (!access.deny)throw new Error('STALE_DECISION')
    if (!access.allow && !v.deny && !v.preview)
      throw new Error('PC 화면에서 유료 API 전송 검토를 열고 실제 전송 본문과 비용을 확인하세요.')
    const reviewTransfer = tool.stage === 'review' && tool.command[0]!=='paid.node'
    const recipients=tool.recipients
    const scope={access,cwd:tool.cwd,permission:tool.permission,argsHash:tool.argsHash,policyVersion:tool.policyVersion}
    if (v.preview)
      return print({
        runId: r.id,
        root: r.input.dir,
        stage: tool.stage,
        command: tool.command,
        recipients,
        ...scope,
        patch: tool.reviewPatch,
        sensitive: tool.sensitive,
        expiresAt: tool.expiresAt,
        confirm: tool.fingerprint,
      })
    if (v.confirm !== undefined && v.confirm !== tool.fingerprint) throw new Error('STALE_CONFIRMATION')
    console.error(
      clean(
        [
          JSON.stringify(scope),
          !access.allow?'유료 전송 검토는 PC에서만 가능합니다.':reviewTransfer
            ? '추가 변경을 포함해 각 역할에 표시된 검토 자료를 전송합니다.'
            : tool.localDraft?'표시한 역할의 임시 사본에서 이번 도구 한 번만 실행합니다.':tool.stage === 'final'
              ? '최종 병합본과 관련 입력을 새 사본에서 검사합니다.'
              : r.input.graph?.nodes.some((n) => n.kind === 'Check' && n.config.redGreen)
                ? '기준본, 테스트 추가본, 구현 통합본, 전체 회귀를 최대 '+tool.cwd?.length+'회 검사합니다. 자동 수정 후에는 다시 묻습니다.'
                : '한 번 허용하면 기준본과 후보본에서 각각 검사합니다.',
          !access.allow?'거절만 가능합니다.':reviewTransfer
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
  M8_PROFILE_REQUIRED:'DayDream-M8.cmd로 격리 프로필과 projects 폴더를 함께 여세요.',
  M9_CUTOVER_REQUIRED:'프로필을 활성화한 DayDream.exe에서 실행하세요. 활성화 상태와 이전 기록을 먼저 확인하세요.',
  M9_PROJECT_REQUIRED:'프로필과 소유권 폴더를 포함하지 않는 로컬 프로젝트의 실경로를 선택하세요.',
  M9_SCHEDULER_RESTART:'작업 완료 후 DayDream.exe cli down으로 데몬을 종료하고 DayDream.exe --enable-automation workbench로 시작하세요.',
  M6_PROJECT_REQUIRED:'DayDream-'+milestone+'의 projects 아래에 독립된 프로젝트 사본을 준비하세요.',
  M7_PROFILE_REQUIRED:'DayDream-M7.cmd로 격리 프로필과 projects 폴더를 함께 여세요.',
  M7_PROFILE_PRESERVE:'쓰기를 중단했습니다. 데몬을 종료하고 '+milestone+' 프로필, WAL·SHM, 백업, ownership 폴더를 함께 보존한 뒤 호환 버전에서 확인하세요.',
  M7_STORAGE_UNKNOWN:'저장 결과를 확인하지 못했습니다. 같은 요청을 반복하지 말고 데몬과 저장 프로세스가 종료된 뒤 '+(m9?'DayDream.exe cli native-recovery':'DayDream-'+milestone+'.cmd recovery')+'로 영수증을 확인하세요.',
  NATIVE_DAEMON_REQUIRED: `이 데몬에 작업실 기능이 없습니다. 작업을 마친 뒤 ${pcCommand} down으로 종료하고 현재 소스의 ${m9?'DayDream.exe workbench':m8?'DayDream-M8.cmd':'DayDream-Native.cmd'}를 여세요.`,
  NATIVE_VIEW_ACTIVE: '이미 열린 DayDream 네이티브 작업실 창을 사용하세요.',
  NATIVE_VIEW_UNAVAILABLE: 'Windows x64 개발판의 실행 파일과 해시를 확인하세요. 빌드 방법은 native/README.md에 있습니다.',
  NATIVE_VIEW_PROTOCOL: '작업실과 데몬 버전을 확인하세요. 실행 목록에서 이전 요청 결과를 먼저 확인하세요.',
  DIRECT_CONSENT_REQUIRED:
    '별도 과금 API는 --preview를 검토하고 --confirm 지문을 지정하거나 대화형 터미널에서 승인하세요.',
  DIRECT_SCOPE_DENIED: '직접 API는 PC에서 명시한 모델로 단독 실행만 가능합니다.',
  DIRECT_API_DISABLED: 'PC 설정에서 별도 과금 API 프로필 활성 여부를 확인하세요.',
  DIRECT_MODEL_MISMATCH: '응답 모델이 선택과 다릅니다. 다시 실행하기 전에 제공자 사용량을 확인하세요.',
  DIRECT_MODEL_REQUIRED: '전용 환경 변수에 유효한 모델 ID를 쉼표로 구분해 등록하세요.',
  DIRECT_KEY_REQUIRED: '선택한 API의 전용 키를 데몬 환경에 설정하세요.',
  CLAUDE_MODEL_CONFIG_INVALID: 'AC_CLAUDE_MODELS의 전체 모델 ID와 개수를 확인하세요.',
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
  INVALID_INPUT: `요청 값을 확인하세요. ${pcCommand} help`,
  INVALID_ROLE_SKILL: '이미 배정한 역할에 --role-skill code=스킬ID 형식으로 지정하세요.',
  INVALID_ADVISORY: '검토 역할을 먼저 배정하고 --advisory review 또는 --advisory coverage를 지정하세요.',
  ROLE_REQUIRED: `레시피에 필요한 역할과 제공자를 빠짐없이 지정하세요. ${pcCommand} help`,
  LOCAL_PLANNER_REQUIRED: '--plan ollama:모델ID 또는 --plan lmstudio:모델ID로 로컬 계획 역할을 배정하세요.',
  TEAM_REQUIRED: '이 동작은 팀 실행에서만 사용할 수 있습니다.',
  STALE_DECISION: '보류 중인 결정을 확인하세요. 확정된 반려는 철회할 수 없습니다.',
  CANNOT_PROCEED: '진행 중인 후보의 최소 성공 수와 실행 상태를 확인하세요.',
  CANDIDATE_REVIEW_REQUIRED:
    '준비된 후보와 다릅니다. prepare <실행ID> --candidate <후보>로 준비하고 다시 검토하세요.',
  VERIFIED_CANDIDATE_REQUIRED: '검증을 통과한 후보를 --candidate로 선택하세요.',
  DEPENDENCY_REQUIRED: '선택한 묶음의 의존 파일을 함께 고르세요. 후보의 함께 선택 목록에서 묶음 ID를 확인하거나 --all-groups를 사용하세요.',
  CODE_GROUP_REQUIRED: '코드 변경 묶음을 하나 이상 선택하세요.',
  UNKNOWN_ROLE: '실행에 배정된 역할 ID를 --role로 지정하세요.',
  SUBMISSION_MISMATCH: '해당 실행의 제출 번호를 확인하세요.',
  TRANSFER_CONFIRMATION_REQUIRED:
    'decide <권한 ID> --preview로 수신자와 변경분을 확인한 뒤 --allow-once --confirm <지문>으로 추가 전송을 허용하세요.',
  UNKNOWN_CANDIDATE: '실행에 있는 후보 ID를 --candidate로 지정하세요.',
  PATCH_NOT_AVAILABLE: '패치가 생성된 역할이나 후보를 지정하세요.',
  PLAN_CHANGED: '실행 계획이 바뀌었습니다. 다시 미리보기하고 전송 대상을 확인하세요.',
  STALE_CONFIRMATION: '요청이 바뀌었습니다. --preview로 새 지문을 확인하세요.',
  DATABASE_RECOVERY_ONLY: 'DB 전환이 중단됐습니다. database inspect로 확인하고 안내된 지문으로 database resume을 진행하세요.',
  PROJECT_TRANSFER_DENIED: '외부 전송 범위를 벗어납니다. 등록한 파일 중 허용된 범위만 선택하거나 로컬 전용으로 실행하세요.',
  PROJECT_WRITE_DENIED: '프로젝트에서 쓰기를 허용하지 않은 파일입니다.',
  PROJECT_PACKAGES_DISABLED: '이 프로젝트에서는 오프라인 패키지 준비가 꺼져 있습니다.',
  RECOVERY_READER_REQUIRED: '호환되는 판독기가 필요합니다. 데몬을 중지하고 database inspect로 형식을 확인하세요.',
  UNSUPPORTED_DATABASE: '현재 빌드가 지원하지 않는 DB입니다. database inspect로 필요한 판독기 버전을 확인하세요.',
  TRANSFER_AMBIGUOUS: '활성 DB와 전환 기록의 일치를 확인할 수 없어 복구 전용 상태를 유지합니다.',
  FILE_RECOVERY_REQUIRED: '이전된 코드 또는 파일 작업이 중단되어 있습니다. database inspect로 확인하고 database recover로 코드·파일 영수증을 먼저 처리한 뒤 묶음을 처리하세요.',
  UI_OPEN_FAILED: '터미널에 표시한 주소를 이 PC의 브라우저에서 60초 안에 여세요.',
  LOCAL_ONLY_REQUIRED: '--local-only는 Ollama 또는 LM Studio의 확인된 로컬 모델만 사용할 수 있습니다.',
  LOCAL_ONLY_UNVERIFIED: '서버의 클라우드 차단과 로컬 모델 파일을 확인하세요.',
  CONTEXT_REVOKED: '전송 권한이 바뀌었습니다. 새 세션에서 허용할 자료를 다시 선택하세요.',
  ACP_TTY_REQUIRED: 'PC의 대화형 터미널에서 직접 확인하세요. --send 옵션으로 승인할 수 없습니다.',
  ACP_EXE_REQUIRED: 'AC_AGY_EXE에 설치된 공식 agy.exe의 절대 경로를 지정하세요.',
  ACP_EXE_UNCONFIRMED: 'Google 서명 또는 실행 파일의 동일성을 확인하지 못해 중단했습니다.',
  ACP_EXTENSIONS_BLOCKED: '훅·MCP·확장 기능이 있어 ACP 세션을 중단했습니다.',
  ACP_STRICT_PROFILE_REQUIRED: 'ACP 상담은 도구가 차단된 별도 PC 프로필에서만 가능합니다. docs/owner-controls.md를 확인하세요.',
  ACP_UNSAFE_MODE: 'ACP 기본 모드를 확인할 수 없어 요청을 중단했습니다.',
  ACP_TOOL_UNEXPECTED: '예상하지 않은 도구 동작입니다. 공식 클라이언트에서 기록을 확인하세요.',
  ACP_CONSULT_FAILED: 'ACP 응답을 가져오지 못했습니다. 자동으로 다시 전송하지 않습니다.',
  GEMINI_SESSION_CHANGED: 'Gemini CLI가 같은 대화를 이어가지 못했습니다. 자동 재시도하지 않습니다.',
  ISOLATION_UNAVAILABLE: 'Windows 로컬 Docker 실행 파일과 이미지 ID를 PC 환경에 지정하세요. docs/owner-controls.md를 참고하세요.',
  ISOLATION_FAILED: '격리 작업을 끝내지 못했습니다. 편집 사본에 결과를 저장하지 않았습니다.',
  ISOLATED_COMMAND_FAILED: '격리된 명령이나 에이전트가 오류로 종료되었습니다. 이미지의 프로그램과 시간·메모리 한도를 확인하세요.',
  ISOLATED_SCOPE_DENIED: '격리 에이전트는 PC 로컬 전용 실행에서 훅과 추가 호출 없이 사용하세요.',
  LOCAL_CORRECTION_REQUIRED: '일부 파일의 편집 충돌이 남아 있어 제안을 멈췄습니다. 해당 구간을 다시 읽고 수정하세요.',
  LOCAL_SYNTAX_SCOPE: '구문 분석은 변경된 .js, .mjs, .cjs 파일 1~8개만 지원합니다.',
  BORROW_UNAVAILABLE: '원본 Git 객체를 안전하게 재사용할 수 없습니다. 독립 작업본을 선택하세요.',
  EXISTING_FILES_ONLY: '사본에 있는 기존 텍스트 파일만 --file로 지정하세요.',
  RETRY_UNPROVEN: '미접수를 입증할 수 없어 전송을 보류했습니다. 요청 키로 접수 상태를 조회하세요.',
  ACP_LOGIN_REQUIRED: '공식 agy에서 직접 로그인한 뒤 확인하세요. DayDream은 로그인 정보를 받지 않습니다.',
  ACP_FLAGS_UNAVAILABLE: '설치한 agy에서 샌드박스와 세션 격리 옵션을 확인할 수 없습니다.',
  ACP_CLOSE_UNAVAILABLE: '서버의 안전한 세션 종료 기능을 확인할 수 없어 세션을 만들지 않았습니다.',
  BRIEF_DENIED: '외부 공유가 제한된 실행이거나 직접 편집 대기 상태가 아닙니다.',
  BRIEF_UNSAFE: '경로·개인 식별 정보·비밀값·제어 문자가 있는 자료는 제외하고 다시 선택하세요.',
  BRIEF_LIMIT: '선택한 파일의 본문이 너무 큽니다. 파일을 최대 8개, 합계 48 KiB 이내로 줄이세요.',
  NEXT_TURN_UNAVAILABLE: '전송 대기 중인 요청과 현재 실행 상태를 확인하세요.',
  NEXT_TURN_FULL: '지시는 최대 8개까지 예약할 수 있습니다. context 명령으로 확인하세요.',
  NEXT_TURN_DUPLICATE: '같은 지시가 이미 대기 중입니다. context 명령에서 확인하세요.',
  SOURCE_NOT_FOUND: '최근 32턴 안에서 권한이 유지되는 이전 실행 ID를 선택하세요.',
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
  LINE_AUTHOR_CHANGED: '해당 줄과 선택한 작성자의 변경이 일치하지 않습니다. --candidate와 --role을 확인하세요.',
  STALE_PATCH: '메모나 변경안이 갱신됐습니다. 현재 회차의 변경 내용을 확인하세요.',
  LINE_NOT_FOUND: '이 패치에 일치하는 파일과 줄이 없습니다.',
  UNDO_CONFLICT:
    '적용 후 원본이 바뀌었습니다. 전체 Undo를 중단했습니다. 영수증에서 안전한 그룹을 선택하세요.',
  DAEMON_OFFLINE: `먼저 ${pcCommand} up 을 실행하세요.`,
  VERSION_MISMATCH:
    '다른 버전의 데몬이 실행 중입니다. 기존 작업을 마친 뒤 이전 설치 폴더에서 데몬을 종료하고 DayDream을 다시 여세요.',
  COMMIT_REQUIRED: 'Git 커밋이 없는 폴더는 --base current 로 실행하세요.',
  INTERACTIVE_CONFIRMATION_REQUIRED:
    '터미널에서 확인하거나 전송 시 --send, 검사 시 --allow-once 또는 --deny 를 명시하세요.',
  INVALID_COMMAND: `명령과 ID를 확인하세요. ${pcCommand} help`,
  TEST_REQUIRED: '코딩 팀과 적용 가능한 단독 실행은 --test로 프로젝트 검사를 지정해야 합니다.',
  FILE_REQUIRED: '--file <상대 경로> 로 전송할 파일을 지정하세요.',
  BASE_CHANGED: '선택한 자료가 바뀌었습니다. 미리보기를 다시 확인한 뒤 새 요청을 만드세요.',
  GOAL_REQUIRED: '수정할 내용을 큰따옴표 안에 입력하세요.',
  REQUEST_NOT_FOUND: '현재 저장소에 접수 기록이 없습니다. 자동으로 다시 전송하지 않습니다.',
  PORT_IN_USE: `${m8&&!m9?8768:8765} 포트의 소유자를 확인하세요. 토큰을 보내지 않았습니다.`,
  UNSAFE_PATH: '폴더 및 파일 경로를 확인하세요. 링크와 상위 경로는 허용하지 않습니다.',
}
if (import.meta.main){
  const launcher=m8&&!m9&&process.env.DAYDREAM_M8_LAUNCH==='1'
  delete process.env.DAYDREAM_M8_LAUNCH
  runCli(process.argv.slice(2),connect,launcher).catch((err) => {
    const code = err.name === 'ZodError' ? 'INVALID_INPUT' : String(err.message)
    console.error(clean(code), tips[code] ?? '')
    process.exitCode = exitCode(code, err.status, err.code)
  })
}
export function exitCode(code: string, status?: number, kind?: string) {
  // An unavailable engine still needs a stable failure code. No command or
  // write is dispatched again on this diagnostic path.
  if(m8)try{return nativeError(code,status,kind)}catch{}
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

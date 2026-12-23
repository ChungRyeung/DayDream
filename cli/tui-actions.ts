import { id, looksSecret, type Review, type ReceiptView } from '../shared/contracts.ts'
import type { connect } from './client.ts'
import {
  botEntries,
  candidateKeys,
  candidates,
  selected,
  supports,
  testLine,
  type Choice,
  type Hooks,
  type State,
  type Draft,
  type RunView,
} from './tui-view.ts'
import { readLease, type Editor } from './manual.ts'
export type Client = Awaited<ReturnType<typeof connect>>
export type External = (r: RunView, kind: Editor) => Promise<void>
const json = (value: unknown) => JSON.stringify(value, null, 2)
function check(value: unknown, reason = '현재 상태에서 허용되지 않는 작업입니다.'): asserts value {
  if (!value) throw Error(reason)
}
type Final = Review & {
  root: string
  patch: string
  state: string
  stateVersion: number
  staleReason?: string
}
export async function action(
  s: State,
  key: string,
  client: Client,
  external: External,
): Promise<Choice | Draft | undefined> {
  const api = client.api,
    entry = selected(s)
  if (!entry) return
  const prompt = (
    title: string,
    detail: string,
    confirm: string,
    target: string,
    body: object,
    additional?: string,
  ): Choice => ({
    title,
    detail,
    confirm,
    additional,
    async commit() {
      s.request = undefined
      const result = await client.send<{ state?: string; problem?: string; id?: string; postTest?: string }>(
        target,
        body,
        (k) => (s.request = k),
      )
      s.message = [
        result.state ?? '접수됨',
        result.problem,
        result.postTest && '사후 검사 ' + result.postTest,
        s.request,
      ]
        .filter(Boolean)
        .join(' · ')
      if (result.id && (target.endsWith('/messages') || target.endsWith('/retry'))) s.id = result.id
    },
  })
  const draft = (question: string, submit: Draft['submit']): Draft => ({
    title: '질문에 답하기',
    question,
    text: '',
    submit,
  })
  if (s.bot) {
    if (!supports(s, 'personal_bots')) return
    const b = s.bot,
      active = botEntries(b)[s.column]
    if (!active) return
    if (active.kind === 'rule') {
      const r = active.rule
      if (key !== 't' || !supports(s, 'bot_automations')) return
      check(!b.paused || r.enabled, 'PC에서 봇을 먼저 재개하세요.')
      return prompt(
        '봇 자동화',
        b.name + '\n' + r.name + '\n' + json(r.config),
        r.enabled ? '이 규칙을 끌까요?' : '이후 회차의 모델 전송과 실행을 허용할까요?',
        '/bot-automations/' + r.id + '/toggle',
        { version: r.version, enabled: !r.enabled },
      )
    }
    const i = active.item,
      q = i.question,
      url = '/bots/' + b.id
    if (key === 'g' && i.runId) {
      s.id = i.runId
      s.column = s.scroll = s.panel = 0
      return
    }
    if (!q || b.paused) return
    const target = { itemId: i.id, version: i.version }
    const ref = b.name + ' · ' + i.title + '\n' + q.text
    if (key === 'u' && q.decisionId)
      return prompt('봇 답변 철회', ref + '\n' + i.answer, '답변을 철회할까요?', url + '/retract', {
        ...target,
        decisionId: q.decisionId,
      })
    if (key !== 'e' || q.decisionId) return
    return draft(
      [
        ref,
        ...q.choices.map((x, n) => n + 1 + '. ' + x),
        q.choiceOnly ? '번호를 입력하세요.' : '번호 또는 직접 답변을 입력하세요.',
      ].join('\n'),
      async (text) => {
        const choice = /^\d+$/.test(text) ? q.choices[Number(text) - 1] : undefined
        check(!q.choiceOnly || choice, '선택지 번호를 확인하세요.')
        const answer = choice ?? text
        return prompt('봇 답변', ref + '\n' + answer, '10초 후 후속 동작을 시작할까요?', url + '/reply', {
          ...target,
          answer,
        })
      },
    )
  }
  const r = entry.run
  if (!r) return
  const can = (name: string) => r.allowedActions.includes(name)
  const stateVersion = r.stateVersion,
    base = '/runs/' + id.parse(r.id)
  const about = [r.input.dir, r.input.goal, r.id].join('\n')
  const request = (title: string, confirm: string, name: string, detail = about) =>
    prompt(title, detail, confirm, base + '/' + name, { stateVersion })
  if (key === 'a' || key === 'b') {
    const cs = candidates(r),
      index = candidateKeys(r).indexOf(key),
      c = cs[index]
    check(
      !r.team ? !index : c && c.state === 'passed' && (!r.team.winner || c.id === r.team.winner),
      '검증 통과 후보만 선택할 수 있습니다.',
    )
    s.column = index
    const title = c ? '후보 ' + c.id : '단독 실행'
    if (!can('approve') || (c && c.id !== r.team?.selected)) {
      check(can('prepare'))
      return prompt(
        title + ' · 최종본 준비',
        [about, testLine(c?.check ?? r.check), c?.patch].join('\n'),
        '다시 검사하고 최종본을 준비할까요? 적용은 별도입니다.',
        base + '/prepare',
        { stateVersion, full: true, ...(c ? { candidate: c.id, allGroups: true } : {}) },
      )
    }
    const f = await api<Final>(base + '/final')
    check(
      f.state === 'waiting_approval' &&
        !f.staleReason &&
        f.stateVersion === stateVersion &&
        r.review?.reviewHash === f.reviewHash &&
        r.review.generation === f.generation &&
        Date.parse(f.expiresAt) > Date.now(),
      '최종본이 바뀌었거나 만료됐습니다. 다시 준비하세요.',
    )
    const postTest = r.input.graph?.nodes.find((n) => n.kind === 'Apply')?.config.postTest ?? false
    const detail = [
      f.root,
      title + ' · ' + testLine(f.check),
      f.changed.length + '개 파일 · ' + (postTest ? '사후 검사 켜짐' : '사후 검사 꺼짐'),
      '승인 지문 ' + f.reviewHash,
      '만료 ' + f.expiresAt,
      ...f.existing.map((x) => '기존 실패 · ' + x),
      ...f.changed,
      f.patch,
    ].join('\n')
    return prompt(
      title + ' · 원본 변경',
      detail,
      '검토한 최종본을 원본에 적용할까요?',
      base + '/apply',
      {
        stateVersion,
        generation: f.generation,
        reviewHash: f.reviewHash,
        postTest,
        acceptExisting: f.acceptExisting,
      },
      f.existing.length ? '기존 실패 ' + f.existing.length + '건을 유지한 채 적용할까요?' : undefined,
    )
  }
  if (key === 'x' && can('reject'))
    return prompt('반려', about, '반려할까요? 10초 안에 철회할 수 있습니다.', base + '/reject', {
      stateVersion,
      generation: r.generation ?? 0,
    })
  if (key === 'u' && can('withdraw') && r.rejection)
    return prompt(
      '반려 철회',
      about + '\n기한 ' + r.rejection.deadline,
      '반려를 철회할까요?',
      base + '/withdraw',
      { stateVersion, decisionId: r.rejection.id },
    )
  if (((key === 'z' && can('undo')) || (key === 'r' && can('recover'))) && r.receiptId) {
    const url = '/receipts/' + id.parse(r.receiptId)
    if (key === 'z') {
      const receipt = await api<ReceiptView>(url)
      check(
        receipt.runId === r.id &&
          receipt.id === r.receiptId &&
          ['applied', 'partially_undone'].includes(receipt.state),
      )
      return {
        title: 'Undo · 영수증 선택',
        text: '',
        question: [
          about,
          '영수증 ' + receipt.id,
          '영수증 ID의 마지막 6자리를 입력하세요.',
          ...receipt.groups.flatMap((g) => (g.restored ? [] : g.paths)),
        ].join('\n'),
        async submit(value: string) {
          check(value === receipt.id.slice(-6) || value === receipt.id, '영수증이 일치하지 않습니다.')
          return prompt(
            'Undo · 원본 복원',
            about + '\n' + json(receipt),
            '남은 변경 전체를 백업 시점으로 되돌릴까요?',
            url + '/undo',
            { version: receipt.version },
          )
        },
      }
    }
    const report = await api<{ receipt: ReceiptView; observation: string }>(url + '/inspect')
    check(report.receipt.runId === r.id && report.receipt.id === r.receiptId)
    return prompt(
      '미완료 기록 복구',
      about + '\n' + json(report),
      '확인한 항목을 복구할까요?',
      url + '/recover',
      { version: report.receipt.version, observation: report.observation },
    )
  }
  if (key === 'c' && can('cancel')) return request('실행 취소', '현재 실행을 취소할까요?', 'cancel')
  if (key === 'f' && can('proceed'))
    return request('후보 합류', '남은 후보를 중지하고 검증된 결과로 계속할까요?', 'proceed')
  if (key === 'p' && supports(s, 'sessions') && !r.team) {
    if (r.state === 'paused') return request('재개', '실행을 재개할까요?', 'resume')
    if (r.state === 'running' && !r.paused)
      return request('일시 정지', '현재 동작이 끝나면 정지할까요?', 'pause')
  }
  if (['d', 'n'].includes(key)) {
    const allow = key === 'd'
    if (supports(s, 'hooks') && can('hook_decision') && r.hookRequest) {
      const hooks = await api<Hooks>(base + '/hooks')
      check(hooks.stateVersion === stateVersion && hooks.request?.fingerprint === r.hookRequest.fingerprint)
      return prompt(
        '호스트 훅 확인',
        about + '\n' + json(hooks),
        allow ? '선택된 훅을 이번에만 실행할까요?' : '훅 실행을 거절하고 취소할까요?',
        base + '/hooks',
        { stateVersion, fingerprint: r.hookRequest.fingerprint, decision: allow ? 'allow_once' : 'cancel' },
      )
    }
    if (can('decide') && r.tool) {
      const t = r.tool,
        review = t.stage === 'review'
      const patch =
        t.reviewPatch ?? (allow && t.sensitive ? (await api<{ patch: string }>(base + '/diff')).patch : '')
      const recipients = Object.values(r.team?.roles ?? {})
        .filter((a) =>
          r.input.graph
            ? a.nodeRole === 'review' && /\.(final|finalChecks)$/.test(a.target ?? '')
            : ['review', 'coverage'].includes(a.id),
        )
        .map((a) => [a.id, a.provider, a.model].join(' · '))
      const title = review ? '추가 리뷰 전송' : '검사 실행'
      return prompt(
        title,
        [
          about,
          ...(review
            ? [
                '저장본 변경을 포함한 최종 파일 전체와 검사 결과가 아래 리뷰 담당자에게 전달됩니다.',
                ...recipients,
              ]
            : ['신뢰하는 프로젝트의 코드만 허용하세요.', t.command.join(' ')]),
          t.fingerprint,
          t.expiresAt,
          patch,
        ].join('\n'),
        allow ? title + '을 한 번 허용할까요?' : '이번 요청을 거절할까요?',
        '/tool-requests/' + id.parse(t.id) + '/decision',
        {
          stateVersion,
          fingerprint: t.fingerprint,
          decision: allow ? 'allow_once' : 'deny',
          acceptedChanges: allow && t.sensitive ? t.binding : undefined,
        },
        allow && t.sensitive ? '변경된 검사 또는 설정을 검토하고 신뢰하나요?' : undefined,
      )
    }
  }
  if (supports(s, 'manual_handoff') && key === 'h' && can('takeover'))
    return request('직접 편집 요청', '모델의 현재 응답이 끝나면 PC 전용 편집 사본을 준비할까요?', 'takeover')
  if (supports(s, 'manual_handoff') && can('handoff') && ['enter', 'o', 'h'].includes(key)) {
    const lease = await readLease(api, r)
    const detail = '수동 편집 사본 · 지정된 파일만 편집하세요.\n' + json(lease)
    if (key === 'h') return request('편집 인계', '편집을 끝내고 저장한 사본을 수집할까요?', 'handoff', detail)
    const kind = key === 'enter' ? 'shell' : 'code'
    return {
      title: '직접 편집',
      detail,
      confirm: kind === 'shell' ? '이 폴더에서 셸을 열까요?' : '이 폴더를 VS Code로 열까요?',
      commit: () => external(r, kind),
    }
  }
  if (key === 'e') {
    if (
      supports(s, 'sessions') &&
      r.questionId &&
      r.hostSessionId &&
      r.question &&
      r.route?.provider !== 'openai-api'
    )
      return draft(r.question, async (goal) => {
        const url = '/sessions/' + id.parse(r.hostSessionId)
        const body = { parentId: r.id, stateVersion, goal, allowSend: true, questionId: r.questionId }
        const preview = await api<{ context: { planHash: string } }>(url + '/preview', body)
        return prompt(
          '질문 답변',
          about + '\n' + json(preview),
          '선택한 모델로 답변과 자료를 전송할까요?',
          url + '/messages',
          { ...body, planHash: preview.context.planHash },
        )
      })
    const role = Object.values(r.team?.roles ?? {}).find((x) => x.questionId)
    if (supports(s, 'role_retry') && role && can('retry') && !r.input.graph)
      return draft(role.id + ' · ' + role.question, async (memo) => {
        const body = { stateVersion, role: role.id, answerId: role.questionId, memo }
        const preview = await api<{ planHash: string }>(base + '/retry/preview', body)
        return prompt(
          '역할 질문 답변',
          about + '\n' + json(preview),
          '답변을 전송하고 해당 역할을 재시도할까요?',
          base + '/retry',
          { ...body, planHash: preview.planHash },
        )
      })
    if (role && r.input.graph) throw Error('캔버스에서 질문을 검토하고 부분 재실행하세요.')
  }
}
export function answerText(s: string) {
  const value = s.trim()
  check(value && value.length <= 2048 && !looksSecret(value), '1~2048자, 비밀값이 없는 입력만 허용합니다.')
  return value
}

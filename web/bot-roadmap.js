import { e, clock, opt } from './ui.js'
import { act, heading, note, field, area, actions, form } from './bot-views.js'

const status = {
  waiting: '보류',
  needs_response: '내 응답 필요',
  running: '진행 중',
  done: '완료',
  unknown: '확인 필요',
  queued: '대기열',
  pending: '처리 중',
  skipped: '건너뜀',
  success: '성공',
  failed: '실패',
  launched: '실행 중',
}
export function goalState(goal, items) {
  const byId = new Map(items.map((i) => [i.id, i]))
  const steps = goal.steps.map((step) => ({ ...step, item: byId.get(step.sent) }))
  const complete = steps.filter((x) => x.item?.status === 'done').length
  return {
    steps,
    complete,
    next: steps.find((x) => !x.sent),
    pending: steps.filter((x) => x.sent && !x.item).length,
  }
}
export function ruleHistory(rules, filter) {
  return rules
    .flatMap((r) => r.logs.map((l) => ({ ...l, ruleName: r.name })))
    .filter((l) =>
      filter === 'attention'
        ? ['failed', 'unknown', 'needs_response'].includes(l.status)
        : filter === 'queue'
          ? ['queued', 'pending', 'launched'].includes(l.status)
          : true,
    )
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
}
export function roadmap(b, filter = '') {
  const goals = b.roadmap?.goals ?? []
  const button = (key, label, id, step = '', icon = '') =>
    act('goal-' + key, label, icon, 'tiny', id, 'data-step="' + e(step) + '"')
  function card(g) {
    const { steps, complete, next, pending } = goalState(g, b.items)
    const changed = g.generation !== b.generation
    return `<article class="card bt-stack">
      ${heading(e(g.title), actions(button(g.archived ? 'restore' : 'archive', g.archived ? '다시 열기' : '보관', g.id)))}
      <p>${e(g.criteria)}</p><div class="bt-row"><progress value="${complete}" max="${steps.length || 1}"></progress>
      <span>${complete} / ${steps.length} 완료 ${g.due ? ' · ' + e(g.due) : ''}</span></div>
      ${pending ? note('연결된 업무 중 공개할 수 없는 결과가 있습니다. 자동화 이력을 확인하세요.') : ''}
      ${
        changed
          ? note('봇 설정이 바뀌었습니다. 현재 작업 폴더와 모델을 다시 검토하세요.', 'ask') +
            (b.paused || g.archived ? '' : button('reconfirm', '현재 설정 검토', g.id))
          : ''
      }
      ${steps
        .map((v, i) => {
          const r = b.rules.find((r) => r.id === v.ruleId)
          const valid = !v.ruleId || (r?.enabled && r.version === v.ruleVersion)
          const controls = g.archived
            ? ''
            : v.sent
              ? (v.item?.runId ? act('open-run', '연결된 실행', 'flow', 'tiny', v.item.runId) : '') +
                (v.item?.status === 'waiting' ? button('retry', '다시 준비', g.id, v.id) : '')
              : (!i || steps[i - 1].sent ? '' : button('up', '↑', g.id, v.id)) +
                (i === steps.length - 1 || steps[i + 1].sent ? '' : button('down', '↓', g.id, v.id)) +
                (changed ? '' : button('assign', '담당 변경', g.id, v.id)) +
                button('remove', '삭제', g.id, v.id) +
                (next === v && valid && !changed && !b.paused
                  ? button('dispatch', '배정 검토', g.id, v.id, 'play')
                  : '')
          return `<section class="bt-goal-step"><div><strong>${i + 1}. ${e(v.title)}</strong>
          <small>${e(v.ruleId ? r?.name || '규칙 없음' : '봇 대화')} · ${v.sent ? status[v.item?.status] || '이력 확인' : valid ? '배정 대기' : '규칙 재지정 필요'}</small>
          ${v.item?.response ? `<details><summary>답변 보기</summary><p>${e(v.item.response)}</p></details>` : ''}
          ${v.item?.reason ? note(v.item.reason, 'ask') : ''}</div>${actions(controls)}</section>`
        })
        .join('')}
      ${g.archived || changed ? '' : actions(button('add', '단계 추가', g.id, '', 'plus'))}
    </article>`
  }
  const logs = ruleHistory(b.rules, filter)
  return (
    heading('장기 목표와 작업 큐', act('goal-new', '새 목표', 'plus', 'primary tiny')) +
    note('앞에서부터 직접 배정합니다. 순서를 바꿔도 이미 보낸 요청과 예약 일정은 그대로입니다.') +
    (goals.some((g) => !g.archived)
      ? goals
          .filter((g) => !g.archived)
          .map(card)
          .join('')
      : note('예시 · 매주 결제 회귀 검사 → 묶음 주문 확인 → 무료 배송 정책 리뷰')) +
    (goals.some((g) => g.archived)
      ? '<details><summary>보관한 목표</summary>' +
        goals
          .filter((g) => g.archived)
          .map(card)
          .join('') +
        '</details>'
      : '') +
    heading('반복 작업과 실행 이력', act('rules', '자동화 관리', 'timer', 'tiny')) +
    b.rules
      .map(
        (r) =>
          `<div class="bt-row"><b>${e(r.name)}</b><small>${r.today} / ${r.config.dailyLimit} · ${r.nextAt ? clock(r.nextAt) : r.enabled ? '이벤트 대기' : '꺼짐'}</small></div>`,
      )
      .join('') +
    actions(
      [
        ['', '전체'],
        ['queue', '대기·실행'],
        ['attention', '실패·응답 필요'],
      ]
        .map(([id, n]) => act('goal-filter', n, '', filter === id ? 'tiny primary' : 'tiny', id))
        .join(''),
    ) +
    note('최근 ' + Math.min(logs.length, 100) + '개 표시 · 일일 한도와 승인 조건은 규칙별로 적용됩니다.') +
    logs
      .slice(0, 100)
      .map(
        (l) =>
          `<div class="bt-goal-step"><div><b>${e(l.ruleName)}</b><small>${clock(l.at)} · ${e(status[l.status] || l.status)} · ${e(l.source)}${l.calls != null ? ' · ' + l.calls + '회' : ''}</small>${l.reason ? note(l.reason) : ''}</div>${l.runId ? act('open-run', '실행 보기', 'flow', 'tiny', l.runId) : ''}</div>`,
      )
      .join('')
  )
}
export function goalForm(bot, goal, step) {
  const rules = bot.rules.filter((r) => r.enabled && !['memory', 'event'].includes(r.config.kind))
  return form(
    heading(step ? '담당 변경' : goal ? '작업 추가' : '장기 목표 만들기') +
      (step
        ? note(step.title) + `<input type="hidden" name="step" value="${e(step.id)}">`
        : field('title', goal ? '할 일' : '목표', '', 'required maxlength="128"')) +
      (goal
        ? `<label>담당<select name="ruleId">${step ? '<option value="choose" selected disabled>담당 선택</option>' : ''}${opt('', '로컬 봇에게 질문', null)}${rules.map((r) => opt(r.id, r.name + ' · v' + r.version, null)).join('')}</select></label>` +
          note('워크플로우는 승인된 버전과 입력 범위로 실행합니다. 단계 추가만으로 호출되지 않습니다.')
        : area('criteria', '완료 조건', '', 3, 'required maxlength="400"') +
          field('due', '목표일 · 선택', '', 'type="date"')) +
      `<input type="hidden" name="goal" value="${e(goal?.id || '')}">`,
    'goal-save',
    '저장',
    'goals',
  )
}

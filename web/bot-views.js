import {
  e,
  button,
  icon,
  badge,
  clock,
  chip,
  fold,
  opt,
  checked,
  providerName,
  providers,
  names,
  pathInfo,
  errorText,
} from './ui.js'
import { defaultOllamaModel } from './graph.js'

export const act = (key, title, glyph = '', css = '', value = '', extra = '') =>
  button('bots', title, glyph, css, `data-bot="${key}" data-key="${e(value)}" ${extra}`)
export const check = (name, label, on = false, attrs = '') =>
  `<label class="bt-check"><input name="${name}" type="checkbox"${checked(on)} ${attrs}><span>${e(label)}</span></label>`
export const field = (name, label, value = '', attrs = '') =>
  `<label>${e(label)}<input name="${name}" value="${e(value)}" ${attrs}></label>`
export const area = (name, label, value = '', rows = 3, attrs = '') =>
  `<label>${e(label)}<textarea name="${name}" rows="${rows}" ${attrs}>${e(value)}</textarea></label>`
export const heading = (title, actions = '') => `<div class="bt-row"><h3>${e(title)}</h3>${actions}</div>`
export const note = (text, style = '') => `<p class="bt-note ${style}">${e(text)}</p>`
export const actions = (content) => `<div class="bt-actions">${content}</div>`
export const form = (content, save, text, back = 'home', glyph = 'save') =>
  `<form class="bt-stack" autocomplete="off">${content}<div class="bt-footer">
  ${act(back, '취소', '', 'plain')}${act(save, text, glyph, 'primary')}</div></form>`
const tabs = [
  ['home', '대화와 업무', 'inbox'],
  ['goals','목표·큐','list'],
  ['rules', '자동화', 'timer'],
  ['files', '기억과 파일', 'file'],
  ['settings', '봇 설정', 'settings'],
]
const avatar = (size) => `<span class="bt-avatar">${icon('bot', size)}</span>`
export function sidebar(bots, id, page) {
  const sum = bots.reduce((count, b) => count + b.pending, 0)
  return `<aside class="bt-side" aria-label="봇 목록">
 <div class="bt-side-actions">
 ${act('new', '새 봇', 'plus', page === 'new' ? 'primary' : '')}
 ${act('import', '가져오기', 'folder', page === 'import' ? 'primary' : '')}
 </div>
 <div class="bt-side-summary"><b>내 봇 · ${bots.length}</b>${sum ? `<span class="ask">응답 ${sum}</span>` : ''}</div>
 <div class="bt-list">${
   bots
     .map(
       (
         b,
       ) => `<button type="button" data-act="bots" data-bot="pick" data-key="${e(b.id)}" aria-current="${b.id === id}">
   ${avatar(17)}
   <span><b>${e(b.name)}</b><small>${b.paused ? '일시정지' : b.active ? e(b.active) + '건 진행 중' : '@' + e(b.slug)}</small></span>
   ${b.pending ? `<span class="bt-count" aria-label="응답 필요">${e(b.pending)}</span>` : ''}
 </button>`,
     )
     .join('') || note('반복할 업무와 작업 폴더를 봇마다 설정할 수 있습니다.')
 }</div>
 ${bots.length ? `<select aria-label="봇 선택" name="switchBot">${!id ? opt('', '봇 선택', '') : ''}${bots.map((b) => opt(b.id, b.name + (b.pending ? ' · 응답 ' + b.pending : ''), id)).join('')}</select>` : ''}
 </aside>`
}
export function header(b, page) {
  if (!b) return ''
  return `<header class="bt-head">
 <div class="bt-row"><div class="bt-title">${avatar(22)}
 <div><h2>${e(b.name)}</h2><small>소유자 나만 · 변경 불가 · ${e('@' + b.slug)} · ${e(providerName(b))} · ${b.inferenceBlocked ? '모델 변경 필요' : b.shared && !b.localOnly ? '휴대폰 공유' : b.localOnly ? '로컬 전용' : 'PC 전용'}</small></div></div>
 ${actions((b.paused ? act('resume', '봇 재개', 'play', 'tiny') : act('pause', '봇 중지', 'pause', 'tiny')) + act('refresh', '', 'refresh', 'icon tiny', '', 'aria-label="새로고침" title="새로고침"'))}</div>
 <nav>${tabs.map(([key, title, glyph]) => act(key, title, glyph, 'plain tiny', '', `aria-current="${page === key || (key === 'rules' && page === 'rule') || (key === 'home' && ['task', 'chat'].includes(page))}"`)).join('')}</nav>
 </header>`
}
const statuses = { needs_response: '내 응답 필요', running: '진행 중', waiting: '기다리는 중', done: '끝남' }
function conversationSources(b, ids) {
  if (!ids?.length) return ''
  const linked = ids.map((id) => b.items?.find((i) => i.id === id)).filter(Boolean)
  return fold(
    '근거 대화 · ' + linked.length + '건',
    linked
      .map(
        (i) =>
          note(clock(i.createdAt) + ' · ' + i.title) +
          '<pre>' +
          e(
            [i.text, ...(i.turns ?? []).flatMap((t) => [t.question, t.answer]), i.response]
              .filter(Boolean)
              .join('\n'),
          ) +
          '</pre>',
      )
      .join(''),
  )
}
function itemView(item, b) {
  const q = item.question
  const done = item.status === 'done'
  const reply = !b.inferenceBlocked && !b.paused && !done && item.status === 'needs_response' && q
  const key = item.id
  const related = item.ruleId && b.rules.find((r) => r.id === item.ruleId)
  const retract = q?.deadline && q.decisionId
  return `<article class="bt-card bt-item" data-status="${e(item.status)}" data-inbox-item="${e(item.id)}" tabindex="-1">
 <div class="bt-row"><span class="bt-status">${e(statuses[item.status])}</span><small>${clock(item.createdAt)}</small></div>
 <h3>${e(item.title)}</h3>
 ${item.text ? `<p>${e(item.text)}</p>` : ''}
 ${item.criteria ? note('완료 조건 · ' + item.criteria) : ''}
 ${item.files?.length ? fold('관련 파일 · ' + item.files.length, `<pre>${e(item.files.join('\n'))}</pre>`) : ''}
 ${related ? chip('timer', related.name) : ''}
 ${item.reason ? note(errorText(item.reason), 'ask') : ''}
 ${item.answer ? `<p>내 답변 · ${e(item.answer)}</p>` : ''}
 ${item.response ? `<div class="bt-response"><b>${icon('bot')} ${e(b.name)}</b><p>${e(item.response)}</p></div>` : ''}
 ${
   q
     ? `<div class="bt-question"><b>${icon('help')} ${e(q.text)}</b>
 ${q.guidance ? note('확인이 필요한 이유 · '+q.guidance.blocked,'ask') : ''}
 ${q.guidance && q.choices.length ? q.choices.map((answer,i)=>`<div class="bt-response">
   ${reply && !retract ? act('choice',(i===0?'추천 · ':'')+answer,'',i===0?'tiny primary':'tiny',key,`data-index="${i}"`) : '<b>'+e((i===0?'추천 · ':'')+answer)+'</b>'}
   <p>${e(q.guidance.impacts[i])}</p></div>`).join('') : ''}
 ${
   retract
     ? actions(
         `<strong data-deadline="${e(q.deadline)}">10초 보류</strong>` +
           act('retract', '답변 철회', 'undo', 'tiny', key),
       )
     : reply
       ? `${
           q.choiceOnly
             ? `<label>내 답변<select name="answer" required>${opt('', '답변을 선택하세요', '')}${q.choices.map((x) => opt(x, x)).join('')}</select></label>`
              : `<div class="bt-actions">${q.guidance ? '선택한 내용을 고치거나 직접 입력하세요.' : (q.choices ?? []).map((x, i) => act('choice', x, '', 'tiny', key, `data-index="${i}"`)).join('')}</div>
   <label><span class="sr">내 답변</span><textarea name="answer" rows="2" maxlength="2048" placeholder="선택하거나 직접 답변을 쓰세요"></textarea></label>`
         }
   <div class="bt-row">${note('10초 뒤 답변을 전달합니다. 연결된 작업이 시작될 수 있습니다.')}${act('reply', '답변 전송', 'send', 'primary', key)}</div>`
       : ''
 }
 </div>`
     : ''
 }
 ${item.proposal ? fold('장기 기억 수정 제안', `<pre>${e(item.proposal)}</pre>` + conversationSources(b, item.conversationIds) + (!done && !b.paused ? act('accept', '제안 검토', 'file', 'tiny', key) : ''), !done) : ''}
 ${actions(
   (item.runId
     ? (item.state ? badge(item.state) : '') + act('open-run', '연결된 실행', 'next', 'tiny', item.runId)
     : '') +
     (!done && !item.runId && item.status !== 'running' && !retract
       ? act('complete', '완료 처리', 'tick', 'tiny plain', key)
       : ''),
 )}
 </article>`
}
function activity(items) {
  if (!items.length) return ''
  const now = Date.now()
  const report = (days) => {
    const recent = items.filter((i) => Date.parse(i.createdAt) >= now - days * 86400000)
    const runs = new Map(recent.filter((i) => i.runId).map((i) => [i.runId, i]))
    const count = (test) => recent.filter(test).length
    const totals = { calls: 0, input: 0, output: 0, unknown: 0 }
    for (const { activity } of runs.values()) {
      if (!activity) continue
      totals.calls += activity.calls
      for (const k of ['input', 'output', 'unknown']) totals[k] += activity.usage?.[k] ?? 0
    }
    const number = (value) => value.toLocaleString('ko-KR')
    return heading('최근 ' + days + '일') + actions(
      chip('list', '생성 ' + recent.length) + chip('timer', '자동화 연결 ' + count((i) => i.ruleId)) +
      chip('tick', '현재 완료 ' + count((i) => i.status === 'done')) +
      chip('flow', '실행 ' + runs.size)
    ) + (totals.calls ? note('팀 호출 ' + number(totals.calls) + '회 · 보고된 토큰 입력 ' + number(totals.input) +
      ' / 출력 ' + number(totals.output) + (totals.unknown ? ' · 집계 불가 ' + number(totals.unknown) + '회' : '')) : '')
  }
  return fold('업무 통계 · 최근 7일과 30일', report(7) + report(30) +
    note('업무 생성일 기준입니다. 연결된 실행은 한 번씩 세고 팀이 보고한 사용량만 합산합니다.'))
}
export function home(b, filter) {
  const entries = b.items
    .filter((i) => !filter || i.status === filter)
    .sort((a, b) => Number(!!b.question?.decisionId) - Number(!!a.question?.decisionId))
  return `${heading(b.paused ? '봇이 일시정지되었습니다' : '업무 현황', b.paused || b.inferenceBlocked ? '' : actions(act('task', '업무 추가', 'plus') + act('chat', '대화 시작', 'chat', 'primary')))}
 ${b.inferenceBlocked ? note('기존 모델로는 봇을 실행하거나 휴대폰에 공유할 수 없습니다. 봇 설정에서 로컬 모델을 선택하고 자동화를 다시 검토하세요.', 'ask') : ''}
 ${b.paused ? note('새 배정과 후속 동작이 중지되었습니다. 개별 자동화는 계속 끌 수 있습니다.', 'ask') : ''}
 <div class="bt-stats">${Object.entries(statuses)
   .map(([id, label]) => {
     const n = b.items.filter((i) => i.status === id).length
     return `<button type="button" data-act="bots" data-bot="filter" data-key="${id}" aria-pressed="${filter === id}"><span>${label}</span><strong class="${id === 'needs_response' && n ? 'ask' : ''}">${n}</strong></button>`
   })
   .join('')}</div>
 ${activity(b.items)}
 ${b.files.conflicts?.length ? actions(note('봇 폴더에 외부 변경이 있습니다.', 'ask') + act('files', '파일 비교', 'file', 'tiny')) : ''}
 ${
   !b.items.length
     ? `<div class="bt-empty">${icon('chat', 28)}<h3>첫 업무를 맡겨 보세요</h3>
 ${note('대화로 의견을 묻거나 업무에 질문과 완료 조건을 남겨 보세요.\n캔버스에 저장한 흐름은 자동화에서 연결할 수 있습니다.')}
 ${act('rules', '자동화 열기', 'timer')}</div>`
     : heading(
         filter ? statuses[filter] : '최근 항목',
         filter ? act('filter', '모두 보기', 'list', 'tiny plain') : '',
       ) + (entries.map((item) => itemView(item, b)).join('') || note('해당하는 항목이 없습니다.'))
 }
 ${pathInfo('작업 폴더', b.dir)}`
}
export function task(b, chat) {
  const rules = b.rules.filter((r) => r.enabled && !['memory', 'event'].includes(r.config.kind))
  return form(
    heading(chat ? '새 대화' : '업무 추가') +
      `${field('title', '제목', '', 'maxlength="160" required')}
 ${area('text', chat ? '메시지' : '할 일', '', 4, 'maxlength="4096" required')}
 ${area('criteria', '완료 조건 (선택)', '', 2, 'maxlength="1024"')}
 ${
   chat
     ? note('봇의 역할, 장기 기억, 활성 스킬과 입력한 내용을 ' + providerName(b) + '에 전달합니다.')
     : `${field('question', '작업 전 확인할 질문 (선택)', '', 'maxlength="1024"')}
 ${area('choices', '추천 답변 (한 줄에 하나씩 최대 8개)', '', 2, 'placeholder="예정대로 진행&#10;문서부터 검토"')}
 ${area('blocked','질문으로 작업이 멈춘 이유 · 선택','',2,'maxlength="512"')}
 ${area('impacts','추천 답변별 예상 영향 · 답변과 같은 순서로 한 줄씩','',3,'placeholder="기존 일정 유지&#10;검토가 끝날 때까지 시작 보류"')}
 <label>연결할 자동화<select name="ruleId">${opt('', '연결 안 함', '')}${rules.map((r) => opt(r.id, r.name)).join('')}</select></label>
 ${note('연결한 자동화는 필요한 답변이 확정되면 실행됩니다. 먼저 자동화 탭에서 규칙을 승인하세요.')}`
 }`,
    chat ? 'ask' : 'add-item',
    chat ? '보내기' : '업무 등록',
    'home',
    chat ? 'send' : 'plus',
  )
}

const supported = ['ollama', 'lmstudio']
export const local = (provider) => ['ollama', 'lmstudio'].includes(provider)
export function skillEditor(skill = {}) {
  return `<div class="bt-card bt-skill">
 <div class="bt-row">${field('skillName', '스킬 이름', skill.name, 'required maxlength="64"')}
 ${check('enabled', '활성화', skill.enabled)}
 ${act('remove-skill', '삭제', 'trash', 'plain tiny')}</div>
 ${area('skillText', '스킬 지침', skill.text, 3, 'required maxlength="4096"')}
 ${skill.source ? `${note('출처 · ' + skill.source)}<input type="hidden" name="source" value="${e(skill.source)}">` : ''}
 </div>`
}
export function skillShelf(skills) {
  return skills.length
    ? fold(
        '가져올 수 있는 스킬 · ' + skills.length,
        skills
          .map(
            (
              s,
              i,
            ) => `<div class="bt-card">${heading(s.name, act('copy-skill', '봇으로 복사', 'copy', 'tiny', i))}
 ${note(s.source)}${fold('지침 펼치기', `<pre>${e(s.text)}</pre>`)}</div>`,
          )
          .join(''),
        true,
      )
    : note('복사 가능한 스킬을 찾지 못했습니다. 지침을 직접 추가할 수도 있습니다.')
}
export function profile(b, dirs, importing = false) {
  const provider = b ? (local(b.provider) ? b.provider : '') : 'ollama'
  const model = b ? (provider ? b.model : '') : defaultOllamaModel
  const title = importing ? '외부 봇 가져오기' : b ? '역할과 작업 환경' : '새 개인 봇'
  const id = `<div class="bt-grid">
 <small>소유자 나만 · 변경 불가</small>
 ${field('name', '표시 이름', b?.name, 'required maxlength="64" placeholder="예 · 테스트 도우미"')}
 ${field('slug', '고유 별칭', b?.slug, 'required pattern="[a-z0-9][a-z0-9\\-]{0,47}" maxlength="48" placeholder="test-helper" title="영문 소문자나 숫자로 시작하고 하이픈 사용 가능"')}
 </div>
 ${field('dir', '작업 폴더', b?.dir || dirs[0], 'required maxlength="2048" list="bt-folders" placeholder="PC의 절대 경로" spellcheck="false"')}
 <datalist id="bt-folders">${[...new Set(dirs)].map((d) => opt(d, d)).join('')}</datalist>
 <div class="bt-grid">
 <label>대화와 기억 정리 모델<select name="provider" required>${provider ? '' : opt('', '로컬 서버 선택', '', true)}${supported.map((key) => opt(key, providers[key], provider)).join('')}</select></label>
 ${field('model', '모델 ID', model, 'list="bt-models" placeholder="로컬 모델 ID 필수" spellcheck="false" required')}
 </div>
 <datalist id="bt-models"></datalist>
 ${b?.inferenceBlocked ? note('저장된 모델은 사용이 제한됩니다. 다른 로컬 모델을 지정한 뒤 저장하세요.', 'ask') : ''}
 <div class="bt-row">${note('봇 대화·기억 정리·자동화는 외부 모델 연결이 차단된 로컬 서버만 사용합니다. 개인 구독 CLI는 호출하지 않습니다.')}${act('probe', '폴더와 모델 확인', 'link', 'tiny')}</div>
 <div id="bt-probe"></div>`
  if (importing)
    return form(
      heading(title) +
        note('OpenClaw, Hermes 또는 내보내기 폴더를 읽기 전용으로 검사합니다. 원본은 그대로 유지됩니다.') +
        `${field('from', '가져올 폴더', '', 'required maxlength="2048" placeholder="내보낸 폴더의 절대 경로"')}${actions(act('inspect-import', '가져올 항목 검토', 'search'))}
 <div id="bt-import" class="bt-stack"></div>${heading('새 봇 설정')}${id}
 ${note('새 ID로 저장합니다. 외부 연결과 휴대폰 공유는 해제되고 스킬과 자동화 초안은 검토할 때까지 꺼집니다.')}`,
      'save-import',
      '선택한 항목 가져오기',
      'home',
      'folder',
    )
  return form(
    heading(title) +
      (b
        ? note(
            '작업 폴더, 모델, 역할, 스킬이나 권한을 바꾸면 자동화가 꺼집니다. 각 규칙을 다시 검토하고 승인하세요.',
            'ask',
          )
        : '') +
      `${id}
 ${area('role', '역할과 지침 · SOUL.md', b?.role, 4, 'required maxlength="4096" placeholder="예 · 실패한 테스트를 분석하고 예상 원인과 재현 방법을 알려 주세요."')}
 ${area('memory', '장기 기억 · MEMORY.md', b?.memory, 3, 'maxlength="8192" placeholder="다음 대화에도 유지할 규칙과 선호 사항"')}
 <label>기억 편집 권한<select name="mode">
 ${opt('ask', '편집 전 확인', b?.mode)}${opt('allow_bot_edit', '이 봇의 장기 기억만 자동 편집', b?.mode)}
 </select></label>
 <div class="bt-card">
 ${check('localOnly', '로컬 전용 흐름만 사용하고 휴대폰·GitHub 연결 금지', b?.localOnly, b?.localOnly ? 'disabled' : '')}
 ${note('이 설정은 저장 후 해제할 수 없습니다. 선택하지 않아도 모델 호출은 이 PC에서만 실행됩니다.')}
 ${check('shared', '페어링한 휴대폰에 공유', b?.shared, b?.localOnly ? 'disabled' : '')}
 ${note('공유 시 대화와 질문을 확인하고 답변과 기존 규칙 켜기·끄기가 가능합니다. 연결된 실행의 상세 정보와 진행 상황은 휴대폰 연결에서 실행별로 따로 공유하세요.')}
 </div>
 ${heading('전용 스킬', actions(act('installed', '설치된 스킬', 'search', 'tiny') + act('add-skill', '직접 추가', 'plus', 'tiny')))}
 ${note('지침만 복사합니다. 검토 후 활성화한 스킬은 대화와 승인된 흐름에 전달됩니다. 최대 12개까지 저장할 수 있습니다.')}
 <div id="bt-installed"></div><div id="bt-skills" class="bt-stack">${(b?.skills ?? []).map(skillEditor).join('')}</div>
 ${note('봇이 프로젝트를 바꾸려면 연결된 실행에서 코드를 검토하고 별도로 승인해야 합니다.')}`,
    'save',
    b ? '설정 저장' : '봇 만들기',
  )
}
export function importView(p) {
  const kinds = { role: '역할', memory: '기억', skill: '스킬', automation: '자동화 초안' }
  return (
    heading('가져올 항목 · ' + p.items.length) +
    (p.items
      .map(
        (i) => `<article class="bt-card">
 ${check('selected', kinds[i.kind] + ' · ' + i.name, false, `value="${e(i.id)}"`)}
 ${note([i.source, i.duplicate ? '이름 중복' : '', i.removed ? '민감한 줄 ' + i.removed + '개 제거' : ''].filter(Boolean).join(' · '), i.duplicate ? 'ask' : '')}
 ${fold('내용 검토', `<pre>${e(i.text)}</pre>`)}
 </article>`,
      )
      .join('') || note('지원하는 파일을 찾지 못했습니다.')) +
    (p.excluded.length
      ? fold(
          '제외된 파일 · ' + p.excluded.length,
          p.excluded.map((i) => note(i.source + ' · ' + i.reason)).join(''),
        )
      : '')
  )
}
const showFiles = (f) =>
  fold('SOUL.md', `<pre>${e(f.role)}</pre>`) +
  fold(
    'skills/ · ' + f.skills.length,
    f.skills
      .map(
        (s) =>
          `<h3>${e(s.name)} · ${s.enabled ? '활성' : '검토 대기'}</h3>${s.source ? note(s.source) : ''}<pre>${e(s.text)}</pre>`,
      )
      .join('') || note('저장한 스킬이 없습니다.'),
  )
export function files(b) {
  const f = b.files
  const oldest = f.history.at(-1)?.version
  return `${heading('개인 저장소 · v' + f.version, act('settings', '역할·기억 편집', 'settings', 'tiny'))}
 ${pathInfo('봇 폴더', f.folder)}${showFiles(f)}
 ${
   f.conflicts.length
     ? `<div class="bt-card">
 ${heading('파일 변경 확인')}
 ${note(f.conflicts.join('\n'), 'ask')}
 ${
   f.external
     ? `${note('외부에서 수정한 아래 내용을 현재 저장본과 비교하세요. 변경된 스킬은 검토 대기로 돌아갑니다.')}
 ${showFiles(f.external)}<pre>${e(f.external.memory)}</pre>${act('adopt', '외부 변경 검토', 'file', 'tiny')}`
     : note('파일을 확인하고 안전한 형식으로 복원한 뒤 새로고침하세요.')
 }</div>`
     : ''
 }
 ${heading('장기 기억 · MEMORY.md')}
 ${
   f.memory
     ? `<div class="bt-stack"><textarea class="mono" aria-label="저장된 기억" name="selection" readonly rows="6">${e(f.memory)}</textarea>
 ${b.localOnly ? note('로컬 전용 봇의 기억은 프로젝트에 공유할 수 없습니다.') : note('프로젝트 기억으로 옮길 부분을 위에서 드래그해 선택하세요. 최대 2,048자를 복사합니다.') + actions(act('project', '선택한 기억 복사', 'copy'))}</div>`
     : note('저장된 기억이 없습니다.')
 }
 ${heading('버전과 변경 내역')}
 ${
   oldest > 1
     ? actions(
         field(
           'archivedVersion',
           '이전 기억 버전',
           f.archivedVersion?.version ?? oldest - 1,
           `type="number" min="1" max="${oldest - 1}" required`,
         ) + act('read-version', '기억 불러오기', 'file', 'tiny'),
       )
     : ''
 }
 ${
   (f.archivedVersion ? [f.archivedVersion, ...f.history] : f.history)
     .map((h) =>
       fold(
         'v' + h.version + ' · ' + clock(h.at) + ' · ' + h.reason,
         note(h.source) +
           conversationSources(b, h.conversationIds) +
           `<pre>${e(h.diff || '기억 변경 없음')}</pre>` +
           fold('이 버전의 기억', `<pre>${e(h.memory)}</pre>`) +
           (f.memory !== h.memory ? act('undo', '이 기억으로 복원', 'undo', 'tiny', h.version) : ''),
         h === f.archivedVersion,
       ),
     )
     .join('') || note('버전 내역이 없습니다.')
 }
 ${heading('날짜별 기록')}
 ${
   f.earlierDates?.length
     ? actions(
         `<label>이전 기록<select name="archivedDay">${f.earlierDates.map((day) => opt(day, day, f.archivedDay?.date)).join('')}</select></label>` +
           act('read-day', '기록 불러오기', 'file', 'tiny'),
       )
     : ''
 }
 ${
   (f.archivedDay ? [f.archivedDay, ...f.logs] : f.logs)
     .map((l) =>
       fold(
         l.date + ' · v' + (l.version ?? 1),
         `<pre>${e(l.text)}</pre>` +
           (l.version > 1
             ? actions(
                 field(
                   'logVersion',
                   '비교할 버전',
                   l.version - 1,
                   `type="number" min="1" max="${l.version - 1}" required`,
                 ) + act('undo-log', '이전 기록 검토', 'undo', 'tiny', l.date),
               )
             : ''),
         l === f.archivedDay,
       ),
     )
     .join('') || note('기록된 대화가 없습니다.')
 }`
}
export function project(b, text) {
  return form(
    heading('프로젝트 기억으로 복사') +
      `${pathInfo('대상 작업 폴더', b.dir)}<pre>${e(text)}</pre>
 ${heading('공유할 역할')}
 ${actions(['plan', 'code', 'test', 'review'].map((id) => check('roles', names[id], false, `value="${id}"`)).join(''))}
 ${field('days', '보관 기간 (일)', 30, 'type="number" min="1" max="365" required')}
 ${note('선택한 내용만 복사합니다. 프로젝트의 해당 역할을 맡은 다른 모델에도 전달될 수 있습니다.')}`,
    'copy-project',
    '복사 확인',
    'files',
    'copy',
  )
}

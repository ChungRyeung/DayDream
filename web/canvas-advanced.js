import { conditionResult } from './graph.js'
import { roleAttempts } from './attempts.js'
import { impact, replayOrigin, rerunInspector } from './rerun-impact.js'
import { e, checked, opt, kv, button, fold, json, sharedReplay } from './ui.js'
import { find, ofKind, title, rolesKO, nodeId, joinsKO, repairKO, opKO } from './canvas-model.js'

import { mayRerun } from './canvas-reply.js'
export { mayRerun, mayAnswer, replyBody } from './canvas-reply.js'

const cb = (action, text, id = '', glyph = '', style = 'tiny') =>
  button('cv', text, glyph, style, `data-cv="${e(action)}" data-id="${e(id)}"`)
const aName = (g, id) => title(find(g, id)) + ' · ' + id
const list = (g, ids) => (ids?.length ? ids.map((id) => aName(g, id)).join(', ') : '없음')
const checkbox = (key, id, label, on = false) =>
  `<label class="inline"><input type="checkbox" name="${e(key)}" value="${e(id)}"${checked(on)}>${e(label)}</label>`
const values = (box, name) => [...box.querySelectorAll('[name="' + name + '"]:checked')].map((el) => el.value)
const actions = ['Check', 'Condition', 'Retry', 'Human']

const intentName=mode=>mode==='replace'?'기존 실행 대체':'독립 비교 실행'
export function rerunPanel(graph, parentId, from, inspector='', choose=false, mode) {
  return `<p>선택한 노드와 그 결과를 쓰는 후속 작업을 다시 계산합니다. 모델이나 지시를 수정한 뒤 실행 검토에서 재사용 범위를 확인하세요.</p>
   ${kv('기준 실행', parentId, true)}
   ${choose?`<fieldset><legend>기존 검토 처리</legend>
     <label><input type="radio" name="cv-retry-intent" value="replace"${checked(mode==='replace')}> 기존 실행 대체 · 새 실행을 시작할 때 기존 승인과 준비 요청을 닫습니다.</label>
     <label><input type="radio" name="cv-retry-intent" value="compare"${checked(mode==='compare')}> 독립 비교 실행 · 기존 검토를 그대로 둡니다.</label>
     <p class="note">초안을 편집하는 동안에는 기존 검토가 유지됩니다. 다른 화면에서 먼저 처리하면 다시 선택해야 합니다.</p></fieldset>`:''}
   <div class="cv-checklist">${graph.nodes.map((n) => checkbox('again', n.id, aName(graph, n.id), from.includes(n.id))).join('')}</div>
   ${inspector}
   <p class="note">새 실행을 만듭니다. 이전 실행의 승인, 적용, 검사 권한은 가져오지 않습니다.</p>`
}
export function rerunBanner(s) {
  if (!s.rerun || s.run) return ''
  const base=s.rerunOrigin?.id===s.rerun.parentId?s.rerunOrigin:null
  const expected=impact(s.graph,base,s.rerun.from)
  return `<div class="cv-inset cv-replay"><span>${intentName(s.rerun.intent)} · ${e(s.rerun.from.map((id) => title(find(s.graph, id))).join(', '))} · 영향 예상 ${expected.size}개</span>
    ${cb('rerun', '대상 변경 · 영향 비교') + cb('full-run', '전체 실행으로 전환', '', '', 'plain tiny')}</div>`
}
export function rerunSelection(s, app, start, chosen) {
  const parentId = s.run?.id || s.rerun?.parentId
  if (!parentId || (s.run && !mayRerun(s.run))) throw Error('실행이 끝난 뒤 다시 시도하세요.')
  const from = chosen ? [chosen] : (s.rerun?.from ?? (s.selected ? [s.selected] : []))
  const initial=s.graph
  const base=s.run?replayOrigin(s.run):s.rerunOrigin?.id===parentId?s.rerunOrigin:null
  const inspector=rerunInspector(initial,base,s.profiles)
  const choose=['waiting_approval','waiting_selection','review_blocked'].includes(base?.state)
  let read
  app.dialog('부분 재실행', rerunPanel(s.graph, parentId, from, inspector.html,choose,s.rerun?.intent), '초안에서 편집', () => {
    if(initial!==s.graph || (s.run && (s.run.id!==parentId || s.run.stateVersion!==base?.version || !mayRerun(s.run))))
      throw Error('실행 상태나 배선이 바뀌었습니다. 다시 선택하세요.')
    const {working,fields,from:ids}=read()
    if (!ids.length) throw Error('다시 계산할 노드를 선택하세요.')
    const intent=choose?app.modal.querySelector('[name="cv-retry-intent"]:checked')?.value:'compare'
    if(!intent)throw Error('기존 실행 대체 또는 독립 비교 실행을 선택하세요.')
    app.modal.close()
    start({ parentId, from: ids, intent, stateVersion:base?.version },{base,working,fields})
  })
  read=inspector.connect(app.modal)
}
export function replayPlan(s, plan, routing) {
  if (!s.rerun) return ''
  const g = s.graph
  const basis=s.rerunOrigin?.id===s.rerun.parentId?s.rerunOrigin:undefined
  const expected=basis && impact(g,basis,s.rerun.from)
  return `<section class="card"><h3>부분 재실행</h3>
    ${kv('기준 실행', s.rerun.parentId, true)}
    ${s.rerun.intent?kv('재실행 방식',intentName(s.rerun.intent)):''}
    ${s.rerun.intent==='replace'?'<p class="ask">시작과 함께 이전 검토를 닫습니다. 이전 결정 창에서는 승인할 수 없습니다.</p>':''}
    ${kv('선택한 노드', list(g, s.rerun.from))}
    ${kv(
      '다시 호출할 후보',
      list(
        g,
        plan.rerun?.filter((id) => !routing.skipped.has(id)),
      ),
    )}
    ${kv('결과 재사용', list(g, plan.reuse))}
    ${kv('호출 절감 예상','기본 배정 '+(plan.avoidedCalls??plan.reuse?.length??0)+'회 · 분기와 추가 호출에 따라 달라질 수 있습니다.')}
    ${sharedReplay(plan)}
    ${expected?fold('노드별 예상과 실행 계획 비교',g.nodes.filter(n=>n.kind==='Agent').map(n=>{
      const disposition=routing.skipped.has(n.id)?'조건 제외':plan.reuse?.includes(n.id)?'재사용':
        plan.rerun?.includes(n.id)?'다시 요청':'배정 대기'
      return kv(aName(g,n.id),(expected.get(n.id)?.join(' · ')||'재사용 검토')+' → '+disposition)
    }).join(''),true):''}
    ${ofKind(g, 'Check') ? kv('후보 검사', plan.reusedCandidateIds?.length ? '근거 재사용 · '+plan.reusedCandidateIds.join(', ') : plan.reuseChecks ? '검증한 근거 재사용' : '새로 검사') : ''}
    <p class="note">선행 결과는 새 작업본에서 검증합니다. 승인, 적용 권한은 다시 확인합니다.</p></section>`
}
export function questions(graph) {
  return graph.nodes.filter((n) => n.kind === 'Human'&&!n.config.duringRun)
}
export function questionsMarkup(graph, pending) {
  return `<p>답변에 따라 실행할 분기와 에이전트 입력이 달라집니다. 비밀이나 인증 정보는 입력하지 마세요.</p>
    ${(pending?graph.nodes.filter(n=>n.id===pending&&n.kind==='Human'):questions(graph))
      .map((n) => {
        const c = n.config
        const recipients = graph.edges.filter((l) => l.from === n.id + '.answer').map((l) => nodeId(l.to))
        return `<section class="card"><label><b>${e(c.question)}</b>
       ${c.choices?.length ? `<select data-answer="${e(n.id)}" required>${opt('', '선택하세요', '', true)}${c.choices.map((x) => opt(x, x)).join('')}</select>` : `<textarea data-answer="${e(n.id)}" maxlength="${pending?1024:2048}" rows="3" required></textarea>`}
       </label>${kv('답변을 받는 노드', list(graph, recipients))}</section>`
      })
      .join('')}
    <p class="note">답변은 실행 기록에 남고 워크플로우 버전에는 포함되지 않습니다.</p>`
}
export function readAnswers(box) {
  const entries = [...box.querySelectorAll('[data-answer]')].map((el) => [el.dataset.answer, el.value.trim()])
  if (entries.some(([, v]) => !v)) throw Error('모든 질문에 답하세요.')
  return Object.fromEntries(entries)
}
// Only direct, known inputs are predictable at launch. Model outputs and
// checker results are unavailable until the corresponding node completes.
export function branchPreview(g, answers) {
  const skipped = new Set(),
    chosen = new Set()
  const rows = []
  for (const n of g.nodes.filter((n) => n.kind === 'Condition')) {
    const incoming = g.edges.find((l) => l.to === n.id + '.source')
    if (!incoming) continue
    const [id, port] = incoming.from.split('.')
    const actual =
      port === 'request' ? find(g, id)?.config.goal : port === 'answer' ? answers?.[id] : undefined
    if (actual === undefined || actual === 'unverified') continue
    const result = conditionResult(n.config.op, actual, n.config.value)
    const next = []
    for (const l of g.edges.filter((l) => l.from.startsWith(n.id + '.'))) {
      const dest = nodeId(l.to)
      if (result === l.from.endsWith('.yes')) {
        chosen.add(dest)
        next.push(dest)
      } else skipped.add(dest)
    }
    rows.push(kv(title(n) + ' · ' + (result ? '참' : '거짓'), list(g, next)))
  }
  return { skipped, chosen, html: rows.join('') }
}
export function controlSummary(g, answers, routing) {
  const controls = g.nodes.filter((n) => actions.includes(n.kind))
  const details = controls
    .map(({ id, kind, config: c }) => {
      switch (kind) {
        case 'Human':
          return kv(c.question, answers?.[id]??(c.duringRun?'실행 중 답변 대기':''))
        case 'Condition':
          return kv(aName(g, id), [opKO[c.op], c.value].filter(Boolean).join(' · '))
        case 'Retry':
          return kv(
            '자동 수정',
            c.limit ? repairKO[c.role] + ' · 최대 ' + c.limit + '회 · ' + c.timeoutSec + '초' : '꺼짐',
          )
        case 'Check':
          return (
            (c.mode === 'compete' ? kv('후보 선택', joinsKO[c.join || 'all_settled']) : '') +
            (c.redGreen
              ? kv('실패 재현', c.testId) +
                kv('검증할 단언', c.assertion, true) +
                kv('기대값', c.expected, true) +
                (c.testModule ? kv('신규 테스트 모듈', c.testModule, true) : '') +
                (c.proofRows ? kv('파일별 회귀 조건', c.proofRows, true) : '')
              : '')
          )
        default:
          return ''
      }
    })
    .join('')
  return details ? `<section class="card"><h3>실행 조건</h3>${details}${routing.html}</section>` : ''
}

export function roleEvidence(r) {
  return `${r.context ? kv('전달할 맥락', r.context) : ''}
   ${(r.memories || []).map((m) => `<section class="card"><b>프로젝트 기억</b><p>${e(m.text)}</p>${kv('근거', m.source)}${kv('사용 기한', new Date(m.expiresAt).toLocaleString('ko-KR'))}</section>`).join('')}`
}
export function attemptEvidence(r, n) {
  const role = r.team?.roles[n.id]
  const prior = roleAttempts(r,n.id).filter(x=>x.attemptId!==role?.attemptId)
  return `${role?.sourceAttempt ? kv('재사용한 시도', role.sourceAttempt, true) : ''}
     ${prior.map((p, i) => fold('이전 시도 ' + (i + 1) + ' · ' + String(p.attemptId).slice(0, 9),
       button('cv','참여 창에서 이 회차 보기','history','tiny','data-cv="attempt-log" data-id="'+e(n.id)+
         '" data-key="'+e(p.attemptId)+'" data-checkpoint="'+e(r.id)+'"')+json(p))).join('')}`
}

function memoryText(m) {
  return `<p>${e(m.text)}</p>${kv('근거', m.source)}${m.evidence?kv('원문',m.evidence.path+' · '+m.evidence.from+'–'+m.evidence.to+'행 · '+m.evidence.fileHash.slice(0,12)+(m.evidence.session?' · 세션 연동':'')):''}${kv('대상', m.roles.map((k) => rolesKO[k]).join(', '))}${kv('만료', new Date(m.expiresAt).toLocaleString('ko-KR'))}`
}
export function memoryList(items, chosen) {
  return `<p>이 설정에 연결된 모든 담당자에게 선택한 기억의 사용 권한이 있어야 합니다. 허용 역할이 다르면 설정 노드를 나누세요.</p>
  ${cb('pin-memory', '새 기억 고정', '', 'plus', 'tiny wide')}
  ${items.map((m) => `<section class="card"><div class="row">${checkbox('memories', m.id, '이 설정에 연결', chosen.includes(m.id))}${cb('forget-memory', '잊기', m.id, 'trash', 'tiny danger')}</div>${memoryText(m)}</section>`).join('') || '<p class="note">이 폴더에 고정한 기억이 없습니다.</p>'}
  ${chosen.some((id) => !items.some((m) => m.id === id)) ? '<p class="ask">만료되었거나 해제한 기억은 선택 저장 시 연결이 정리됩니다.</p>' : ''}`
}
export function memoryNew() {
  const date = new Date(Date.now() + 30 * 86400000)
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
  return `<label>기억할 프로젝트 규칙<textarea id="cv-memo-text" maxlength="2048" rows="3" autofocus></textarea></label>
  <label>근거<input id="cv-memo-source" maxlength="512" placeholder="예) CONTRIBUTING.md 12행"></label>
  <details><summary>파일·원문과 연결하기</summary>
  <label>프로젝트 상대 경로<input id="cv-memo-file" maxlength="512" placeholder="CONTRIBUTING.md"></label>
  <label>시작 줄<input id="cv-memo-from" type="number" min="1" value="1"></label>
  <label>끝 줄<input id="cv-memo-to" type="number" min="1" value="1"></label>
  <label>근거를 제공한 DayDream 세션 ID · 선택<input id="cv-memo-session" maxlength="36"></label>
  <p>최대 512줄입니다. 연결한 파일을 받는 역할에만 사용합니다. 파일 내용이나 원문 세션의 접근 권한이 바뀌면 새로 등록하세요.</p></details>
  <div class="row wrap"><b>허용 역할</b>${Object.entries(rolesKO)
    .map(([k, v]) => checkbox('memo-role', k, v))
    .join('')}</div>
  <label>만료 시각 · 이 PC 기준<input id="cv-memo-until" type="datetime-local" value="${local}"></label>
  <p class="note">이 작업 폴더에서만 사용할 수 있습니다. 인증 정보나 민감한 내용은 저장하지 마세요.</p>`
}
export function memoryManager(s, app, commit) {
  const { dialog, post, modal } = app
  let box
  const valid = () => {
    if (!box || s.selected !== box.node || s.graph !== box.draft || s.run)
      throw Error('설정 노드를 다시 선택하세요.')
    return box
  }
  async function show() {
    const { dir, node, chosen } = valid()
    const { items } = await post('/flows/memory/list', { dir })
    valid().items = items
    dialog('프로젝트 기억', memoryList(items, chosen), '선택 저장', () => {
      const ids = values(modal, 'memories').filter(id=>items.some(m=>m.id===id&&!m.unavailable))
      if (ids.length > 16) throw Error('기억은 한 노드에 최대 16개까지 선택할 수 있습니다.')
      valid()
      commit(
        (g) => {
          find(g, node).config.memoryIds = ids
        },
        undefined,
        true,
      )
      box = null
      modal.close()
    })
  }
  return async (action, id) => {
    if (action === 'memories') {
      const dir = ofKind(s.graph, 'Workspace')?.config.dir?.trim()
      if (!dir) throw Error('작업 폴더를 먼저 지정하세요.')
      box = {
        node: s.selected,
        draft: s.graph,
        dir,
        chosen: find(s.graph, s.selected).config.memoryIds || [],
      }
      return show()
    }
    const session = valid(),
      { dir } = session
    session.chosen = values(modal, 'memories')
    if (action === 'pin-memory') {
      dialog('프로젝트 기억 고정', memoryNew(), '고정하고 목록으로', async () => {
        valid()
        const field = (key) => modal.querySelector('#cv-memo-' + key).value.trim()
        const text = field('text'),
          source = field('source'),
          until = new Date(field('until')),
          roles = values(modal, 'memo-role')
        if (!text || !source || !roles.length || !(until.getTime() > Date.now()))
          throw Error('내용, 근거, 허용 역할과 미래의 만료 시각이 필요합니다.')
        const path=modal.querySelector('#cv-memo-file').value.trim()
        const sessionId=modal.querySelector('#cv-memo-session').value.trim()
        if(sessionId&&!path)throw Error('근거 파일을 지정하세요.')
        const item = await post('/flows/memory/pin', {
          link:path?{path,from:Number(modal.querySelector('#cv-memo-from').value),
            to:Number(modal.querySelector('#cv-memo-to').value),session:sessionId||undefined}:undefined,
          dir,
          text,
          source,
          roles,
          expiresAt: until.toISOString(),
        })
        session.chosen.push(item.id)
        await show()
      })
    } else {
      const item = session.items.find((x) => x.id === id)
      if (!item) return
      dialog(
        '프로젝트 기억 잊기',
        `<p>이 폴더의 모든 흐름에서 다음 실행부터 사용할 수 없게 됩니다. 다른 설정의 연결도 정리하세요.</p>${memoryText(item)}`,
        '잊기',
        async () => {
          valid()
          await post('/flows/memory/forget', { dir, id })
          session.chosen = session.chosen.filter((key) => key !== id)
          await show()
        },
        'danger',
      )
    }
  }
}

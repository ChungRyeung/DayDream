import { e, kv, fold, json, checked, opt, errorText, subflowErrors as labels } from './ui.js'
import { isMember, fragmentLabel } from './fragments.js'
import { subtitle, title, rolesKO, scopeKO } from './canvas-model.js'
import { analyze } from './graph.js'
import { delegationPanel } from './delegate.js'

const btn = (action, text, attrs = '', style = 'tiny') =>
  `<button type="button" class="${style}" data-sf="${action}" ${attrs}>${e(text)}</button>`
const tag = (id) => `data-id="${e(id)}"`
const tab = (name, label) => btn(name, label, '', 'tiny plain')
const display = (flow) => e(flow.name) + ' · v' + flow.version
const scope = (node, g) => {
  const c = node.config
  const ws = g.nodes.find((n) => n.kind === 'Workspace')?.config
  const files = c.role === 'code' ? ws?.files : c.role === 'test' ? ws?.tests : []
  return (c.paths?.length ? c.paths : files)?.join(', ') || '읽기 전용'
}
const details = (d) => `<div class="sf-definition">
 <div class="row wrap"><b>${display(d)}</b><small>깊이 ${d.depth}/3 · ${d.nodes.length}개 노드</small></div>
 ${kv('실행 범위', scopeKO[d.limits.scope] + (d.limits.localOnly ? ' · 로컬 전용' : ''))}
 ${kv('부모 한도', d.limits.maxCalls + '회 · 동시 ' + d.limits.maxParallel + '개 · 호출당 ' + d.limits.timeoutSec + '초')}
 ${kv('선택 파일', [...d.files, ...d.tests].join(' · ') || '없음')}
 ${kv('의존 버전', d.dependencies.map((p) => p.name + ' v' + p.version).join(' · ') || '없음')}
 <h3>업무와 수정 허용 경로</h3>
 ${d.tasks.map((t) => kv(t.id + ' · ' + rolesKO[t.role], t.writes.join(', ') || '읽기 전용')).join('') || '설정과 실행 조건만 포함'}
 <h3>공개 입출력</h3>
 ${d.ports.map((p) => kv(p.side === 'in' ? '입력' : '출력', p.ref + ' · ' + p.type, true)).join('') || '외부 연결 없음'}
 ${fold('노드 설정과 내부 배선', json({ nodes: d.nodes, edges: d.edges, digest: d.digest }))}
</div>`

export async function openSubflows({ s, app, commit, stage, load, replace }) {
  const { dialog, modal, get, post, toast } = app,
    g = s.graph
  const list = async () => (await get('/subflows')).flows
  let flows = await list()
  const pins = g.fragments ?? []
  const eligible = g.nodes.filter(isMember)
  const initial = s.group?.length ? s.group : [s.selected]
  const chosen = new Set(eligible.filter((n) => initial.includes(n.id)).map((n) => n.id))
  const version = (id, no) => get('/subflows/' + encodeURIComponent(id) + '/versions/' + no)
  const requests = new Map(),
    bindings = new Map()
  for (const p of pins) {
    try {
      const row = await version(p.id, p.version)
      bindings.set(p.id, row)
      for (const t of row.tasks) requests.set(p.members[t.node], t.id)
    } catch (error) {
      if (!['SUBFLOW_VERSION_MISSING', 'DAMAGED_SUBFLOW', 'DAMAGED_RECORD'].includes(error.message))
        throw error
    }
  }
  dialog(
    '하위 흐름',
    `<section class="sf-panel">
 <div class="sf-tabs">${tab('select', '노드 묶기')}${tab('delegate','업무 배정')}${tab('saved', '보관함 · ' + flows.length)}${tab('pins', '현재 배선 · ' + pins.length)}${tab('recipe', '레시피')}</div>
 <div id="sf-main"></div></section>`,
  )
  const $ = (q) => modal.querySelector(q)
  const body = $('#sf-main')
  let busy = false
  const current = () => modal.open && body.isConnected && g === s.graph
  const mode = (name) => {
    for (const b of modal.querySelectorAll('.sf-tabs button'))
      b.classList.toggle('chosen', b.dataset.sf === name)
    body.closest('.modal-body').scrollTop = 0
  }
  const finish = (result, msg) => {
    if (!current()) return
    s.group = []
    commit((n) => {
      Object.assign(n, result.graph)
      if (!n.fragments?.length) delete n.fragments
    }, '')
    stage.fitAll()
    modal.close()
    toast(msg)
  }
  const init = () => {
    mode('select')
    if (!eligible.length) {
      body.innerHTML =
        '<p>에이전트, 조건, 질문, 반복 또는 설정 노드를 추가해 주세요. 보관함에서 이전 버전을 넣을 수도 있습니다.</p>'
      return
    }
    body.innerHTML = `<p class="note">캔버스에서 Shift를 누른 채 선택하거나 여기에서 묶을 노드를 고르세요. 요청·폴더·검사·승인·적용은 상위 흐름이 담당합니다.</p>
   <div class="row wrap"><b>분담안</b><div class="inline wrap">${tab('lead', '리드 직접')}${tab('assist', '조사와 검토')}${tab('module', '파일별 구현')}${tab('all', '전체')}</div></div>
   <div class="sf-list">${eligible
     .map(
       (n) => `<div class="sf-item">
     <label><input type="checkbox" data-member="${e(n.id)}"${checked(chosen.has(n.id))}><span><b>${e(title(n))}</b> · ${e(n.id)}<small>${e([fragmentLabel(g, n.id), subtitle(n)].filter(Boolean).join(' · '))}</small></span></label>
     ${n.kind === 'Agent' ? `<label>업무 ID<input data-task="${e(n.id)}" value="${e(requests.get(n.id) ?? n.id)}" maxlength="64" ${requests.has(n.id) ? 'readonly' : ''}><small>${e(scope(n, g))}</small></label>` : ''}
   </div>`,
     )
     .join('')}</div>
   <div id="sf-cost" aria-live="polite"></div>
   <div class="sf-fields"><label>저장 대상<select id="sf-existing">${opt('', '새 하위 흐름', '')}${flows.map((d) => opt(d.id, d.name + ' · v' + (d.version + 1) + ' 만들기', '')).join('')}</select></label>
   <label>이름<input id="sf-name" maxlength="80" value="${e((g.name + ' 하위 흐름').slice(0, 80))}"></label></div>
   <p class="note">선택한 노드는 그대로 실행합니다. 분담안은 묶음의 역할을 고르는 도구이며 모델을 추가 호출하지 않습니다. 내부 배선을 바꾸려면 현재 배선에서 고정을 풀고 새 버전으로 저장하세요.</p>
   ${btn('publish', '선택한 노드로 버전 저장', '', 'primary')}`
    update()
  }
  function update() {
    const members = eligible.filter((n) => chosen.has(n.id))
    const agents = members.filter((n) => n.kind === 'Agent')
    const budget = analyze(g)
    const selected = agents.length
    $('#sf-cost').innerHTML =
      `<b>${members.length}개 노드 선택</b><span>리드 직접 1회 · 선택안 ${selected}회 · 전체 ${e(budget.calls)}회 예상</span>
   <small>최대 깊이 3 · 역할 12개 · 동시 ${e(g.maxParallel)}개 · 호출당 ${e(g.timeoutSec)}초 · 실행당 ${e(g.maxCalls)}회</small>`
    for (const input of body.querySelectorAll('[data-task]')) input.disabled = !chosen.has(input.dataset.task)
    $('[data-sf=publish]').disabled = !members.length || members.length > 32 || selected > 12
  }
  function saved() {
    mode('saved')
    body.innerHTML =
      flows
        .map(
          (
            d,
          ) => `<div class="card"><div class="row wrap"><b>${e(d.name)}</b> <small>역할 ${d.tasks}개 · 깊이 ${d.depth}/3</small></div><div class="row wrap">
  <label class="inline">버전<input type="number" min="1" max="${d.version}" value="${d.version}" aria-label="${e(d.name)} 버전"> / ${d.version}</label>
   ${btn('inspect', '열기', tag(d.id))}</div></div>`,
        )
        .join('') || '<p>보관함이 비었습니다. 노드를 선택해 첫 버전을 저장하세요.</p>'
  }
  function active() {
    mode('pins')
    body.innerHTML =
      pins
        .map(
          (
            p,
          ) => `<div class="card"><b>${display(p)}</b>${!bindings.has(p.id) ? '<div class="bad">저장된 버전을 확인할 수 없습니다. 고정을 풀고 각 노드를 확인하세요.</div>' : ''}<p>${e(Object.values(p.members).join(' · '))}</p>
   <div class="inline wrap">${btn('inspect', '구성 확인', tag(p.id) + ' data-version="' + p.version + '"')}${btn('detach', '고정 풀기', tag(p.id))}</div></div>`,
        )
        .join('') || '<p>고정한 하위 흐름이 없습니다.</p>'
    if (pins.length)
      body.insertAdjacentHTML(
        'beforeend',
        '<p class="note">고정을 풀어도 노드와 연결은 남습니다. 포함된 다른 하위 흐름의 고정은 유지됩니다.</p>',
      )
  }
  let viewed
  async function inspect(b) {
    const id = b.dataset.id,
      selected = Number(b.dataset.version || b.closest('.card').querySelector('input').value)
    const d = await version(id, selected)
    if (!current()) return
    viewed = d
    const present = pins.find((p) => p.id === id)
    body.innerHTML =
      details(d) +
      `<div class="row wrap">${btn('copy', '복제')}
  ${!present ? btn('insert', '이 버전 넣기', '', 'primary') : present.version === selected ? '<span class="ok">현재 배선에서 사용 중</span>' : btn('insert', 'v' + present.version + '을 v' + selected + '으로 교체', '', 'primary')}</div>
  <p class="note">같은 포트가 비어 있으면 배선을 다시 잇습니다. 같은 업무가 있거나 범위를 넓히면 중단합니다.</p>`
    body.closest('.modal-body').scrollTop = 0
  }
  function recipe() {
    mode('recipe')
    body.innerHTML = `<h3>워크플로우 구조 공유</h3>
  <p>노드와 포트 구조를 평면 배선으로 저장합니다. 요청·경로·모델 ID·지시문·답변·기억·스킬·훅·승인·적용 정보는 내보내지 않습니다. 가져오면 새 초안에서 폴더와 모델을 다시 지정해야 합니다.</p>
  ${btn('export', '레시피 JSON 내려받기')}
  <h3>새 초안으로 열기</h3><input type="file" id="sf-import" aria-label="레시피 파일" accept=".json,application/json">
  ${btn('import', '레시피 가져오기', '', 'primary')}`
  }
  body.addEventListener('change', (ev) => {
    const el = ev.target
    if (el.dataset.member) {
      if (el.checked) chosen.add(el.dataset.member)
      else chosen.delete(el.dataset.member)
      update()
    }
    if (el.id === 'sf-existing')
      $('#sf-name').value = flows.find((f) => f.id === el.value)?.name ?? (g.name + ' 하위 흐름').slice(0, 80)
  })
  async function act(b) {
    const a = b.dataset.sf
    if(a==='delegate'){
      mode(a)
      return delegationPanel(g,body,app,finish,current,s)
    }
    if (a === 'select') return init()
    if (a === 'saved') return saved()
    if (a === 'pins') return active()
    if (a === 'recipe') return recipe()
    if (a === 'inspect') return inspect(b)
    if (a === 'detach') {
      const pin = pins.find((p) => p.id === b.dataset.id)
      const d = bindings.get(pin.id)
      const deps = (d?.dependencies ?? []).map((x) => ({
        ...x,
        members: Object.fromEntries(Object.entries(x.members).map(([id, to]) => [id, pin.members[to]])),
      }))
      return finish(
        { graph: { ...g, fragments: [...pins.filter((p) => p !== pin), ...deps] } },
        '노드를 유지하고 고정을 풀었습니다.',
      )
    }
    if (a === 'copy') {
      await post('/subflows/copy', {
        id: viewed.id,
        version: viewed.version,
        name: viewed.name.slice(0, 75) + ' 복사본',
      })
      flows = await list()
      if (current()) {
        $('[data-sf=saved]').textContent = '보관함 · ' + flows.length
        saved()
      }
      return
    }
    if (a === 'insert') {
      const { id, version } = viewed
      const result = await post('/subflows/insert', {
        graph: g,
        id,
        version,
        replaceVersion: pins.find((p) => p.id === id)?.version,
      })
      return finish(
        result,
        result.open.length
          ? '남은 포트를 연결하세요. ' + result.open.join(', ')
          : '고정한 하위 흐름을 넣었습니다.',
      )
    }
    if (a === 'publish') {
      const parent = flows.find((p) => p.id === $('#sf-existing').value)
      const taskIds = Object.fromEntries(
        [...body.querySelectorAll('[data-task]:enabled')].map((el) => [el.dataset.task, el.value]),
      )
      const result = await post('/subflows', {
        graph: g,
        nodes: [...chosen],
        name: $('#sf-name').value,
        taskIds,
        id: parent?.id,
        expectedVersion: parent?.version,
      })
      return finish(
        result,
        result.record.name + ' v' + result.record.version + ' 저장됨 · 상위 흐름도 저장하세요.',
      )
    }
    if (a === 'export') {
      const data = await post('/subflows/export', { graph: g })
      if (!current()) return
      const link = document.createElement('a')
      link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
      link.download = 'daydream.recipe.json'
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 2000)
      return
    }
    if (a === 'import') {
      const file = $('#sf-import').files[0]
      if (!file || file.size > 1024 * 1024) throw Error('1MB 이하의 레시피 JSON을 선택하세요.')
      let recipe
      try {
        recipe = JSON.parse(await file.text())
      } catch {
        throw Error('JSON 형식을 확인하세요.')
      }
      const result = await post('/subflows/import', recipe)
      if (!current()) return
      return replace(async () => {
        load(result.graph)
        modal.close()
        toast('실행 전 폴더, 요청과 각 역할을 다시 확인하세요.')
      })
    }
    const lead =
      eligible.find((n) => n.kind === 'Agent' && n.config.role === 'code') ??
      eligible.find((n) => n.kind === 'Agent')
    chosen.clear()
    for (const n of eligible) {
      const on =
        a === 'all' ||
        (a === 'lead' && n === lead) ||
        (a === 'assist' && n.kind === 'Agent' && ['plan', 'review'].includes(n.config.role)) ||
        (a === 'module' && n.kind === 'Agent' && ['code', 'test'].includes(n.config.role))
      if (on) chosen.add(n.id)
      $(`[data-member="${n.id}"]`).checked = on
    }
    update()
  }
  $('.sf-panel').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button[data-sf]')
    if (!b || busy || !current()) return
    busy = true
    $('#failure').textContent = ''
    try {
      await act(b)
    } catch (err) {
      if (current()) $('#failure').textContent = labels[err.message] || errorText(err.message)
    } finally {
      busy = false
    }
  })
  if (pins.length && !chosen.size) active()
  else if (!eligible.length && flows.length) saved()
  else init()
}

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { template, analyze, advancedKinds, ports, semantic, affected, proofsForCandidate } from '../graph.js'
import { materialize, linkDefaults } from '../setting-defaults.js'
import { impact, rerunInspector } from '../rerun-impact.js'
import { distribute } from '../delegate.js'
import {
  details,
  toolbar,
  templates,
  top,
  foot,
  preview,
  banner,
  changeSummary,
  palette,
} from '../canvas-view.js'
import { insert, find, ofKind, copy, connect, switchMode, size, fit } from '../canvas-model.js'
import { nodeMarkup, edgeMarkup, nodeState } from '../canvas-stage.js'
import {
  questionsMarkup,
  readAnswers,
  memoryManager,
  rerunSelection,
  mayRerun,
  replyBody,
  branchPreview,
} from '../canvas-advanced.js'
import { checkInfo } from '../views.js'
import { errorText } from '../ui.js'

const draft = (id = 'branch') => template(id, { dir: 'C:/work' })
const state = (graph, selected = '') => ({
  graph,
  selected,
  analysis: analyze(graph),
  tab: 'node',
  panel: true,
  undo: [],
  redo: [],
})
const safe = (html) => assert.doesNotMatch(html, /<img|<script|undefined|NaN|Infinity/)
const controls = (g, id) => details(state(g, id))
const checkboxes = (...ids) => ids.map((value) => ({ value }))
const fakeDialog = () => {
  const app = {
    modal: {
      values: [],
      querySelectorAll() {
        return this.values
      },
      close() {
        app.closed = true
      },
    },
    dialog(title, body, action, submit) {
      Object.assign(app, { title, body, action, submit })
    },
  }
  return app
}

test('3B palette adds typed conditions, retries, questions, merge and settings on top of the six standard nodes', () => {
  const g = draft('empty')
  const s = state(g)
  assert.match(toolbar(s), /data-cv="advanced"/)
  assert.match(toolbar(s), /data-cv="automations"/)
  assert.match(toolbar(s), /data-cv="subflows"/)
  for (const kind of advancedKinds) {
    const n = insert(g, kind, { x: 220, y: 320 })
    assert.match(toolbar({ ...s, advanced: true }), new RegExp('data-kind="' + kind + '"'))
    assert.match(palette(), new RegExp('data-kind="' + kind + '"'))
    const card = nodeMarkup(state(g, n.id), n)
    for (const p of [...ports(n).inputs, ...ports(n).outputs])
      assert.ok(card.includes('data-ref="' + n.id + '.' + p.name + '"'))
    safe(card)
    safe(controls(g, n.id))
  }
  assert.equal(new Set(g.nodes.map((n) => n.id)).size, advancedKinds.length)
  assert.ok(find(g, 'merge'))
  assert.match(controls(g, 'settings'), /data-cv="memories"/)
  assert.match(controls(g, 'condition'), /data-cvf="op"/)
  assert.match(controls(g, 'human'), /data-cvf="choices"/)
  assert.match(controls(g, 'retry'), /data-cvf="limit"[^>]*min="0" max="3"/)
  assert.doesNotMatch(controls(g, 'retry'), /data-global="true"/)
})
test('3B branch and repair presets fit screen, show ports and preserve isolated question inputs', () => {
  for (const key of ['branch', 'retry']) {
    const g = draft(key),
      s = state(g)
    assert.equal(s.analysis.allowed, true)
    assert.match(templates(), new RegExp('data-key="' + key + '"'))
    for (const fn of [top, toolbar, foot, edgeMarkup, details]) safe(fn(s))
    const view = fit(g, 920, 650)
    for (const n of g.nodes) {
      safe(nodeMarkup(s, n))
      safe(controls(g, n.id))
      const { w, h } = size(n)
      assert.ok(
        view.x + n.x * view.z > 0 &&
          view.y + n.y * view.z > 0 &&
          view.x + (n.x + w) * view.z < 920 &&
          view.y + (n.y + h) * view.z < 650,
      )
      assert.ok(
        g.nodes.every(
          (m) =>
            m === n || m.x >= n.x + w || m.x + size(m).w <= n.x || m.y >= n.y + h || m.y + size(m).h <= n.y,
        ),
      )
    }
  }
  const g = draft()
  const before = semantic(g)
  assert.match(edgeMarkup(state(g)), /marker-end="url\(#cv-arrow\)"/)
  assert.match(questionsMarkup(g), /<select data-answer="choice"/)
  assert.throws(
    () => readAnswers({ querySelectorAll: () => [{ dataset: { answer: 'choice' }, value: '  ' }] }),
    /모든/,
  )
  const answers = readAnswers({ querySelectorAll: () => [{ dataset: { answer: 'choice' }, value: '구현' }] })
  assert.deepEqual(answers, { choice: '구현' })
  assert.deepEqual(semantic(g), before)
  const positive = branchPreview(g, answers)
  assert.deepEqual([...positive.skipped], ['coverage'])
  assert.deepEqual([...positive.chosen], ['review'])
  assert.deepEqual([...branchPreview(g, { choice: '테스트' }).skipped], ['review'])
  assert.equal(branchPreview(g, {}).html, '')
  const n = ofKind(g, 'Human')
  n.config.question = '<script>'
  n.config.choices = []
  assert.match(questionsMarkup(g), /<textarea data-answer="choice"/)
  safe(questionsMarkup(g))
  const html = preview(g, { ...analyze(g), baseHash: 'base', roles: [] }, state(g), { choice: '<img>' })
  safe(html)
  assert.match(html, /&lt;img&gt;/)
})
test('3B joins and Red/Green controls track the real Check settings and precise four-stage proof', () => {
  const g = draft('retry'),
    c = ofKind(g, 'Check'),
    initial = copy(g)
  assert.match(controls(g, c.id), /test\('shipping once'/)
  assert.match(controls(g, c.id), /data-cvf="expected"/)
  const steps = ['base', 'red', 'green', 'regression'].map((step) => ({ step, status: 'passed' }))
  const proof = checkInfo({ status: 'passed', redGreen: steps })
  for (const k of ['기준 검사', '새 단언 실패 확인', '구현 후 통과 확인', '전체 회귀 검사'])
    assert.ok(proof.includes(k))
  switchMode(g, c, 'compete')
  assert.equal(c.config.redGreen, undefined)
  assert.equal(c.config.testId, undefined)
  assert.match(controls(g, c.id), /first_succeeded/)
  c.config.join = 'first_succeeded'
  assert.match(controls(g, c.id), /처음 통과한 후보/)
  assert.doesNotMatch(controls(g, c.id), /data-cvf="minSuccess"/)
  assert.match(changeSummary(initial, g), /후보 합류/)
  assert.equal(analyze(g).allowed, true)
  ofKind(g, 'Retry').config.role = 'test'
  assert.equal(analyze(g).allowed, false)
  assert.ok(analyze(g).errors.some((x) => x.code === 'INVALID_RETRY'))
})
test('V73 canvas questions expose only live reply actions with the original version and question ID', () => {
  const g = draft('fix-and-test')
  const s = state(g, 'fix')
  const role = {
    id: 'fix',
    attemptId: 'source',
    provider: 'ollama',
    state: 'question',
    question: '<script>prompt</script>',
    questionId: 'q',
    questionExpiresAt: new Date(Date.now() + 120000).toISOString(),
  }
  s.run = {
    id: 'parent',
    input: { graph: g, flowId: 'v', flowVersion: 4 },
    state: 'stopped',
    stateVersion: 4,
    team: { roles: { fix: role } },
  }
  assert.match(top(s), /data-cv="answer"/)
  const html = details(s)
  assert.match(html, /data-cv="answer"/)
  safe(html)
  const body = replyBody(s.run, 'fix', '  use addition  ')
  assert.deepEqual(body.reply, { role: 'fix', questionId: 'q', stateVersion: 4, memo: 'use addition' })
  assert.equal(body.version, 4)
  assert.throws(() => replyBody(s.run, 'fix', ' '))
  s.run.input.automation = { botId: 'private' }
  assert.doesNotMatch(top(s), /data-cv="(answer|rerun)"/)
  assert.throws(() => replyBody(s.run, 'fix', 'answer'))
  delete s.run.input.automation
  role.questionExpiresAt = new Date(0).toISOString()
  assert.doesNotMatch(details(s), /data-cv="answer"/)
})
test('3B partial rerun only replays selected nodes and previews reuse, checks and recipient material', () => {
  const g = draft('fix-and-test'),
    s = state(g, 'review')
  s.run = {
    id: 'prior',
    state: 'report_ready',
    stateVersion: 7,
    input: { graph: g },
    trace: [],
    team: { roles: { review: { sourceAttempt: 'old', state: 'completed' } } },
  }
  assert.equal(mayRerun({ ...s.run, state: 'running' }), false)
  assert.equal(nodeState(s.run, find(g, 'review')), 'reused')
  assert.match(top(s), /data-cv="rerun"/)
  assert.match(details(s), /이 노드부터 다시 실행/)
  const app = fakeDialog()
  let replay
  // The inspector binds rerun checkboxes once, then reads their live state.
  app.modal.values = [{value:'review',checked:false}]
  const fields = new Map()
  const root = {querySelector(key) {
    if(!fields.has(key))fields.set(key,{value:''})
    return fields.get(key)
  }}
  app.modal.querySelector = key=>key==='[data-replay-inspector]'?root:null
  rerunSelection(s, app, (r) => (replay = r))
  assert.match(app.body, /name="again" value="review" checked/)
  assert.throws(() => app.submit(), /다시 계산/)
  app.modal.values[0].checked = true
  app.modal.values[0].onchange()
  assert.match(root.querySelector('[data-replay-count]').textContent,/시작점 1개/)
  app.submit()
  const expected = { parentId: 'prior', from: ['review'], intent: 'compare', stateVersion: 7 }
  assert.deepEqual(replay, expected)
  assert.deepEqual(JSON.parse(JSON.stringify({ graph: g, rerun: replay })).rerun, expected)
  s.run = null
  s.rerun = replay
  assert.match(banner(s), /대상 변경/)
  assert.match(nodeMarkup(s, find(g, 'review')), /cv-rerun-node/)
  const p = {
    ...s.analysis,
    baseHash: 'base',
    plannedCalls: 1,
    roles: [
      {
        id: 'review',
        provider: 'ollama',
        context: '<script>',
        memories: [{ id: 'id', text: 'rule <img>', source: 'README', expiresAt: '2027-01-01T00:00:00Z' }],
      },
    ],
    reuse: ['plan', 'spec', 'fix'],
    rerun: ['review'],
    reuseChecks: true,
  }
  const html = preview(g, p, s)
  safe(html)
  assert.match(html, /호출 예정 1회/)
  assert.match(html, /후보 검사 재사용/)
  assert.match(html, /프로젝트 기억/)
  assert.match(html, /README/)
  assert.match(html, /재사용/)
})
test('Rerun previews include paid calls and switching a model clears inherited and model-specific settings',()=>{
  const g=draft('fix-and-test')
  const c=find(g,'fix').config
  c.provider='openai-api'
  assert.match(impact(g,null,[]).get('fix').join(' '), /전송 동의/)
  Object.assign(c,{provider:'codex',model:'old',modelMode:'inherit',effort:'high'})
  const roles=g.nodes.filter(n=>n.kind==='Agent')
  const index=roles.findIndex(n=>n.id==='fix')
  const ui=rerunInspector(g,null,[{provider:'codex',models:['new'],available:true,efforts:{new:['high']}}])
  const root={querySelector:key=>({value:key==='[data-reroute="'+index+'"]'?'0':''})}
  const read=ui.connect({querySelector:()=>root,querySelectorAll:()=>[]})
  const {working,from}=read()
  assert.deepEqual(from,['fix'])
  assert.equal(find(working,'fix').config.model,'new')
  assert.equal(find(working,'fix').config.modelMode,'replace')
  assert.equal(find(working,'fix').config.effort,undefined)
  assert.equal(c.modelMode,'inherit')
})
test('Default settings reuse a manual pin, reach future agents, and unbind only automatic links', () => {
  const g=draft('fix-and-test')
  const n=insert(g,'Settings',{x:130,y:610})
  const pin={id:'6b5cb8df-63af-48bb-91ff-97b31b81e935',version:1,digest:'a'.repeat(64)}
  const config={settingsLayer:'project',modelDefault:'codex=example-model',context:'project'}
  n.config={...config,settingPin:pin}
  connect(g,n.id+'.settings','review.settings')
  const row={layer:'project',value:{...pin,config,name:'default'}}
  materialize(g,[row])
  assert.equal(g.nodes.filter(n=>n.kind==='Settings').length,1)
  assert.equal(find(g,'fix').config.model,'example-model')
  assert.equal(find(g,'fix').config.modelMode,'inherit')
  assert.deepEqual(analyze(g).errors,[])
  const fresh=insert(g,'Agent',{x:180,y:230})
  linkDefaults(g,fresh)
  assert.equal(fresh.config.model,'example-model')
  assert.equal(fresh.config.modelMode,'inherit')
  assert.ok(n.config.autoTargets.includes(fresh.id))
  Object.assign(fresh.config,{model:'manual',modelMode:'replace'})
  materialize(g,[row])
  assert.equal(fresh.config.model,'manual')
  assert.equal(g.edges.filter(w=>w.from===n.id+'.settings'&&w.to===fresh.id+'.settings').length,1)
  materialize(g,[{layer:'project',value:null}])
  assert.deepEqual(g.edges.filter(w=>w.from===n.id+'.settings'),[{from:n.id+'.settings',to:'review.settings'}])
  assert.deepEqual(n.config,{...config,settingPin:pin})
  assert.equal(find(g,'fix').config.model,undefined)
  assert.equal(fresh.config.model,'manual')
})
test('File delegation respects inherited hooks and cleans up automatic wires of new writers',()=>{
  const g=draft('fix-and-test')
  ofKind(g,'Workspace').config.files.push('other.mjs')
  g.maxCalls=12
  const n=insert(g,'Settings',{x:130,y:610})
  const pin={id:'6b5cb8df-63af-48bb-91ff-97b31b81e935',version:1,digest:'b'.repeat(64)}
  const config={settingsLayer:'project',hooks:['guard']}
  n.config={...config,settingPin:pin}
  connect(g,n.id+'.settings','review.settings')
  materialize(g,[{layer:'project',value:{...pin,config,name:'team'}}])
  find(g,'fix').config.inheritance='empty'
  assert.throws(()=>distribute(g,'fix',[1,2]),/훅/)
  n.config.optionalHooks=true
  const {graph,roles}=distribute(g,'fix',[1,2])
  assert.ok(find(graph,n.id).config.autoTargets.includes(roles[1].id))
  materialize(graph,[])
  assert.deepEqual(graph.edges.filter(e=>e.from===n.id+'.settings'),[{from:n.id+'.settings',to:'review.settings'}])
})
test('Changing per-file assertions or the import invalidates writers before replay',()=>{
  const g=draft('retry')
  const check=ofKind(g,'Check').config
  Object.assign(ofKind(g,'Workspace').config,{create:['other.test.mjs']})
  Object.assign(check,{proofRows:'other.test.mjs | param | assert.equal(total(2, 3, 1), 7) | 7',testModule:'total.mjs'})
  const [claim]=proofsForCandidate(g,'combined')
  assert.equal(claim.newTest,true)
  assert.equal(claim.testModule,'total.mjs')
  for(const changes of [{proofRows:check.proofRows.replace('param','case1')},{testModule:'other.mjs'}]){
    const next=copy(g)
    Object.assign(ofKind(next,'Check').config,changes)
    const ids=affected(g,next)
    for(const id of ['fix','spec','review','check'])assert.ok(ids.includes(id))
    assert.match(changeSummary(g,next),/회귀 조건|테스트 모듈/)
  }
})
test('3B scoped project memory records are explicitly pinned, selected by ID only and forgotten', async () => {
  const g = draft(),
    n = insert(g, 'Settings', { x: 350, y: 900 })
  n.config.context = 'project'
  connect(g, n.id + '.settings', 'review.settings')
  assert.equal(analyze(g).allowed, true)
  const s = state(g, n.id),
    app = fakeDialog(),
    saved = new Map(),
    calls = []
  app.post = async (path, body) => {
    calls.push([path, body])
    assert.equal(body.dir, 'C:/work')
    if (path.endsWith('/list')) return { items: [...saved.values()] }
    if (path.endsWith('/pin')) {
      const m = { ...body, id: 'id1' }
      saved.set(m.id, m)
      return m
    }
    if (path.endsWith('/forget')) saved.delete(body.id)
  }
  const editor = memoryManager(s, app, (fn) => fn(g))
  await editor('memories')
  await editor('pin-memory')
  app.modal.querySelector = (k) => ({
    value: {
      '#cv-memo-text': '<script>',
      '#cv-memo-source': 'file.md',
      '#cv-memo-file': '',
      '#cv-memo-session': '',
      '#cv-memo-until': '2099-12-31T01:00',
    }[k],
  })
  app.modal.values = checkboxes('review')
  await app.submit()
  assert.equal(saved.size, 1)
  assert.match(app.body, /name="memories" value="id1" checked/)
  safe(app.body)
  app.modal.values = checkboxes('id1')
  app.submit()
  assert.deepEqual(n.config.memoryIds, ['id1'])
  assert.equal(JSON.stringify(g).includes('<script>'), false)
  await editor('memories')
  await editor('forget-memory', 'id1')
  assert.equal(saved.size, 1)
  await app.submit()
  assert.equal(saved.size, 0)
  app.modal.values = []
  app.submit()
  assert.deepEqual(n.config.memoryIds, [])
  assert.deepEqual(
    calls.map(([p]) => p.split('/').at(-1)),
    ['list', 'pin', 'list', 'list', 'forget', 'list'],
  )
  assert.match(errorText('MEMORY_UNAVAILABLE'), /역할/)
})

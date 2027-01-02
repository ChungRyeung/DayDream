import { test } from 'node:test'
import assert from 'node:assert/strict'
import { template, analyze, semantic, defaultInstruction, ports, kinds, advancedKinds } from '../graph.js'
import { canvasEditor, probeAssignments } from '../canvas.js'
import { edgeMarkup, nodeMarkup, nodeState } from '../canvas-stage.js'
import {
  details,
  preview,
  skeleton,
  top,
  toolbar,
  tabs,
  foot,
  palette,
  library,
  presets,
  templates,
  changeSummary,
  connectionReport,
} from '../canvas-view.js'
import {
  find,
  ofKind,
  connect,
  removeNode,
  insert,
  copy,
  arrange,
  endpoint,
  fit,
  size,
  zoomAt,
  wirePath,
  switchMode,
  changeScope,
  changeWorkspace,
  changes,
} from '../canvas-model.js'
import { focus, activeCandidate } from '../views.js'
import { inspector } from '../inspector.js'
import { runAction } from '../actions.js'

const draft = (name = 'fix-and-test') => template(name, { dir: 'C:/work' })
const state = (graph) => ({ graph, analysis: analyze(graph), tab: 'node', undo: [], redo: [], panel: true })
const clean = (html) => assert.doesNotMatch(html, /<img|<script|undefined|NaN|Infinity/)

test('a blank canvas can be wired with the six basic nodes and shared multi-input Check', () => {
  const g = draft('empty')
  const add = (k) => insert(g, k, { x: 120, y: 60 })
  for (const kind of kinds) add(kind)
  const a = ofKind(g, 'Agent')
  const b = insert(g, 'Agent', { x: 300, y: 180 }, a)
  b.config.role = 'test'
  ofKind(g, 'Input').config.goal = 'add tests'
  Object.assign(ofKind(g, 'Workspace').config, { dir: 'C:/work', files: ['a.mjs'], tests: ['a.test.mjs'] })
  g.scope = 'applicable'
  for (const n of [a, b]) {
    connect(g, 'input.request', n.id + '.request')
    connect(g, 'workspace.workspace', n.id + '.workspace')
    connect(g, n.id + '.patch', 'check.patches')
  }
  for (const id of ['approval', 'apply']) {
    connect(g, 'check.final', id + '.final')
    connect(g, 'check.finalChecks', id + '.checks')
  }
  connect(g, 'approval.approval', 'apply.approval')
  assert.equal(analyze(g).allowed, true)
  assert.equal(g.nodes.length, 7)
  assert.equal(analyze(g).checks, 1)
  assert.equal(analyze(g).workspaces, 2)
  const d = copy(g)
  removeNode(d, 'approval')
  assert.equal(analyze(d).allowed, false)
  assert(!d.edges.some((l) => l.to.startsWith('approval.') || l.from.startsWith('approval.')))
  assert.equal(analyze(g).allowed, true)
})

test('wiring controls execution order and pending impact; malformed, cyclic, duplicate and occupied ports cannot connect', () => {
  const g = draft(),
    before = copy(g)
  connect(g, 'fix.patch', 'spec.reference')
  const { prior, next, ids, meaning } = changes(before, g)
  assert.equal(meaning, true)
  assert(prior.layers.some((ids) => ids.includes('fix') && ids.includes('spec')))
  assert(
    next.layers.findIndex((ids) => ids.includes('fix')) <
      next.layers.findIndex((ids) => ids.includes('spec')),
  )
  assert.deepEqual(ids, ['apply', 'approval', 'check', 'review', 'spec'])
  assert.match(changeSummary(before, g), /영향 범위/)
  assert.throws(() => connect(g, 'fix.patch', 'spec.reference'), /이미/)
  assert.throws(() => connect(g, 'spec.patch', 'fix.reference'), /순환/)
  assert.throws(() => connect(g, 'fix.patch', 'apply.approval'), /형식/)
  assert.throws(() => connect(g, 'fix.fake', 'spec.reference'), /포트/)
  assert.throws(() => connect(g, 'fix.patch', 'review.target'), /기존/)
  g.edges.pop()
  assert.deepEqual(semantic(before), semantic(g))
})

test('competition and proposal edits keep user instructions while updating defaults and mandatory approvals', () => {
  const g = draft(),
    wires = copy(g.edges),
    test = find(g, 'spec'),
    check = ofKind(g, 'Check')
  switchMode(g, check, 'compete')
  assert.deepEqual(g.edges, wires)
  assert.equal(analyze(g).checks, 2)
  assert.equal(test.config.instruction, defaultInstruction('code'))
  assert.equal(test.config.role, 'code')
  assert.equal(check.config.requireTest, false)
  assert.equal(analyze(g).allowed, true)
  test.label = '내 작업'
  test.config.instruction = 'custom'
  switchMode(g, check, 'integrate')
  assert.equal(test.label, '내 작업')
  assert.equal(test.config.instruction, 'custom')
  assert.equal(test.config.role, 'test')
  assert.equal(check.config.requireTest, true)
  assert.equal(analyze(g).allowed, true)
  changeScope(g, 'proposal_only')
  assert.equal(ofKind(g, 'Apply'), undefined)
  assert.equal(analyze(g).allowed, true)
  changeScope(g, 'applicable')
  assert.equal(analyze(g).allowed, true)
  assert(ofKind(g, 'Approval'))
  assert(ofKind(g, 'Apply'))
})

test('layout and cursor-anchored zoom never alter graph meaning, and long wires route around cards', () => {
  const g = draft(),
    before = copy(g)
  const a = endpoint(g, 'workspace.workspace', 'outputs')
  const b = endpoint(g, 'fix.workspace', 'inputs')
  assert.notEqual(wirePath(a, b), wirePath(a, b, g.nodes))
  arrange(g)
  const v = fit(g, 1200, 680),
    anchor = { x: 470, y: 216 },
    z = zoomAt(v, anchor, 1.2)
  for (const k of ['x', 'y']) assert(Math.abs((anchor[k] - v[k]) / v.z - (anchor[k] - z[k]) / z.z) < 1e-6)
  for (const n of g.nodes) {
    const { w, h } = size(n)
    assert(v.x + n.x * v.z >= 0 && v.x + (n.x + w) * v.z <= 1200)
    assert(v.y + n.y * v.z >= 0 && v.y + (n.y + h) * v.z <= 680)
  }
  assert.equal(changes(before, g).meaning, false)
  assert.equal(zoomAt(v, anchor, 99).z, 2)
  assert.equal(zoomAt(v, anchor, 0).z, 0.16)
})

test('editor and keyboard list render matching ports, optional local models and bounded validation on all example drafts', () => {
  assert.equal(typeof canvasEditor, 'function')
  for (const name of Object.keys(presets)) {
    const graph = draft(name)
    const text = '<script>alert(1)</script>'
    graph.name = text
    if (graph.nodes.length) graph.nodes[0].label = text
    const s = state(graph)
    s.profiles = [
      {
        provider: 'ollama',
        available: true,
        localOnlyVerified: true,
        verifiedModels: ['model-one'],
        models: ['model-one', '<img>'],
      },
    ]
    for (const ui of [top, toolbar, foot, tabs, details, edgeMarkup, skeleton, palette, templates])
      clean(ui(s))
    assert.equal((palette().match(/draggable="true"/g) || []).length, kinds.length + advancedKinds.length)
    for (const n of graph.nodes) {
      s.selected = n.id
      s.tab = 'node'
      const html = nodeMarkup(s, n)
      clean(html)
      clean(details(s))
      const ps = ports(n)
      for (const p of [...ps.inputs, ...ps.outputs])
        assert(html.includes('data-ref="' + n.id + '.' + p.name + '"'))
      if (n.config.provider === 'ollama') assert.match(details(s), /model-one/)
    }
    s.tab = 'links'
    clean(details(s))
    assert.match(details(s), /id="cv-from"/)
    assert.match(details(s), /id="cv-to"/)
    s.tab = 'plan'
    clean(details(s))
    if (name !== 'empty') {
      const roles = graph.nodes.filter((n) => n.kind === 'Agent').map((n) => ({ id: n.id, ...n.config }))
      clean(preview(graph, { ...s.analysis, baseHash: 'abc', roles }, s))
    }
    clean(library([{ id: 'flow', version: 1, name: text, graphHash: 'abc' }], true))
  }
})

test('Codex and Ollama shipping template keeps the requested models, test input and approval', () => {
  const g = draft('codex-ollama')
  assert.match(templates(), /data-key="codex-ollama"/)
  assert.match(templates(), /Codex \+ Ollama 협업/)
  const config = (id) => find(g, id).config
  assert.deepEqual(
    ['plan', 'fix', 'spec', 'review'].map((id) => [config(id).provider, config(id).model]),
    [
      ['ollama', 'gemma4:12b'],
      ['codex', undefined],
      ['ollama', 'gemma4:12b'],
      ['codex', undefined],
    ],
  )
  const a = analyze(g)
  assert.equal(a.allowed, true)
  assert.equal(a.calls, 4)
  assert.deepEqual(a.layers, [
    ['input', 'workspace'],
    ['plan'],
    ['fix'],
    ['spec'],
    ['check'],
    ['review'],
    ['approval'],
    ['apply'],
  ])
  assert.ok(g.edges.some((e) => e.from === 'fix.patch' && e.to === 'spec.reference'))
  assert.ok(g.edges.some((e) => e.from === 'check.final' && e.to === 'review.target'))
  assert.ok(config('check').requireTest && config('review').required && config('apply').postTest)
  assert.match(config('spec').instruction, /assert\.equal\(total\(20, 4, 5\), 85\)/)
  assert.match(config('input').goal, /total\(20, 4, 5\)/)
  const custom = template('codex-ollama', {
    dir: 'C:/app',
    goal: 'custom',
    files: ['sum.mjs'],
    tests: ['sum.test.mjs'],
  })
  assert.doesNotMatch(JSON.stringify(custom), /total\.mjs|total\.test\.mjs|total\(20/)
  const before = copy(g)
  const report = connectionReport({
    graph: g,
    profiles: [
      { provider: 'ollama', available: true, models: ['non-matching'] },
      { provider: 'codex', available: false, reasons: ['CODEX_CHATGPT_LOGIN_REQUIRED'] },
    ],
  })
  assert.match(report, /설정 확인이 필요한 노드 · 4개/)
  assert.match(report, /CODEX_CHATGPT_LOGIN_REQUIRED/)
  assert.match(report, /UNSUPPORTED_MODEL/)
  assert.deepEqual(g, before)
})
test('reversing scope restores review targets and post-check choices only on an untouched projection', () => {
  const g = draft('five-providers')
  find(g, 'apply').config.postTest = false
  const previous = copy(g)
  changeScope(g, 'proposal_only')
  assert.equal(g.edges.filter((l) => l.from === 'check.candidate').length, 2)
  const altered = copy(g)
  find(altered, 'plan').config.model = 'edited'
  changeScope(altered, 'applicable', previous)
  assert.equal(find(altered, 'plan').config.model, 'edited')
  assert.equal(altered.edges.filter((l) => l.from === 'check.candidate').length, 2)
  changeScope(g, 'applicable', previous)
  assert.deepEqual(g, previous)
})
test('V20 · connection checks do not start unrelated CLI processes or unassigned local servers', async () => {
  const requests = []
  const ask = async (path, body) => {
    assert.equal(path, '/providers/probe')
    assert.deepEqual(Object.keys(body).sort(), ['localOnly', 'provider'])
    requests.push(body.provider)
    return { profiles: [{ provider: body.provider }, { provider: 'openai-api' }] }
  }
  const g = draft('four-providers')
  const rows = await probeAssignments(g, ask)
  assert.deepEqual(requests, ['codex', 'claude', 'gemini', 'ollama'])
  assert.deepEqual(
    rows.map((p) => p.provider),
    requests,
  )
  assert.match(connectionReport({ graph: g, profiles: rows }), /data-cv="probe-all"/)
  requests.length = 0
  await probeAssignments(draft('codex-ollama'), ask)
  assert.deepEqual(requests, ['codex', 'ollama'])
  requests.length = 0
  await probeAssignments(draft('three-providers'), ask)
  assert.deepEqual(requests, ['codex', 'claude', 'ollama'])
  requests.length = 0
  g.localOnly = true
  await probeAssignments(g, ask)
  assert.deepEqual(requests, ['ollama'])
  requests.length = 0
  await probeAssignments(g, ask, true)
  assert.deepEqual(requests, ['ollama', 'lmstudio', 'isolated'])
})
test('V20 · three-provider template assigns a separate required Codex review without invoking Gemini CLI or LM Studio', () => {
  const g = draft('three-providers')
  assert.deepEqual(template(undefined, { dir: 'C:/work' }), g)
  assert.equal(Object.keys(presets)[0], 'three-providers')
  const config = (id) => find(g, id).config
  assert.match(templates(), /data-key="three-providers"/)
  assert.equal(g.name, '세 AI 협업')
  assert.equal(g.timeoutSec, 480)
  assert.doesNotMatch(JSON.stringify(g), /gemini|lmstudio|openai-api/i)
  assert.deepEqual(analyze(g).errors, [])
  assert.deepEqual(
    g.nodes
      .filter((n) => n.kind === 'Agent')
      .map((n) => [n.id, n.config.provider, n.config.role, n.config.model]),
    [
      ['plan', 'ollama', 'plan', 'gemma4:12b'],
      ['fix', 'codex', 'code', undefined],
      ['spec', 'claude', 'test', undefined],
      ['review', 'codex', 'review', undefined],
    ],
  )
  const a = analyze(g)
  assert.equal(a.allowed, true, JSON.stringify(a.errors))
  assert.equal(a.calls, 4)
  assert.deepEqual(a.layers, [
    ['input', 'workspace'],
    ['plan'],
    ['fix'],
    ['spec'],
    ['check'],
    ['review'],
    ['approval'],
    ['apply'],
  ])
  const wired = (from, to) => g.edges.some((e) => e.from === from && e.to === to)
  assert.ok(wired('fix.patch', 'spec.reference'))
  assert.ok(wired('check.final', 'review.target'))
  assert.ok(wired('review.findings', 'approval.reviews'))
  assert.ok(config('check').requireTest && config('review').required && config('apply').postTest)
  config('plan').model = 'saved-custom-model'
  const previous = copy(g)
  changeScope(g, 'proposal_only')
  assert.equal(analyze(g).allowed, true)
  assert.ok(wired('check.candidate', 'review.target'))
  changeScope(g, 'applicable', previous)
  assert.deepEqual(g, previous)
  g.edges = g.edges.filter((e) => e.from !== 'review.findings')
  assert.ok(analyze(g).errors.some((e) => e.code === 'UNBOUND_REVIEW'))
})
test('V20 · Gemma collaboration draft uses only Ollama and proposals, independent of device sharing', async () => {
  const g = draft('gemma-team')
  assert.equal(g.name, 'Gemma 로컬 협업')
  assert.equal(g.scope, 'proposal_only')
  assert.equal(g.localOnly, false)
  assert.deepEqual(analyze(g).errors, [])
  assert.deepEqual(analyze(g).layers, [
    ['input', 'workspace'],
    ['plan'],
    ['fix'],
    ['spec'],
    ['check'],
    ['review'],
  ])
  assert.ok(g.edges.some((x) => x.from === 'check.candidate' && x.to === 'review.target'))
  for (const n of g.nodes.filter((n) => n.kind === 'Agent')) {
    assert.equal(n.config.provider, 'ollama')
    assert.equal(n.config.model, 'gemma4:12b')
  }
  const calls = []
  await probeAssignments(g, async (_, req) => {
    calls.push(req.provider)
    return { profiles: [] }
  })
  assert.deepEqual(calls, ['ollama'])
  const next = insert(copy(g), 'Agent', { x: 0, y: 0 })
  assert.equal(next.config.provider, 'ollama')
  assert.equal(next.config.model, 'gemma4:12b')
  g.localOnly = true
  assert.deepEqual(analyze(g).errors, [])
  const extra = insert(g, 'Agent', { x: 0, y: 0 })
  assert.equal(extra.config.model, 'gemma4:12b')
})
test('Gemini eligibility notice stays attached to the two templates assigning Gemini CLI', () => {
  for (const [key, [, note]] of Object.entries(presets)) {
    const usesGemini = draft(key).nodes.some((n) => n.config.provider === 'gemini')
    assert.equal(note.includes('개인 Google 로그인 지원이 종료'), usesGemini, key)
    assert.equal(note.includes('조직 계정의 사용 자격'), usesGemini, key)
  }
})
test('V20 · four-provider draft keeps one local model choice, a serial patch reference and a required final review', () => {
  const g = draft('four-providers')
  const config = (id) => find(g, id).config
  assert.match(templates(), /data-key="four-providers"/)
  assert.equal(g.name, '네 AI 협업')
  assert.deepEqual(
    analyze(g).errors.map((x) => [x.node, x.code]),
    [['plan', 'MODEL_REQUIRED']],
  )
  const ids = ['plan', 'fix', 'spec', 'review']
  assert.deepEqual(
    g.nodes.filter((n) => n.kind === 'Agent').map((n) => n.id),
    ids,
  )
  assert.deepEqual(
    ids.map((id) => [config(id).provider, config(id).role, config(id).model]),
    [
      ['ollama', 'plan', ''],
      ['codex', 'code', undefined],
      ['claude', 'test', undefined],
      ['gemini', 'review', undefined],
    ],
  )
  assert.doesNotMatch(JSON.stringify(g), /lmstudio|openai-api/i)
  config('plan').model = 'local-model'
  const a = analyze(g)
  assert.equal(a.allowed, true, JSON.stringify(a.errors))
  assert.equal(a.calls, 4)
  assert.deepEqual(a.layers, [
    ['input', 'workspace'],
    ['plan'],
    ['fix'],
    ['spec'],
    ['check'],
    ['review'],
    ['approval'],
    ['apply'],
  ])
  assert.ok(ids.every((id) => config(id).required))
  assert.ok(config('check').requireTest && config('apply').postTest)
  const wired = (from, to) => g.edges.some((e) => e.from === from && e.to === to)
  assert.ok(wired('fix.patch', 'spec.reference'))
  assert.ok(wired('check.final', 'review.target'))
  assert.ok(wired('review.findings', 'approval.reviews'))
  assert.ok(wired('approval.approval', 'apply.approval'))
  const before = copy(g)
  const report = connectionReport({
    graph: g,
    profiles: [
      { provider: 'ollama', available: true, models: ['local-model'] },
      { provider: 'codex', available: true, models: [] },
      { provider: 'claude', available: false, reasons: ['CLAUDE_LOGIN_REQUIRED'] },
      { provider: 'gemini', available: false, reasons: ['GEMINI_LOGIN_REQUIRED'] },
    ],
  })
  assert.match(report, /설정 확인이 필요한 노드 · 2개/)
  assert.match(report, /CLAUDE_LOGIN_REQUIRED/)
  assert.match(report, /GEMINI_LOGIN_REQUIRED/)
  assert.match(report, /자동화 범위/)
  assert.deepEqual(g, before)
  changeScope(g, 'proposal_only')
  assert.equal(analyze(g).allowed, true)
  assert.ok(wired('check.candidate', 'review.target') && wired('fix.patch', 'spec.reference'))
  assert.ok(!g.nodes.some((n) => ['Apply', 'Approval'].includes(n.kind)))
  changeScope(g, 'applicable', before)
  assert.deepEqual(g, before)
  g.edges = g.edges.filter((e) => e.from !== 'review.findings')
  assert.ok(analyze(g).errors.some((e) => e.code === 'UNBOUND_REVIEW'))
})
test('five-provider workflow requires two selected local models and two reviews of the same final files', () => {
  const g = draft('five-providers')
  assert.match(templates(), /data-key="five-providers"/)
  assert.deepEqual(
    analyze(g).errors.map((x) => [x.node, x.code]),
    [
      ['plan', 'MODEL_REQUIRED'],
      ['coverage', 'MODEL_REQUIRED'],
    ],
  )
  const config = (id) => find(g, id).config
  config('plan').model = 'qwen2.5-coder:7b'
  config('coverage').model = 'custom/local-reviewer'
  const a = analyze(g)
  assert.equal(a.allowed, true, JSON.stringify(a.errors))
  assert.equal(a.calls, 5)
  assert.deepEqual(a.layers, [
    ['input', 'workspace'],
    ['plan'],
    ['fix', 'spec'],
    ['check'],
    ['coverage', 'review'],
    ['approval'],
    ['apply'],
  ])
  const ids = ['plan', 'fix', 'spec', 'review', 'coverage']
  assert.deepEqual(
    ids.map((id) => config(id).provider),
    ['ollama', 'codex', 'claude', 'gemini', 'lmstudio'],
  )
  for (const id of ids) assert.equal(config(id).required, true)
  for (const id of ['review', 'coverage']) {
    assert.ok(g.edges.some((e) => e.from === 'check.final' && e.to === id + '.target'))
    assert.ok(g.edges.some((e) => e.from === id + '.findings' && e.to === 'approval.reviews'))
  }
  const view = preview(
    g,
    { ...a, roles: ids.map((id) => ({ id, ...config(id) })), baseHash: 'example' },
    state(g),
  )
  assert.equal(view.match(/리뷰 통과 필수/g)?.length, 2)
  assert.match(view, /적용 후 검사 기본값/)
  assert.ok(config('apply').postTest)
  assert.deepEqual(
    analyze({ ...g, localOnly: true })
      .errors.filter((e) => e.code === 'LOCAL_ONLY_REQUIRED')
      .map((x) => x.node),
    ['fix', 'spec', 'review'],
  )
  g.edges = g.edges.filter((e) => e.from !== 'coverage.findings')
  assert.ok(analyze(g).errors.some((e) => e.code === 'UNBOUND_REVIEW'))
})
test('project-scoped selections do not follow a folder change and undo can restore the entire draft', () => {
  const g = draft()
  const config = find(g, 'fix').config
  config.skills = ['project-review']
  config.hooks = ['precheck']
  config.paths = ['total.mjs']
  const shared = insert(g, 'Settings', { x: 100, y: 320 })
  Object.assign(shared.config, {
    skills: ['calc'],
    hooks: ['guard'],
    memoryIds: ['record-a'],
    context: 'user prompt',
  })
  const original = copy(g)
  const ws = ofKind(g, 'Workspace')
  assert.equal(changeWorkspace(g, ws, ws.config.dir), false)
  assert.deepEqual(g, original)
  assert.equal(changeWorkspace(g, ws, 'D:/other'), true)
  assert.deepEqual(config.skills, [])
  assert.deepEqual(config.hooks, [])
  assert.deepEqual(shared.config, { skills: [], hooks: [], memoryIds: [], context: 'user prompt' })
  assert.deepEqual(config.paths, ['total.mjs'])
  assert.deepEqual(find(original, 'fix').config.skills, ['project-review'])
  removeNode(original, ws.id)
  assert.deepEqual(find(original, 'fix').config.skills, [])
  assert.deepEqual(find(original, shared.id).config.memoryIds, [])
  assert.equal(changeWorkspace(g, ws, 'D:/next'), false)
})
test('local-only model selector never advertises a cached or unverified model as ready', () => {
  const g = draft('local-to-review')
  const s = {
    ...state(g),
    selected: 'review',
    profiles: [
      {
        provider: 'ollama',
        available: true,
        models: ['approved', 'external'],
        verifiedModels: ['approved'],
        localOnlyVerified: true,
      },
    ],
  }
  const c = find(g, 'review').config
  c.model = 'stale'
  const unavailable = details(s)
  assert.match(unavailable, /value="stale" selected disabled/)
  assert.doesNotMatch(unavailable, /external|연결 가능/)
  assert.match(unavailable, /UNSUPPORTED_MODEL/)
  c.model = 'approved'
  assert.match(details(s), /연결 가능/)
  assert.match(details(s), /value="approved" selected/)
  s.profiles[0].lastReply = { model: 'hidden-model', localOnly: false }
  assert.doesNotMatch(connectionReport(s), /hidden-model|external/)
  s.profiles[0].available = false
  s.profiles[0].reasons = ['LOCAL_MODEL_UNVERIFIED']
  assert.doesNotMatch(details(s), /연결 가능/)
})
test('per-agent read-only limits are explicit on patch roles and automatic on planners and reviewers', () => {
  const g = draft()
  for (const id of ['plan', 'review']) {
    const html = details({ ...state(g), selected: id })
    assert.match(html, /항상 읽기 전용/)
    assert.doesNotMatch(html, /data-cvf="readOnly"/)
  }
  for (const id of ['fix', 'spec']) {
    const html = details({ ...state(g), selected: id })
    assert.match(html, /data-cvf="readOnly"/)
    assert.doesNotMatch(html, /data-cvf="readOnly"[^>]*checked/)
    assert.match(html, /data-cvf="paths"/)
    const before = copy(g)
    find(g, id).config.readOnly = true
    const locked = details({ ...state(g), selected: id })
    assert.match(locked, /data-cvf="readOnly"[^>]*checked/)
    assert.doesNotMatch(locked, /data-cvf="paths"/)
    assert.match(locked, /실행이 차단/)
    assert.match(changeSummary(before, g), /읽기 전용 제한/)
    assert.equal(analyze(g).allowed, false)
    delete find(g, id).config.readOnly
  }
  const roles = [
    { id: 'fix', writePaths: ['a.mjs'] },
    { id: 'plan', readOnly: ['b.mjs'] },
  ]
  const p = preview(g, { ...analyze(g), baseHash: 'abc', roles }, state(g))
  assert.match(p, /지정된 작업본에 변경안 작성/)
  assert.match(p, /읽기 전용 파일/)
})

function runState() {
  const g = draft()
  const s = state(g)
  const roles = Object.fromEntries(
    g.nodes
      .filter((n) => n.kind === 'Agent')
      .map((n) => [
        n.id,
        {
          ...n.config,
          id: n.id,
          nodeRole: n.config.role,
          state: 'completed',
          attemptId: 'try',
          summary: '<script>',
          patch: n.id === 'fix' ? 'authored <img>' : undefined,
        },
      ]),
  )
  const r = {
    id: 'example',
    state: 'waiting_approval',
    phase: 'approval',
    input: {
      expectedHash: 'base',
      graph: g,
      recipe: 'canvas',
      goal: 'example',
      dir: 'C:/work',
      files: ['a.mjs'],
      tests: [],
      base: 'current',
    },
    allowedActions: ['approve'],
    team: {
      roles,
      candidates: [{ id: 'combined', patch: 'combined <img>', state: 'passed' }],
      selected: 'combined',
      usage: { unknown: 0 },
      calls: 2,
      maxCalls: 4,
      waitMs: 0,
    },
    trace: [{ id: 'workspace.prepare', state: 'completed', at: 10, detail: '<script>' }],
    review: { changed: ['a.mjs'], reviewHash: 'hash', generation: 3,
      expiresAt: new Date(Date.now() + 60_000).toISOString() },
    stateVersion: 2,
  }
  return { ...s, run: r, role: 'fix', drafts: new Map(), detail: {}, diffMode: 'role', mode: 0 }
}
test('read-only traces, individual and integrated diffs, role selection and decision controls share a run', () => {
  const s = runState()
  assert.equal(activeCandidate(s).id, 'combined')
  assert.equal(nodeState(s.run, find(s.graph, 'approval')), 'waiting_approval')
  s.tab = 'trace'
  const trace = details(s)
  clean(trace)
  assert.match(trace, /workspace\.prepare/)
  assert.match(trace, /data-act="approve"/)
  assert.doesNotMatch(trace, /id="decision-card"/)
  for (const n of s.graph.nodes) {
    s.selected = n.id
    s.tab = 'node'
    const html = details(s)
    clean(html)
    assert.doesNotMatch(html, /data-cvf=|data-cv="remove"/)
    if (n.kind === 'Check') {
      assert.match(html, /authored/)
      assert.match(html, /combined/)
    }
  }
  s.tab = 'links'
  assert.doesNotMatch(details(s), /data-cv="disconnect"/)
  for (const mode of [0, 1, 2]) {
    const html = focus({ ...s, mode })
    clean(html)
    assert.match(html, /data-act="canvas-run"/)
    assert.doesNotMatch(html, /data-act="retry"/)
  }
  for (let tab = 0; tab < 6; tab++) clean(inspector({ ...s, tab }))
})

test('approval defaults reflect the Apply node and only show the hook permissions allowed by the daemon', async () => {
  const s = runState()
  let html
  const final = {
    ...s.run.review,
    state: 'waiting_approval',
    stateVersion: s.run.stateVersion,
    root: s.run.input.dir,
    patch: 'combined',
    existing: [],
  }
  const app = {
    dialog: (_, body) => {
      html = body
    },
    get: async () => final,
  }
  for (const stale of [{ state: 'running' }, { stateVersion: 1 }, { generation: 2 }, { reviewHash: 'old' }]) {
    await assert.rejects(
      runAction(s, { dataset: { act: 'approve' } }, { ...app, get: async () => ({ ...final, ...stale }) }),
      /STALE_APPROVAL/,
    )
    assert.equal(html, undefined)
  }
  for (const value of [true, false]) {
    ofKind(s.graph, 'Apply').config.postTest = value
    await runAction(s, { dataset: { act: 'approve' } }, app)
    assert.equal(html.includes('id="post-test" checked'), value)
    assert.doesNotMatch(html, /id="apply" checked/)
  }
  s.run.state = 'waiting_hook_approval'
  s.run.allowedActions = ['hooks', 'hook_decision']
  s.run.hookRequest = { id: 'hook', fingerprint: 'abc', expiresAt: new Date(Date.now() + 60_000).toISOString() }
  app.get = async () => ({ selected: [], canDisable: false, canTrust: false })
  await runAction(s, { dataset: { act: 'hooks' } }, app)
  assert.match(html, /value="" disabled selected/)
  assert.match(html, /value="allow_once"/)
  assert.match(html, /value="cancel"/)
  assert.doesNotMatch(html, /value="disable"|value="trust"/)
  app.get = async () => ({selected:[],canDisable:true,canTrust:true})
  await runAction(s, { dataset: { act:'hooks' } }, app)
  assert.match(html, /value="disable"/)
  assert.match(html, /value="trust"/)
  s.run.input.automation = true
  await runAction(s, { dataset: { act:'hooks' } }, app)
  assert.doesNotMatch(html, /value="trust"/)
})

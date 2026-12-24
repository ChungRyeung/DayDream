import test from 'node:test'
import assert from 'node:assert/strict'
import { template } from '../graph.js'
import { edgeMarkup, wireProcessing } from '../canvas-stage.js'
import {
  createOrchestration,
  flowModel,
  flowDiagram,
  timelineRow,
  availableTarget,
} from '../orchestration.js'

const now = Date.parse('2026-12-01T04:00:00Z')
const at = new Date(now - 400).toISOString()
function team(id = 'run-a') {
  const graph = template('three-providers', { dir: 'C:/work' })
  const roles = Object.fromEntries(
    graph.nodes
      .filter((n) => n.kind === 'Agent')
      .map((n) => [
        n.id,
        {
          id: n.id,
          nodeRole: n.config.role,
          provider: n.config.provider,
          model: n.config.model,
          state: 'queued',
        },
      ]),
  )
  return { id, input: { graph }, team: { roles }, state: 'running', trace: [] }
}
const event = (seq, from, to, kind = 'send') => ({
  seq,
  kind,
  from,
  to,
  role: to,
  at,
  text: '전달 내용',
  files: [],
})
const snapshot = (events = [], extra = {}) => ({
  runId: 'run-a',
  revision: events.length,
  active: true,
  controllable: true,
  editable: ['fix', 'spec', 'review'],
  waiting: [],
  paused: false,
  pending: {},
  events,
  ...extra,
})

test('the default assignment is static and contains no fabricated history', () => {
  const m = flowModel({})
  assert.equal(m.events.length, 0)
  assert.deepEqual(
    m.roles.map((r) => r.provider),
    ['ollama', 'codex', 'claude', 'codex'],
  )
  const html = flowDiagram(m)
  assert.match(html, /Gemma 4/)
  assert.match(html, /기본 배정/)
  assert.doesNotMatch(html, /orch-moving|실행 중|undefined|NaN/)
})

test('workflow fan-in, host checks and paused roles reflect recorded deliveries in dependency order', () => {
  const run = team()
  run.input.graph.nodes.reverse()
  run.team.roles.plan.state = 'completed'
  run.team.roles.fix.state = 'running'
  run.trace.push({ id: 'workspace', state: 'completed', at })
  const live = snapshot(
    [
      event(1, ['plan', 'workspace'], 'fix'),
      event(2, ['fix', 'spec'], 'check', 'check'),
      event(3, ['check'], 'review'),
    ],
    { waiting: ['spec'], paused: true },
  )
  const m = flowModel({ run, live, now })
  assert.deepEqual(
    m.roles.map((x) => x.id),
    ['plan', 'fix', 'spec', 'check', 'review'],
  )
  assert.equal(m.roles[2].state, 'held')
  assert.deepEqual(
    m.edges.map((x) => [x.start, x.end]),
    [
      [0, 1],
      [1, 3],
      [2, 3],
      [3, 4],
    ],
  )
  assert.equal(m.events.length, 4)
  assert.match(flowDiagram(m), /orch-moving/)
  assert.doesNotMatch(flowDiagram(flowModel({ run, live, now: now + 4000 })), /orch-moving/)
  assert.doesNotMatch(flowDiagram(flowModel({ run, live: { ...live, active: false }, now })), /orch-moving/)
  const filtered = flowModel({ run, live, now, filter: 'spec' })
  assert.deepEqual(
    filtered.events.map((x) => x.seq),
    [2],
  )
  assert.match(timelineRow(m, live.events[1]), /구현 \+ 테스트 → 검사/)
  assert.equal(availableTarget(m.roles, live.editable, 'test'), 'spec')
  assert.equal(availableTarget(m.roles, ['review', 'fix'], 'missing'), 'fix')
  assert.equal(availableTarget(m.roles, [], 'test'), undefined)
})

test('manual PTY activity stays separate from run events and never implies model execution', () => {
  const run = team()
  const live = snapshot([event(1, ['plan'], 'fix')])
  const sessions = [
    { role: 'code', provider: 'codex', state: 'running' },
    { role: 'test', provider: 'claude', state: 'exited' },
  ]
  const transfers = [event(2, ['test'], 'code', 'transfer'), event(3, ['user'], 'test', 'input')]
  const m = flowModel({ run, live, transfers, sessions, manual: true, now })
  assert.deepEqual(
    m.events.map((x) => x.kind),
    ['transfer', 'input'],
  )
  assert.deepEqual(
    m.roles.map((x) => x.state),
    ['unopened', 'open', 'exited', 'unopened'],
  )
  assert.deepEqual(
    m.edges.map((x) => [x.start, x.end]),
    [[2, 1]],
  )
  assert.doesNotMatch(flowDiagram(m), /실행 중/)
  assert.match(timelineRow(m, transfers[0]), /테스트 → 구현/)
  assert.match(timelineRow(m, transfers[1]), /나 → 테스트/)
  assert.deepEqual(
    flowModel({ run, live, transfers, sessions, now }).events.map((x) => x.kind),
    ['send'],
  )
})

test('diagram and expandable messages escape names, source, file paths, models and control characters', () => {
  const run = team()
  const bad = '<img src=x onerror="boom">\u202e'
  run.input.graph.nodes.find((x) => x.id === 'fix').label = bad
  const live = snapshot([{ ...event(1, [bad], 'fix'), text: bad, files: [bad], bytes: 2048, model: bad }])
  const m = flowModel({ run, live, now })
  const html = flowDiagram(m) + timelineRow(m, m.events[0])
  assert.match(html, /&lt;img/)
  assert.match(html, /2.0 KiB/)
  assert.match(html, /<details>/)
  assert.doesNotMatch(html, /<img|\u202e|undefined|NaN/)
})

test('canvas pulses require a produced input and a running consumer', () => {
  const run = team()
  const graph = run.input.graph
  const [from, to] = ['plan', 'fix'].map((id) => graph.nodes.find((n) => n.id === id))
  const roles = run.team.roles
  roles.fix.state = 'running'
  assert.equal(wireProcessing(run, from, to), false)
  roles.plan.state = 'completed'
  assert.equal(wireProcessing(run, from, to), true)
  assert.equal((edgeMarkup({ run, graph }).match(/class="cv-pulse"/g) || []).length, 1)
  roles.fix.state = 'completed'
  assert.doesNotMatch(edgeMarkup({ run, graph }), /cv-pulse/)
  roles.fix.state = 'running'
  for (const state of ['paused', 'waiting_approval', 'cancelled', 'applied']) {
    assert.equal(wireProcessing({ ...run, state }, from, to), false)
  }
})

// This fixture only covers the controller boundary. Polls are requested via
// run updates without relying on real provider, terminal or browser sessions.
function panel() {
  const elements = new Map()
  function node(id) {
    if (!elements.has(id))
      elements.set(id, {
        value: '',
        dataset: {},
        querySelector: sub => node(id+' '+sub),
        querySelectorAll: () => [],
        style: {},
        classList: { toggle() {} },
        listeners: {},
        addEventListener(k, f) {
          this.listeners[k] = f
        },
        setAttribute() {},
        replaceChildren() {},
        contains() {
          return false
        },
        focus() {},
        closest() {
          return this
        },
      })
    return elements.get(id)
  }
  const root = { querySelector: node, querySelectorAll: () => [], replaceChildren() {} }
  const click = (id) => node('.orch-pane').listeners.click({ target: node('[data-orch-' + id + ']') })
  return { node, root, click }
}
const flush = () => new Promise((resolve) => setImmediate(resolve))
test('a manual draft needs explicit submission, matches the queued role, and uses the latest revision', async (t) => {
  const { root, node, click } = panel()
  const calls = []
  const previous = globalThis.document
  globalThis.document = { hidden: true }
  let data = snapshot([], { revision: 18 })
  const controller = createOrchestration({
    root,
    get: async () => data,
    post: async (path, body) => {
      calls.push({ path, body })
      data = { ...data, revision: data.revision + 1, paused: body.action === 'pause' }
      return data
    },
    toast: assert.fail,
  })
  t.after(() => {
    controller.destroy()
    globalThis.document = previous
  })
  controller.update({ run: team() })
  await flush()
  assert.equal(controller.draft('test', 'a'.repeat(2049)), false)
  assert.equal(controller.draft('test', '회귀 테스트 추가'), true)
  assert.equal(controller.draft('test', '덮어쓰기'), false)
  assert.equal(node('select').value, 'spec')
  assert.equal(node('textarea').value, '회귀 테스트 추가')
  assert.deepEqual(calls, [])
  click('submit')
  await flush()
  assert.deepEqual(calls[0], {
    path: '/runs/run-a/live',
    body: { action: 'instruct', role: 'spec', revision: 18, text: '회귀 테스트 추가' },
  })
  assert.equal(node('textarea').value, '')
  click('pause')
  await flush()
  click('pause')
  await flush()
  assert.deepEqual(
    calls.slice(1).map((x) => x.body),
    [
      { action: 'pause', revision: 19 },
      { action: 'resume', revision: 20 },
    ],
  )
  data = snapshot([], { runId: 'run-b', editable: [], controllable: false })
  controller.update({ run: team('run-b') })
  await flush()
  assert.equal(controller.draft('code', 'test'), false)
})
test('the host diagram includes non-agent nodes, and a staged CLI does not animate an unsent handoff',()=>{
  const run=team()
  const graph=run.input.graph
  Object.assign(run.team.roles.fix,{attemptId:'now',state:'running'})
  run.team.roles.plan.state='completed'
  const live=snapshot([{...event(1,['plan'],'fix'),attempt:'old'}],
    {console:{turns:[{role:'fix',attempt:'now',interactive:true,placed:true}]}})
  const model=flowModel({run,live,allNodes:true})
  assert.deepEqual(model.roles.map(x=>x.id).sort(),graph.nodes.map(n=>n.id).sort())
  assert.doesNotMatch(edgeMarkup({run,graph,live}),/cv-pulse/)
  live.events.push({...event(2,['plan'],'fix'),attempt:'now'})
  assert.match(edgeMarkup({run,graph,live}),/cv-pulse/)
})

test('a role claimed mid-draft never redirects the text to another provider', async (t) => {
  const { root, node, click } = panel()
  const previous = globalThis.document
  globalThis.document = { hidden: true }
  let data = snapshot()
  const calls = []
  const controller = createOrchestration({
    root,
    get: async () => data,
    post: async (...args) => calls.push(args),
    toast: assert.fail,
  })
  t.after(() => {
    controller.destroy()
    globalThis.document = previous
  })
  controller.update({ run: team() })
  await flush()
  assert.equal(controller.draft('test', '테스트 담당 전용'), true)
  data = snapshot([], { revision: 1, editable: ['review'] })
  controller.update({ run: { ...team(), state: 'preparing' } })
  await flush()
  assert.equal(node('select').value, 'spec')
  assert.equal(node('textarea').value, '테스트 담당 전용')
  assert.equal(node('textarea').readOnly, true)
  click('submit')
  assert.equal(calls.length, 0)
  node('select').value = 'review'
  node('select').listeners.change()
  assert.equal(node('textarea').value, '')
  assert.equal(node('textarea').readOnly, false)
})

test('a stale command preserves the draft and shows a persistent warning after resync', async (t) => {
  const { root, node, click } = panel()
  const previous = globalThis.document
  globalThis.document = { hidden: true }
  let calls = 0
  const controller = createOrchestration({
    root,
    get: async () => snapshot([], { revision: calls, editable: ['spec'] }),
    post: async () => {
      calls++
      throw Error('STALE_LIVE_CONTROL')
    },
    toast: () => {},
  })
  t.after(() => {
    controller.destroy()
    globalThis.document = previous
  })
  controller.update({ run: team() })
  await flush()
  assert.equal(controller.draft('test', 'keep this'), true)
  click('submit')
  await flush()
  await flush()
  assert.equal(node('textarea').value, 'keep this')
  assert.equal(node('.orch-disconnected').hidden, false)
  assert.match(node('.orch-disconnected').textContent, /초안/)
  assert.equal(calls, 1)
})

test('an old run response cannot enable controls after the user switches runs', async (t) => {
  const { root } = panel()
  const old = Promise.withResolvers()
  const seen = []
  const previous = globalThis.document
  globalThis.document = { hidden: true }
  const controller = createOrchestration({
    root,
    get: (path) =>
      path.includes('run-a') ? old.promise : snapshot([], { runId: 'run-b', controllable: false }),
    post: assert.fail,
    toast: assert.fail,
    onEvents: (data) => seen.push(data.runId),
  })
  t.after(() => {
    controller.destroy()
    globalThis.document = previous
  })
  controller.update({ run: team() })
  controller.update({ run: team('run-b') })
  await flush()
  old.resolve(snapshot())
  await flush()
  assert.deepEqual(seen, ['run-b'])
  assert.equal(controller.draft('code', 'unexpected'), false)
})

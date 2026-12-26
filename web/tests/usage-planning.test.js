import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  calendarTotals,
  estimateRoles,
  exhaustion,
  modelPerformance,
  planningView,
  quotaSignals,
  usagePreview,
} from '../usage-planning.js'
import { rankModels } from '../model-advice.js'
const now = +new Date(2026, 11, 2, 12, 0),
  minute = 60_000
const row = (number, fields = {}) => ({
  role: 'fix',
  attempt: 'try' + number,
  kind: 'role',
  provider: 'codex',
  model: 'example',
  at: now - number * minute,
  endedAt: now - number * minute + 2000,
  runId: 'one',
  number,
  state: 'reported',
  input: 222,
  output: 45,
  ...fields,
})
const draft = {
  nodes: [
    { kind: 'Workspace', config: { dir: 'demo' } },
    { id: 'fix', kind: 'Agent', config: { role: 'code', provider: 'codex', model: 'example' } },
  ],
  costPlan: {
    rates: [
      {
        id: 'fix',
        provider: 'codex',
        model: 'example',
        input: 1000,
        output: 700,
        inputRate: 2000,
        outputRate: 4000,
      },
    ],
  },
}
const run = {
  id: 'one',
  input: { dir: 'DEMO' },
  team: {
    roles: {
      fix: {
        id: 'fix',
        attemptId: 'a',
        provider: 'codex',
        nodeRole: 'code',
        model: 'example',
        state: 'completed',
        usage: { input_tokens: 100, output_tokens: 300 },
      },
    },
  },
}

test('performance counts only classified team attempts and attributes each price once', () => {
  const [m] = modelPerformance([
    row(1, { outcome: 'completed', reportedUSD: 1.5, estimate: 1e9 }),
    row(2, { outcome: 'failed', estimate: 3e9 }),
    row(3, { kind: 'consult', reportedUSD: 1 }),
    row(4, { state: 'pending', endedAt: undefined }),
  ])
  assert.equal(m.calls, 4)
  assert.equal(m.timed, 3)
  assert.equal(m.duration, 2000)
  assert.equal(m.success, 0.5)
  assert.equal(m.possible, 4.5)
  assert.equal(m.covered, 3)
  assert.equal(m.cost, 5.5)
  assert.equal(modelPerformance([row(1, { provider: 'ollama', reportedUSD: 1 })])[0].possible, undefined)
  assert.equal(modelPerformance([row(1)])[0].avgCost, undefined)
})

test('fixed window ETA drops old or declining samples and records reset-first', () => {
  const window = { start: now - 120 * minute, reset: now + 180 * minute }
  const points = [
    { at: now - 10 * minute, value: 10 },
    { at: now, value: 40 },
  ]
  assert.equal(exhaustion({ ...window, points }, now).eta, now + 20 * minute)
  assert.deepEqual(exhaustion({ ...window, points }, now + 65 * minute), {})
  const estimate = (a, b) =>
    exhaustion(
      {
        ...window,
        points: [
          { ...points[0], value: a },
          { ...points[1], value: b },
        ],
      },
      now,
    )
  assert.ok(estimate(10, 11).within)
  assert.ok(estimate(90, 100).reached)
  assert.deepEqual(estimate(80, 30), {})
  const limits = (reset, percent) => [{ window: 300, reset, percent }]
  const signals = quotaSignals(
    [row(10, { limits: limits(now + 20 * minute, 20) })],
    { codex: { provider: 'codex', status: 'connected', at: now, limits: limits(window.reset, 95) } },
    now,
  )
  assert.equal(signals[0].pressure, true)
  assert.equal(signals[0].eta, undefined)
})
test('calendar windows use local Monday and month start even if the week spans two months', () => {
  const dated = (n, day, id) => row(n, { at: +new Date(2026, 11, day, 0), runId: id })
  const report = calendarTotals(
    [dated(1, 2, 'one'), dated(2, 1, 'one'), dated(3, 0, 'one'), dated(4, -1, 'one'), dated(5, 1, 'two')],
    now,
    [run],
  )
  const first = report.summary[0]
  assert.equal(first.day.calls, 1)
  assert.equal(first.week.calls, 3)
  assert.equal(first.month.calls, 2)
  assert.equal(report.summary[1].name, '폴더 기록 없음')
})
test('preflight estimates scope to compatible traces, ignore reuse and disclose unknowns', () => {
  const reuse = structuredClone(run)
  Object.assign(reuse.team.roles.fix, {
    sourceAttempt: 'a',
    attemptId: 'other',
    usage: { input_tokens: 500, output_tokens: 1500 },
  })
  const [estimate] = estimateRoles(draft, [run, reuse, run])
  assert.equal(estimate.samples, 1)
  assert.equal(estimate.tokens, 400)
  assert.equal(estimate.price, 0.0014)
  assert.equal(estimateRoles(draft, [])[0].tokens, 1700)
  assert.equal(estimateRoles({ nodes: draft.nodes }, [])[0].tokens, undefined)
  assert.equal(
    usagePreview(draft, [run], { roles: [{ id: 'fix' }], reuse: ['fix'] }, { skipped: new Set() }),
    '',
  )
  assert.match(usagePreview(draft, [run], { roles: [{ id: 'fix' }] }, { skipped: new Set() }), /400 토큰/)
})
test('account pressure only changes advice; no spent, paid, unavailable, unverified or bound alternatives', () => {
  const c = draft.nodes[1].config
  const profiles = ['codex', 'claude', 'ollama', 'lmstudio', 'openai-api'].map((provider) => ({
    provider,
    available: provider !== 'lmstudio',
    models: ['candidate'],
    localOnlyVerified: provider === 'ollama',
    verifiedModels: ['candidate'],
  }))
  const opts = {
    profiles,
    role: 'code',
    current: c,
    others: [],
    allowed: profiles.map((p) => p.provider),
    nodeId: 'fix',
    costPlan: draft.costPlan,
    signals: [
      { provider: 'codex', pressure: true, reached: true, observed: Date.now(), reset: Date.now() + minute },
    ],
  }
  const order = (o) => rankModels({ ...opts, ...o }).map((m) => m.provider)
  assert.deepEqual(order({}), ['ollama', 'claude'])
  assert.deepEqual(order({ priority: 'local' }), ['ollama'])
  assert.deepEqual(order({ localOnly: true }), ['ollama'])
  assert.deepEqual(order({ resourceBound: true }), [])
  assert.equal(c.provider, 'codex')
})
test('dashboard safely renders labels and enables only editable drafts', () => {
  const rows = [row(1, { model: '<img onerror=bad>' })]
  const render = (runId) =>
    planningView(
      rows,
      rows,
      { asOf: now },
      { runs: () => [run], canvas: () => ({ graph: draft, runId, profiles: [{}] }) },
      [],
    )
  assert.match(render(), /data-ud-advice="fix"/)
  assert.doesNotMatch(render(), /<img/)
  assert.doesNotMatch(render('one'), /data-ud-advice/)
})

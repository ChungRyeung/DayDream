import test from 'node:test'
import assert from 'node:assert/strict'
import { template } from '../graph.js'
import { ttyHeaders, ttyPicker } from '../tty-picker.js'

function modal(...ids) {
  return {
    querySelectorAll(selector) {
      assert.equal(selector, '.tty-picker [data-tty-role]:checked')
      return ids.map((ttyRole) => ({ dataset: { ttyRole } }))
    },
  }
}
const planFor = (graph) => ({
  roles: graph.nodes.filter((node) => node.kind === 'Agent').map((node) => ({ id: node.id, ...node.config })),
})
function team(roles) {
  return {
    body: { recipe: 'fix-and-test', team: { roles } },
    plan: { roles: Object.entries(roles).map(([id, role]) => ({ id, ...role })) },
  }
}
function rows(picker) {
  return [...picker.html.matchAll(/data-tty-role="([^"]+)"/g)].map((m) => m[1])
}

test('an interactive terminal cannot bypass a role output limit', () => {
  const { body, plan } = team({
    code: { provider: 'ollama', model: 'gemma4:12b', outputTokens: 512 },
    test: { provider: 'codex' },
  })
  assert.deepEqual(rows(ttyPicker('/runs', body, plan)), ['test'])
  assert.throws(() => ttyHeaders('/runs', body, ['code']))
})
test('team choices are opt-in and per submission; the journal payload is unchanged', () => {
  const { body, plan } = team({
    code: { provider: 'codex' },
    test: { provider: 'claude' },
    review: { provider: 'ollama', model: 'gemma4:12b' },
  })
  const before = JSON.stringify(body)
  const picker = ttyPicker('/runs', body, plan)
  assert.deepEqual(rows(picker), ['code', 'test', 'review'])
  assert.match(picker.html, /참여 CLI/)
  assert.match(picker.html, /Claude Code/)
  assert.match(picker.html, /15분/)
  assert.match(picker.html, /별도 승인/)
  assert.match(picker.html, /자동 검토/)
  assert.doesNotMatch(picker.html, /checked/)
  assert.deepEqual(ttyHeaders('/runs', body, picker.selected(modal('code', 'test'))), {
    'X-Canvas-Interactive': '["code","test"]',
  })
  assert.deepEqual(ttyHeaders('/runs', body, picker.selected(modal())), {})
  assert.deepEqual(ttyHeaders('/ui/outbox', body), {})
  assert.deepEqual(ttyHeaders('/runs', body), {})
  assert.equal(JSON.stringify(body), before)
})

test('canvas considers known branches, excluded recipients and partial replays', () => {
  const graph = template('branch')
  const plan = planFor(graph)
  const base = { graph, answers: { choice: '구현' } }
  const picker = ttyPicker('/flows/run', base, plan)
  assert.deepEqual(rows(picker), ['review'])
  assert.throws(() => picker.selected(modal('coverage')))
  assert.throws(() => ttyHeaders('/flows/run', base, ['coverage']))
  const graph2 = template('three-providers')
  const plan2 = planFor(graph2)
  plan2.roles.find((r) => r.id === 'review').reason = 'UNAVAILABLE'
  plan2.rerun = ['fix', 'review']
  plan2.reuse = ['plan']
  const p = ttyPicker('/flows/run', { graph: graph2 }, plan2)
  assert.deepEqual(rows(p), ['fix'])
  assert.throws(() => p.selected(modal('plan')))
  assert.deepEqual(ttyHeaders('/flows/run', { graph: graph2 }, p.selected(modal('fix'))), {
    'X-Canvas-Interactive': '["fix"]',
  })
})

test('single, automation, reply, bot, unrelated routes and other providers never receive participation headers', () => {
  const { body, plan } = team({
    test: { provider: 'claude' },
    code: { provider: 'codex' },
    other: { provider: 'gemini' },
    review: { provider: 'lmstudio' },
  })
  assert.deepEqual(rows(ttyPicker('/runs', body, plan)), ['test', 'code'])
  const graph = template('three-providers')
  for (const [path, input, role] of [
    ['/runs', { ...body, recipe: 'single' }, 'code'],
    ['/runs', { ...body, localOnly: true }, 'test'],
    ['/runs', { ...body, automation: {} }, 'code'],
    ['/runs', { ...body, botId: 'abc' }, 'code'],
    ['/runs', { ...body, localInference: true }, 'code'],
    ['/flows/run', { graph, reply: { role: 'fix' } }, 'fix'],
    ['/flows/plan', { graph }, 'fix'],
    ['/plan', body, 'code'],
    ['/runs/123/retry', body, 'code'],
    ['/ui/outbox', body, 'code'],
    ['/bots', body, 'code'],
  ]) {
    assert.equal(ttyPicker(path, input, input.graph ? planFor(input.graph) : plan).html, '')
    assert.throws(() => ttyHeaders(path, input, [role]))
  }
  assert.throws(() => ttyHeaders('/runs', body, ['review']))
  assert.throws(() => ttyHeaders('/runs', body, ['other']))
})

test('selection cannot add hidden, duplicated or malformed IDs; labels and model IDs are escaped', () => {
  const graph = template('three-providers')
  const f = graph.nodes.find((n) => n.id === 'fix')
  f.label = '<img src=x onerror=boom>'
  f.config.model = '</span><script>'
  const picker = ttyPicker('/flows/run', { graph }, planFor(graph))
  assert.match(picker.html, /&lt;img/)
  assert.match(picker.html, /&lt;script&gt;/)
  assert.doesNotMatch(picker.html, /<img|<script/)
  assert.throws(() => picker.selected(modal('fix', 'fix')))
  const maximum = 'A.x_1-' + 'y'.repeat(58)
  const roles = Object.fromEntries(
    [maximum, '', 'some id', '테스트', 'x'.repeat(65), 'x\r\ny', 'a"]', '/'].map((id) => [
      id,
      { provider: 'codex' },
    ]),
  )
  const { body, plan } = team(roles)
  assert.deepEqual(rows(ttyPicker('/runs', body, plan)), [maximum])
  assert.throws(() => ttyHeaders('/runs', body, ['x\r\ny']))
  const many = team(
    Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['x' + i, { provider: 'codex' }])),
  )
  assert.throws(
    () => ttyPicker('/runs', many.body, many.plan).selected(modal(...Object.keys(many.body.team.roles))),
    /32/,
  )
})

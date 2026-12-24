import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  kinds,
  ports,
  compatible,
  template,
  makeNode,
  validateShape,
  analyze,
  semantic,
  affected,
} from '../graph.js'
import { hashBody } from '../../shared/local.ts'

const build = (name = 'fix-and-test') => template(name, { dir: 'C:\\작업\\장바구니' })
const node = (g, id) => g.nodes.find((n) => n.id === id)
const input = (g, id) => g.edges.find((e) => e.to === id)
const hash = (g) => hashBody(semantic(g))
test('test roles bind one adapter by filename, without accepting project commands', () => {
  const g = build('plan-and-code')
  const settings = node(g, 'workspace').config
  for (const path of ['test_price.py', 'unit/price_test.py', 'price.vitest.test.ts', 'vitest/price.spec.js']) {
    settings.tests = [path]
    valid(g)
  }
  settings.tests = ['price.test.js', 'test_price.py']
  invalid(g, 'MIXED_TEST_RUNNERS')
  settings.tests = ['test_price.py']
  settings.files.push('test_other.py')
  invalid(g, 'TEST_ROLE_REQUIRED')
})
function valid(g) {
  const result = analyze(g)
  assert.equal(result.allowed, true, JSON.stringify(result.errors))
  assert.deepEqual(result.errors, [])
  return result
}
function invalid(g, code, id, port) {
  const result = analyze(g)
  assert.equal(result.allowed, false)
  assert.ok(
    result.errors.some((e) => e.code === code && (!id || e.node === id) && (!port || e.port === port)),
    JSON.stringify(result.errors),
  )
}
test('a draft is not a run, all four 3A examples use the same six typed node kinds', () => {
  const empty = template('empty')
  assert.ok(validateShape(empty))
  invalid(empty, 'AGENT_REQUIRED')
  assert.equal(kinds.length, 6)
  assert.deepEqual(new Set(build().nodes.map((n) => n.kind)), new Set(kinds))
  for (const [name, calls, workspaces, checks] of [
    ['fix-and-test', 4, 2, 1],
    ['plan-and-code', 3, 1, 1],
    ['best-of-n', 3, 2, 2],
    ['local-to-review', 3, 0, 0],
  ]) {
    const g = build(name)
    const info = valid(g)
    assert.deepEqual([info.calls, info.workspaces, info.checks], [calls, workspaces, checks])
    assert.deepEqual(valid(JSON.parse(JSON.stringify(g))), info)
    assert.equal(info.layers.flat().length, g.nodes.length)
  }
  const integrated = valid(build())
  const workflow = build()
  const review = build('local-to-review')
  assert.match(node(workflow, 'fix').config.instruction, /소스/)
  assert.match(node(workflow, 'spec').config.instruction, /회귀 테스트/)
  assert.notEqual(node(review, 'review').config.instruction, node(review, 'coverage').config.instruction)
  assert.ok(integrated.internal.some((s) => s.includes('workspace.prepare')))
  assert.ok(integrated.internal.some((s) => s.includes('workspace.integrate')))
  assert.ok(integrated.internal.some((s) => s.includes('check.node')))
  assert.ok(valid(build('best-of-n')).internal.some((s) => s.includes('host.plan')))
  const ordered = build('best-of-n'),
    prior = valid(ordered)
  ordered.nodes.reverse()
  ordered.edges.reverse()
  assert.deepEqual(valid(ordered), prior)
})
test('layout and order do not affect the plan, but material settings and dependency changes do', () => {
  const g = build(),
    copy = structuredClone(g)
  copy.name = 'duplicate'
  copy.nodes.reverse()
  copy.edges.reverse()
  for (const n of copy.nodes) {
    n.x += 65
    n.y -= 103
    n.label += ' (copy)'
    n.config = Object.fromEntries(Object.entries(n.config).reverse())
  }
  assert.equal(hash(g), hash(copy))
  assert.deepEqual(affected(g, copy), [])
  const edge = { from: 'fix.patch', to: 'spec.reference' }
  copy.edges.push(edge)
  assert.notEqual(hash(g), hash(copy))
  assert.deepEqual(affected(g, copy), ['apply', 'approval', 'check', 'review', 'spec'])
  assert.deepEqual(affected(copy, g), affected(g, copy))
  const stage = (graph, id) => valid(graph).layers.findIndex((level) => level.includes(id))
  assert.equal(stage(g, 'fix'), stage(g, 'spec'))
  assert.ok(stage(copy, 'fix') < stage(copy, 'spec'))
  const next = structuredClone(copy)
  node(next, 'fix').config.instruction = 'Refactor independently'
  assert.ok(affected(copy, next).includes('spec'))
  assert.doesNotThrow(() => affected({}, copy))
  assert.ok(affected(g, { ...g, maxParallel: 1 }).length === g.nodes.length)
})
test('ports distinguish final evidence, human approval and candidate checks', () => {
  const g = build(),
    p = (id) => ports(node(g, id))
  const wire = (outId, name, toId, port) =>
    compatible(
      p(outId).outputs.find((o) => o.name === name),
      p(toId).inputs.find((i) => i.name === port),
    )
  assert.equal(wire('check', 'finalChecks', 'apply', 'checks'), true)
  assert.equal(wire('check', 'checks', 'apply', 'checks'), false)
  assert.equal(wire('check', 'candidate', 'apply', 'final'), false)
  assert.equal(wire('review', 'findings', 'apply', 'approval'), false)
  assert.equal(wire('approval', 'approval', 'apply', 'approval'), true)
  assert.equal(wire('fix', 'patch', 'spec', 'reference'), true)
  assert.equal(wire('plan', 'plan', 'check', 'patches'), false)
  assert.equal(p('workspace').outputs[0].line, 'setting')
  assert.equal(p('approval').outputs[0].line, 'control')
  assert.equal(p('check').inputs[0].many, true)
  assert.equal(
    p('apply').inputs.every((p) => p.required && !p.many),
    true,
  )
  for (const target of [
    'approval.final',
    'approval.checks',
    'apply.final',
    'apply.checks',
    'apply.approval',
  ]) {
    const draft = build()
    draft.edges = draft.edges.filter((e) => e.to !== target)
    assert.ok(validateShape(draft))
    invalid(draft, 'MISSING_INPUT', ...target.split('.'))
  }
  input(g, 'apply.approval').from = 'review.findings'
  invalid(g, 'PORT_TYPE_MISMATCH', 'apply', 'approval')
  input(g, 'apply.approval').from = 'review.approval'
  invalid(g, 'UNKNOWN_OUTPUT', 'review', 'approval')
  input(g, 'apply.checks').from = 'check.checks'
  invalid(g, 'PORT_TYPE_MISMATCH', 'apply', 'checks')
  const second = build()
  second.nodes.push(makeNode('Check', 'other'))
  second.edges.push({ from: 'fix.patch', to: 'other.patches' })
  input(second, 'apply.checks').from = 'other.finalChecks'
  invalid(second, 'MULTIPLE_CHECK', 'other')
})
test('cycle, duplicate, dangling and conflicting data dependencies stop before dispatch', () => {
  const g = build()
  g.edges.push({ from: 'spec.patch', to: 'fix.reference' }, { from: 'fix.patch', to: 'spec.reference' })
  invalid(g, 'CYCLE')
  assert.doesNotThrow(() => affected(build(), g))
  g.edges.pop()
  g.edges.push({ from: 'input.request', to: 'fix.request' })
  invalid(g, 'MULTIPLE_SOURCES', 'fix', 'plan')
  g.edges.push({ from: 'input.request', to: 'fix.request' })
  invalid(g, 'DUPLICATE_EDGE', 'fix', 'request')
  g.edges.push({ from: 'input.request', to: 'review.target' })
  invalid(g, 'DUPLICATE_INPUT', 'review', 'target')
  g.edges.push({ from: 'input.request', to: 'review.condition' })
  invalid(g, 'UNKNOWN_INPUT', 'review', 'condition')
  const changed = build()
  node(changed, 'fix').config.role = 'plan'
  invalid(changed, 'UNKNOWN_OUTPUT', 'fix', 'patch')
  changed.nodes.push(makeNode('Agent', 'extra'))
  invalid(changed, 'UNBOUND_PATCH', 'extra', 'patch')
})
test('wiring is preserved while changing group mode; competition never mixes reference or losing evidence', () => {
  const compete = build('best-of-n')
  const integrated = structuredClone(compete)
  node(integrated, 'check').config.mode = 'integrate'
  assert.deepEqual(integrated.edges, compete.edges)
  assert.notEqual(hash(integrated), hash(compete))
  assert.equal(valid(compete).checks, 2)
  assert.equal(valid(integrated).checks, 1)
  node(integrated, 'check').config.requireTest = true
  invalid(integrated, 'TEST_AUTHOR_REQUIRED', 'check', 'patches')
  node(integrated, 'B').config.role = 'test'
  valid(integrated)
  node(compete, 'check').config.minSuccess = 3
  invalid(compete, 'INVALID_MINIMUM', 'check')
  node(compete, 'check').config.minSuccess = 2
  valid(compete)
  input(compete, 'review.target').from = 'A.patch'
  invalid(compete, 'CROSS_GROUP_PATCH', 'review', 'target')
  compete.edges.push({ from: 'A.patch', to: 'B.reference' })
  invalid(compete, 'CROSS_GROUP_PATCH', 'B', 'reference')
})
test('each review target is distinct and each reviewer is bound to the same gate', () => {
  const g = build()
  const targets = [
    'input.request',
    'plan.plan',
    'fix.patch',
    'spec.patch',
    'check.candidate',
    'check.checks',
    'check.final',
    'check.finalChecks',
  ]
  const versions = new Set()
  for (const from of targets) {
    const before = structuredClone(g)
    input(before, 'review.target').from = from
    versions.add(hash(before))
    valid(before)
  }
  assert.equal(versions.size, targets.length)
  for (const [i, from] of targets.entries()) {
    const id = 'review' + i
    g.nodes.push(makeNode('Agent', id, 0, 0, { role: 'review', required: i % 2 === 0 }))
    g.edges.push({ from, to: id + '.target' }, { from: id + '.findings', to: 'approval.reviews' })
  }
  assert.equal(valid(g).calls, 12)
  g.edges.push({ from: 'workspace.workspace', to: 'review1.workspace' })
  valid(g)
  g.edges.push({ from: 'workspace.workspace', to: 'review2.workspace' })
  invalid(g, 'REVIEW_SCOPE_MISMATCH', 'review2', 'workspace')
  g.edges = g.edges.filter((e) => e.from !== 'review4.findings')
  invalid(g, 'UNBOUND_REVIEW', 'review4', 'findings')
})
test('read-only request reviewers need an explicit edge to receive files and cannot issue patches', () => {
  const g = build('local-to-review')
  g.nodes = g.nodes.filter((n) => n.id !== 'plan')
  g.edges = [
    { from: 'input.request', to: 'review.target' },
    { from: 'input.request', to: 'coverage.target' },
  ]
  valid(g)
  const snapshot = hash(g)
  g.edges.push({ from: 'workspace.workspace', to: 'review.workspace' })
  valid(g)
  assert.notEqual(hash(g), snapshot)
  const conflict = structuredClone(g)
  node(conflict, 'workspace').config.files.push('Request.txt')
  invalid(conflict, 'REVIEW_SCOPE_INVALID', 'review', 'workspace')
  node(g, 'review').config.provider = 'claude'
  invalid(g, 'LOCAL_ONLY_REQUIRED', 'review', 'provider')
  g.localOnly = false
  node(g, 'review').config.role = 'code'
  invalid(g, 'READ_ONLY', 'review')
  const draft = build()
  draft.scope = 'proposal_only'
  invalid(draft, 'SCOPE_MISMATCH', 'apply')
  draft.nodes = draft.nodes.filter((n) => !['Approval', 'Apply'].includes(n.kind))
  draft.edges = draft.edges.filter((e) => !e.to.startsWith('approval.') && !e.to.startsWith('apply.'))
  invalid(draft, 'FINAL_REQUIRES_APPLY', 'check', 'final')
  input(draft, 'review.target').from = 'check.candidate'
  valid(draft)
})
test('unsupported capabilities, untrusted fields, role escalation and unsafe paths fail closed', () => {
  for (const [mutate, code] of [
    [(g) => (node(g, 'input').config.goal = '   '), 'GOAL_REQUIRED'],
    [(g) => (node(g, 'input').kind = 'UnknownScript'), 'UNSUPPORTED_NODE'],
    [(g) => (node(g, 'input').id = 'constructor'), 'NODE_SHAPE'],
    [(g) => (node(g, 'apply').config.approval = 'yes'), 'INVALID_CONFIG'],
    [(g) => (node(g, 'approval').config.result = 'approved'), 'INVALID_CONFIG'],
    [(g) => (node(g, 'check').config.command = 'ignored'), 'INVALID_CONFIG'],
    [(g) => (node(g, 'spec').config.hooks = Array(17).fill('item')), 'INVALID_CONFIG'],
    [(g) => (node(g, 'fix').config.paths = ['total.test.mjs']), 'OUT_OF_SCOPE'],
    [(g) => (node(g, 'spec').config.required = false), 'MANDATORY_ROLE'],
    [(g) => (node(g, 'review').config.paths = ['total.mjs']), 'OUT_OF_SCOPE'],
    [(g) => (node(g, 'review').config.model = '-invalid'), 'INVALID_MODEL'],
    [(g) => (node(g, 'fix').config.provider = 'manual'), 'INVALID_CONFIG'],
    [(g) => (node(g, 'plan').config.model = ''), 'MODEL_REQUIRED'],
    [(g) => (node(g, 'workspace').config.files = []), 'FILE_REQUIRED'],
    [(g) => (node(g, 'workspace').config.files = ['../app.ts']), 'UNSAFE_PATH'],
    [(g) => (node(g, 'workspace').config.files = ['.env.local']), 'UNSAFE_PATH'],
    [(g) => (node(g, 'workspace').config.tests = []), 'TEST_REQUIRED'],
    [(g) => (node(g, 'workspace').config.tests = ['test.cmd']), 'NODE_TEST_REQUIRED'],
    [(g) => (g.maxCalls = 3), 'BUDGET_EXHAUSTED'],
    [(g) => g.nodes.push(structuredClone(node(g, 'apply'))), 'DUPLICATE_NODE'],
    [(g) => (g.syntheticResult = true), 'GRAPH_SHAPE'],
  ]) {
    const g = build()
    mutate(g)
    invalid(g, code)
  }
  for (const value of [undefined, null, {}, [], 1, '', true, { nodes: [null] }]) {
    assert.equal(validateShape(value), false)
    invalid(value, 'GRAPH_SHAPE')
  }
})

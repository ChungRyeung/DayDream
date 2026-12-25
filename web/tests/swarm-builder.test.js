import test from 'node:test'
import assert from 'node:assert/strict'
import { affected, analyze, makeNode, template } from '../graph.js'
import { attachChild, reparent, swarmTemplate } from '../swarm-builder.js'

const defaults = { dir: 'C:/sample', files: ['src/a.mjs', 'src/b.mjs'], tests: ['a.test.mjs', 'b.test.mjs'] }
const get = (g, id) => g.nodes.find(n => n.id === id)
const source = (g, to) => g.edges.find(e => e.to === to)?.from
const valid = g => assert.deepEqual(analyze(g).errors, [])
const reject = (g, change, reason) => {
  const before = structuredClone(g)
  assert.throws(change, reason)
  assert.deepEqual(g, before)
}
const pin = (g, id) => {
  g.fragments = [{ name: '고정', id: '00000000-0000-4000-8000-000000000000', digest: '0'.repeat(64),
    version: 1, members: { embedded: id } }]
}

test('swarm templates split independent branches and keep the host check, final review and approval chain', () => {
  for (const nested of [false, true]) {
    const g = swarmTemplate(defaults, nested)
    valid(g)
    const { layers, calls } = analyze(g)
    assert.equal(calls, nested ? 6 : 4)
    assert.deepEqual(layers.at(-5), ['fix', 'spec'])
    assert.deepEqual(layers.slice(-4), [['check'], ['review'], ['approval'], ['apply']])
    assert.equal(get(g, 'plan').config.provider, 'gemini')
    for (const n of g.nodes.filter(n => n.kind === 'Agent')) assert.equal(n.config.model, undefined)
    assert.equal(get(g, 'plan').config.orchestrator, true)
    assert.equal(source(g, 'spec.reference'), undefined)
    for (const [id, provider] of [['fix', 'claude'], ['spec', 'codex']]) {
      assert.equal(get(g, id).config.provider, provider)
      const lead = nested ? id + 'Lead' : 'plan'
      assert.equal(source(g, id + '.plan'), lead + '.plan')
      if (nested) {
        assert.equal(get(g, lead).config.orchestrator, true)
        assert.equal(get(g, lead).config.provider, provider)
        assert.equal(source(g, lead + '.plan'), 'plan.plan')
      }
    }
    assert.equal(source(g, 'approval.reviews'), 'review.findings')
    assert.equal(source(g, 'apply.approval'), 'approval.approval')
  }
})

test('adding a writer splits only the selected files and copies neither permissions nor broader read scope', () => {
  const g = swarmTemplate(defaults)
  Object.assign(get(g, 'plan').config, { readPaths: defaults.files, sendPaths: ['src/b.mjs'], skills: ['private'] })
  const before = structuredClone(g)
  const id = attachChild(g, 'plan', {
    role: 'code', provider: 'ollama', model: 'gemma4:12b', paths: ['src\\b.mjs'], instruction: '경계 조건 추가',
  })
  valid(g)
  assert.ok(affected(before, g).includes('plan'))
  assert.equal(source(g, id + '.workspace'), 'workspace.workspace')
  assert.equal(source(g, id + '.plan'), 'plan.plan')
  assert.ok(g.edges.some(e => e.from === id + '.patch' && e.to === 'check.patches'))
  assert.deepEqual(get(g, 'fix').config.paths, ['src/a.mjs'])
  const child = get(g, id).config
  assert.equal(child.instruction, '경계 조건 추가')
  for (const field of ['readPaths', 'sendPaths', 'paths']) assert.deepEqual(child[field], ['src/b.mjs'])
  assert.deepEqual(child.skills, [])
  assert.deepEqual(child.hooks, [])
  reject(g, () => attachChild(g, 'plan', { role: 'code', provider: 'codex', paths: ['src/a.mjs'] }), /범위/)
})

test('nested insertion rewires only the selected child and reparenting preserves settings and explicit references', () => {
  const g = template('three-providers', defaults)
  const child = structuredClone(get(g, 'spec'))
  const id = attachChild(g, 'plan', { role: 'plan', provider: 'claude', childId: 'spec' })
  valid(g)
  assert.equal(get(g, 'plan').config.orchestrator, true)
  assert.equal(get(g, id).config.orchestrator, true)
  assert.equal(source(g, id + '.plan'), 'plan.plan')
  assert.equal(source(g, 'spec.plan'), id + '.plan')
  assert.equal(source(g, 'fix.plan'), 'plan.plan')
  assert.deepEqual(get(g, 'spec'), child)
  assert.equal(source(g, 'spec.reference'), 'fix.patch')
  reject(g, () => reparent(g, 'plan', id), /되돌아/)
  reject(g, () => reparent(g, id, id), /자기 자신/)
  reject(g, () => reparent(g, 'spec', ''), /마지막/)
  reparent(g, 'fix', id)
  reparent(g, 'spec', '')
  valid(g)
  assert.equal(source(g, 'spec.request'), 'input.request')
  assert.equal(source(g, 'spec.plan'), undefined)
  assert.equal(source(g, 'spec.reference'), 'fix.patch')
  reparent(g, 'spec', 'plan')
  assert.equal(source(g, 'spec.request'), undefined)
  assert.equal(source(g, 'spec.plan'), 'plan.plan')
  assert.deepEqual(get(g, 'spec'), child)
  valid(g)
})

test('attaching and reparenting fail atomically for pinned branches, mismatched file roles, policies and call budgets', () => {
  const g = swarmTemplate(defaults)
  const add = () => attachChild(g, 'plan', { role: 'test', provider: 'codex', paths: ['b.test.mjs'] })
  reject(g, () => attachChild(g, 'plan', { role: 'code', provider: 'claude', paths: ['b.test.mjs'] }), /범위/)
  reject(g, () => attachChild(g, 'plan', { role: 'plan', provider: 'claude', childId: 'review' }), /직속/)
  g.maxCalls = 4
  reject(g, add, /한도/)
  g.maxCalls = 12
  g.costPlan = { rates: [], limit: 5 }
  reject(g, add, /비용/)
  delete g.costPlan
  pin(g, 'spec')
  reject(g, add, /고정/)
  reject(g, () => reparent(g, 'spec', ''), /고정/)
  pin(g, 'plan')
  reject(g, add, /고정/)
  reject(g, () => reparent(g, 'fix', ''), /고정/)
  delete g.fragments
  const testId = add()
  assert.deepEqual(get(g, testId).config.paths, ['b.test.mjs'])
  assert.deepEqual(get(g, 'spec').config.paths, ['a.test.mjs'])
  valid(g)
})

test('local-only graphs do not gain remote calls; a broader upstream plan cannot widen a child delivery policy', () => {
  const g = swarmTemplate(defaults)
  g.localOnly = true
  for (const n of g.nodes) if (n.kind === 'Agent') Object.assign(n.config, { provider: 'ollama', model: 'gemma4:12b' })
  valid(g)
  reject(g, () => attachChild(g, 'plan', { role: 'plan', provider: 'gemini' }), /로컬 전용/)
  reject(g, () => attachChild(g, 'plan', { role: 'plan', provider: 'lmstudio' }), /모델/)
  reparent(g, 'spec', '')
  Object.assign(get(g, 'spec').config, { readPaths: defaults.tests, sendPaths: defaults.tests })
  valid(g)
  reject(g, () => reparent(g, 'spec', 'plan'), /범위/)
  const id = attachChild(g, 'plan', { role: 'plan', provider: 'ollama', model: 'gemma4:12b' })
  assert.equal(source(g, 'fix.plan'), id + '.plan')
  valid(g)
})

test('a new direct child cannot exceed eight, while inserting a subleader stays inside the limit', () => {
  const files = Array.from({ length: 8 }, (_, i) => 'src/' + i + '.mjs')
  const g = swarmTemplate({ ...defaults, files })
  get(g, 'fix').config.paths = [files[0]]
  for (let i = 1; i <= 6; i++) attachChild(g, 'plan', { role: 'code', provider: 'codex', paths: [files[i]] })
  valid(g)
  reject(g, () => attachChild(g, 'plan', { role: 'code', provider: 'claude', paths: [files[7]] }), /1~8/)
  const sub = attachChild(g, 'plan', { role: 'plan', provider: 'gemini', childId: 'fix' })
  const id = attachChild(g, sub, { role: 'code', provider: 'claude' })
  assert.deepEqual(get(g, id).config.paths, [files[7]])
  valid(g)
})

test('manual reparenting can activate an unbound plan without changing a recipient or other nodes', () => {
  const g = swarmTemplate(defaults)
  g.nodes.push(makeNode('Agent', 'other', 0, 0, { role: 'plan', provider: 'claude' }))
  g.edges.push({ from: 'input.request', to: 'other.request' }, { from: 'workspace.workspace', to: 'other.workspace' })
  const fix = structuredClone(get(g, 'fix'))
  reparent(g, 'fix', 'other')
  assert.deepEqual(get(g, 'fix'), fix)
  assert.equal(get(g, 'other').config.orchestrator, true)
  assert.equal(source(g, 'fix.plan'), 'other.plan')
  valid(g)
})

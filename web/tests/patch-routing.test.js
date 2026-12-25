import test from 'node:test'
import assert from 'node:assert/strict'
import { template, analyze, affected, semantic, patchReferences } from '../graph.js'
import { connect } from '../canvas-model.js'
import { distribute } from '../delegate.js'
import { splitRecipients, splitOptions, splitSummary, patchScope, routeSplit } from '../patch-routing.js'

function partition(wired = true) {
  const g = template('fix-and-test', {
    dir: 'C:/demo', files: ['cart.mjs', 'filter.mjs'], tests: ['cart.test.mjs'], goal: 'Extend the cart.',
  })
  if (wired) connect(g, 'fix.patch', 'spec.reference')
  return distribute(g, 'fix', [1, 2])
}

test('A file split keeps its original recipients until additional patches are explicitly selected', () => {
  const p = partition()
  const ids = p.roles.map(r => r.id)
  assert.deepEqual(patchReferences(p.graph, 'spec'), ['fix'])
  assert.deepEqual(splitRecipients(p)[0].sources.map(s => s.selected), [true, false])
  assert.match(splitSummary(p), /분담 1\/2/)
  const q = routeSplit(p, [{ id: 'spec', sources: ids }])
  assert.deepEqual(patchReferences(q.graph, 'spec'), ids)
  assert.match(splitSummary(q), /분담 2\/2/)
  assert.match(patchScope(q.graph, 'spec'), /64 KiB/)
  assert.ok(affected(p.graph, q.graph).includes('spec'))
  assert.equal(affected(p.graph, q.graph).includes('fix'), false)
  assert.deepEqual(patchReferences(p.graph, 'spec'), ['fix'])
  const reversed = routeSplit(p, [{ id: 'spec', sources: [...ids].reverse() }])
  assert.deepEqual(semantic(q.graph), semantic(reversed.graph))
  assert.deepEqual(patchReferences(reversed.graph, 'spec'), ids)
  const independent = routeSplit(q, [{ id: 'spec', sources: [] }])
  assert.deepEqual(patchReferences(independent.graph, 'spec'), [])
  assert.match(patchScope(independent.graph, 'spec'), /독립 작성/)
  assert.deepEqual(patchReferences(partition(false).graph, 'spec'), [])
})

test('Multi-reference routing retains recipient boundaries and rejects stale picks, duplicates and cycles', () => {
  const p = partition()
  const second = p.roles[1].id
  const spec = p.graph.nodes.find(n => n.id === 'spec')
  spec.label = '<script>invalid</script>'
  spec.config.sendPaths = ['cart.mjs', 'cart.test.mjs']
  assert.equal(splitRecipients(p)[0].sources[1].blocked, true)
  assert.doesNotMatch(splitOptions(p), /<script>/)
  assert.match(splitOptions(p), /disabled/)
  assert.throws(() => routeSplit(p, [{ id:'spec', sources:[second] }]), /허용되지/)
  assert.throws(() => routeSplit(p, [{ id:'spec', sources:['fix','fix'] }]))
  assert.throws(() => routeSplit(p, [{ id:'review', sources:[second] }]))
  assert.throws(() => routeSplit(p, [{ id:'spec', sources:['unknown'] }]))
  const g = p.graph
  connect(g, second + '.patch', 'spec.reference')
  assert.ok(analyze(g).errors.some(e => e.code === 'OUT_OF_SCOPE'))
  assert.throws(() => connect(g, 'spec.patch', second + '.reference'), /순환/)
  g.edges.push({from:second+'.patch',to:'spec.reference'})
  assert.ok(analyze(g).errors.some(e => e.code === 'DUPLICATE_EDGE'))
})

test('Patch evidence is tied to the submitted attempt and hidden after recycling or reuse', () => {
  const { graph } = partition()
  const role = { attemptId:'new', referenceDelivery:{attempt:'old',sources:[{
    id:'fix',attempt:'sender-ID',hash:'0123456789abc',bytes:350,
  }]}}
  const run = {team:{roles:{spec:role}}}
  const html = () => patchScope(graph, 'spec', run)
  assert.doesNotMatch(html(), /sender-ID/)
  role.attemptId = 'old'
  assert.match(html(), /sender-ID/)
  role.sourceAttempt = 'old'
  assert.doesNotMatch(html(), /sender-ID/)
  assert.match(html(), /재사용/)
})

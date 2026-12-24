import test from 'node:test'
import assert from 'node:assert/strict'
import { draftGraph } from '../draft-graph.js'
import { fresh, normalize } from '../launch.js'
import { analyze,validateShape } from '../graph.js'

for(const recipe of ['single','fix-and-test','plan-and-code','best-of-n','local-to-review']){
  test('copy focus draft without permissions · '+recipe,()=>{
    const d={...fresh(),recipe,goal:'한 글자 수정',dir:'C:/sample',files:'total.mjs',tests:'total.test.mjs',allowSend:true}
    normalize(d)
    const graph=draftGraph(d)
    const workspace=graph.nodes.find(n=>n.id==='workspace')
    assert.equal(workspace.config.dir,d.dir)
    assert.deepEqual(workspace.config.files,['total.mjs'])
    assert.equal(graph.nodes.find(n=>n.id==='input').config.goal,d.goal)
    assert.equal(graph.scope,recipe==='local-to-review'?'read_only':'proposal_only')
    assert.equal(graph.allowSend,undefined)
    assert.equal(validateShape(graph),true)
    assert.deepEqual(analyze(graph).errors,[])
  })
}
test('optional plan and file restrictions survive a draft transfer',()=>{
  const d={...fresh(),goal:'review',dir:'C:/sample',files:'one.js',tests:'one.test.js'}
  normalize(d)
  d.roles.plan.active=false
  Object.assign(d.roles.code,{sendPaths:'one.js',skills:'doc',hooks:'tests'})
  d.roles.coverage.active=true
  const graph=draftGraph(d)
  assert.ok(graph.nodes.some(n=>n.id==='coverage'))
  assert.ok(!graph.nodes.some(n=>n.id==='plan'))
  assert.ok(graph.edges.some(e=>e.to==='fix.request' && e.from==='input.request'))
  const c=graph.nodes.find(n=>n.id==='fix').config
  assert.deepEqual(c.sendPaths,['one.js'])
  assert.deepEqual(c.hooks,['tests'])
  assert.deepEqual(c.skills,['doc'])
  assert.equal(c.modelMode,'replace')
})

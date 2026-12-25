import {test} from 'node:test'
import assert from 'node:assert/strict'
import {analyze,affected} from '../graph.js'
import {swarmTemplate} from '../swarm-builder.js'
import {manualBrief,applyBrief,swarmControls} from '../swarm-controls.js'
const example=()=>swarmTemplate({dir:'C:/work'})
test('manual owner handoff removes the Gemini call and scopes one note to each selected worker',()=>{
  const g=example(),lead=g.nodes.find(n=>n.id==='plan')
  assert.match(swarmControls(g,lead),/swarm-manual/)
  assert.match(manualBrief(g,'plan'),/분담표/)
  applyBrief(g,'plan',JSON.stringify({fix:'fix data',spec:'test data'}))
  assert.equal(analyze(g).allowed,true)
  assert.ok(g.nodes.every(n=>n.config.provider!=='gemini'))
  const role=id=>g.nodes.find(n=>n.id===id).config.instruction
  assert.match(role('fix'),/fix data/)
  assert.doesNotMatch(role('fix'),/test data/)
  assert.match(role('spec'),/test data/)
  assert.doesNotMatch(role('spec'),/fix data/)
})
test('manual handoff cannot add targets, omit workers or replace a key',()=>{
  const g=example(),initial=structuredClone(g)
  for(const input of ['{"fix":"only"}','{"fix":"x","fix":"y","spec":"z"}',
    '{"fix":"x","spec":"y","other":"z"}','{"fix":"x","spec":"\\n"}','[]']){
    assert.throws(()=>applyBrief(g,'plan',input))
    assert.deepEqual(g,initial)
  }
})
test('orchestrator edges are bounded and editing child assignments invalidates the lead',()=>{
  const g=example(),after=structuredClone(g)
  after.nodes.find(n=>n.id==='fix').config.paths=['file.mjs']
  assert.ok(affected(g,after).includes('plan'))
  g.edges.push({from:'plan.plan',to:'review.target'})
  assert.ok(analyze(g).errors.some(e=>e.code==='SWARM_INVALID_TARGETS'))
})

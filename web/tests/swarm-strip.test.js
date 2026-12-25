import test from 'node:test'
import assert from 'node:assert/strict'
import { makeNode, template } from '../graph.js'
import { swarmTemplate } from '../swarm-builder.js'
import { swarmStrip } from '../swarm-strip.js'

const ids = html => Array.from(html.matchAll(/data-swarm-select="([^"]+)"/g), m => m[1])
const agent = (id, role, provider = 'codex', orchestrator = false) =>
  makeNode('Agent', id, 0, 0, { role, provider, ...(orchestrator ? { orchestrator } : {}) })
const assign = (from, to) => ({ from: from + '.plan', to: to + '.plan' })
const nested = {
  nodes: [agent('boss', 'plan', 'gemini', true), agent('lead', 'plan', 'claude', true),
    agent('author', 'code'), agent('qa', 'test', 'ollama'), agent('solo', 'review', 'lmstudio')],
  edges: [assign('boss', 'lead'), assign('lead', 'author'), assign('lead', 'qa')],
}

test('empty drafts have no invented agents, and real plans use two tiers with an expandable count', () => {
  assert.equal(swarmStrip(), '')
  assert.equal(swarmStrip({ graph: template('empty') }), '')
  const snapshot = structuredClone(nested)
  const overview = swarmStrip({ graph: nested, selected: 'qa', compact: true })
  assert.deepEqual(ids(overview), ['boss', 'lead', 'solo'])
  assert.match(overview, /swarm-strip swarm-compact/)
  assert.match(overview, /data-swarm-expand="lead"[^>]*>\+2</)
  assert.match(overview, /data-swarm-fold="boss"[^>]*>−3</)
  assert.match(overview, /swarm-contains/)
  assert.equal(overview.match(/class="swarm-crown"/g).length, 2)
  assert.match(overview, /배정 ← boss/)
  const full = swarmStrip({ graph: nested, selected: 'qa', expanded: true })
  assert.deepEqual(ids(full), ['boss', 'lead', 'author', 'qa', 'solo'])
  assert.match(full, /data-swarm-select="qa"[^>]*aria-pressed="true"/)
  assert.match(full, /#qa · 테스트 · 초안/)
  assert.match(full, /swarm-mark-Co/)
  assert.match(full, /swarm-mark-Cl/)
  assert.match(full, /swarm-mark-Ol/)
  assert.match(full, /swarm-mark-LM/)
  assert.match(full, /swarm-mark-Ge/)
  const folded = swarmStrip({ graph: nested, expanded: true, collapsed: new Set(['boss']) })
  assert.deepEqual(ids(folded), ['boss', 'solo'])
  assert.match(folded, /data-swarm-fold="boss"[^>]*aria-expanded="false"[^>]*>\+3</)
  assert.deepEqual(ids(swarmStrip({ graph: nested, expanded: true, collapsed: ['lead'] })), ['boss', 'lead', 'solo'])
  assert.deepEqual(nested, snapshot)
})

test('real dependencies use the correct ports, keep multiple sources and do not imply delegated ownership', () => {
  const html = swarmStrip({ graph: template('three-providers'), expanded: true })
  assert.deepEqual(ids(html), ['plan', 'fix', 'spec', 'review'])
  assert.match(html, /계획 ← plan · 참고 ← fix/)
  assert.match(html, /검사 ← fix, spec/)
  assert.doesNotMatch(html, /배정 ←|swarm-crown/)
  const merged = swarmStrip({ graph: template('merge-reviews'), expanded: true })
  assert.match(merged, /병합 ← review, coverage/)
  assert.equal(ids(merged).filter(id => id === 'digest').length, 1)
  const review = swarmStrip({ graph: template('local-to-review') })
  assert.match(review, /swarm-via/)
  assert.match(review, /검토 대상 ← plan/)
  assert.doesNotMatch(review, /배정 ←/)
})

test('the Gemini templates use actual assigned roles and keep the combined reviewer independent', () => {
  for (const deep of [false, true]) {
    const graph = swarmTemplate({}, deep)
    const html = swarmStrip({ graph, expanded: true })
    assert.equal(ids(html).length, graph.nodes.filter(n => n.kind === 'Agent').length)
    assert.equal(html.match(/class="swarm-crown"/g).length, deep ? 3 : 1)
    for (const id of ['fix', 'spec']) {
      const parent = deep ? id + 'Lead' : 'plan'
      assert.ok(html.includes('배정 ← ' + parent))
    }
    const short = swarmStrip({ graph, collapsed: ['plan'] })
    assert.deepEqual(ids(short), ['plan', 'review'])
    assert.match(short, /검사 ← fix, spec/)
  }
})

test('cycles, multiple direct plans and repeated inputs never duplicate or discard an agent', () => {
  const nodes = [agent('a', 'plan'), agent('b', 'plan'), agent('c', 'test')]
  const edges = [assign('a', 'b'), assign('b', 'a'), assign('a', 'c'), assign('b', 'c'), assign('a', 'c')]
  const html = swarmStrip({ graph: { nodes, edges }, expanded: true })
  assert.deepEqual(ids(html), ['a', 'b', 'c'])
  assert.match(html, /순환 연결/)
  assert.match(html, /계획 ← a, b/)
  assert.doesNotMatch(html, /swarm-children/)
  const loop = swarmStrip({ graph: { nodes, edges: [assign('a', 'a')] } })
  assert.deepEqual(ids(loop), ['a', 'b', 'c'])
})

test('run state, selected role, model and waiting signals track only the matching workflow', () => {
  const run = { id: 'private-run', input: { graph: nested }, team: { roles: {
    boss: { state: 'completed', sourceAttempt: 'private-source' },
    lead: { state: 'running', provider: 'claude', actualModel: 'claude-verified' },
    author: { state: 'failed' }, qa: { state: 'queued' }, solo: { state: 'skipped' },
  } } }
  const html = swarmStrip({ run, selected: 'lead', expanded: true, live: { runId: 'other', waiting: ['lead'] } })
  for (const [id, state] of [['boss', 'done'], ['lead', 'running'], ['author', 'error'], ['qa', 'wait'], ['solo', 'skipped']])
    assert.ok(html.includes('data-swarm-select="' + id + '" class="swarm-member swarm-' + state + '"'))
  assert.match(html, /에이전트 5 · 실행 1 · 완료 1 · 확인 필요 1 · 대기 1 · 제외 1/)
  assert.match(html, /claude-verified · 실행 중/)
  assert.match(html, /재사용/)
  assert.doesNotMatch(html, /private-run|private-source/)
  const held = swarmStrip({ run, live: { runId: run.id, waiting: ['lead'] } })
  assert.match(held, /claude-verified · 배정 보류/)
  assert.deepEqual(ids(swarmStrip({ run: { team: run.team } })), Object.keys(run.team.roles))
  assert.doesNotMatch(swarmStrip({ run: { team: run.team } }), /swarm-children|배정 ←/)
})

test('only safe agent identities enter buttons, labels and model names do not leak credentials or markup', () => {
  const graph = structuredClone(nested)
  const key = 'sk-' + 'z'.repeat(25)
  graph.nodes[0].label = '<input autofocus> & "A"'
  graph.nodes[1].label = 'Bearer ' + key
  graph.nodes[2].config.model = key
  graph.nodes[3].config.instruction = 'PRIVATE_TASK'
  graph.nodes.push(agent(key, 'test'), agent('constructor', 'code'), agent('x" onclick="test', 'plan'))
  const html = swarmStrip({ graph, expanded: true, selected: key })
  assert.deepEqual(ids(html), ['boss', 'lead', 'author', 'qa', 'solo'])
  assert.match(html, /&lt;input autofocus&gt; &amp; &quot;A&quot;/)
  assert.doesNotMatch(html, /<input|PRIVATE_TASK|sk-zzz|onclick=|\sstyle=|constructor/)
})

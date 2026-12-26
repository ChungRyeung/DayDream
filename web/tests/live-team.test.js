import test from 'node:test'
import assert from 'node:assert/strict'
import { visibleProposal, proposalSummary, proposalPreview } from '../live-proposal.js'
import { intervention, handoffs } from '../live-layout.js'
import { swarmCost, swarmConflicts, roster, applyRoster } from '../swarm-health.js'
import { swarmStrip } from '../swarm-strip.js'
import { template } from '../graph.js'

const sample = JSON.stringify({
  summary: 'fix',
  question: '',
  edits: [{ path: 'total.mjs', content: '<script>untrusted()</script>' }],
})
const tty = (...list) => ({
  rows: list.length,
  buffer: {
    active: {
      baseY: 0,
      viewportY: 0,
      length: list.length,
      getLine: (i) =>
        list[i] == null
          ? undefined
          : { isWrapped: Array.isArray(list[i]), translateToString: () => String(list[i]) },
    },
  },
})
test('visible candidate requires an unambiguous, complete, current line and escapes preview', () => {
  assert.equal(visibleProposal(tty('Agent response', sample.slice(0, 30), [sample.slice(30)])), sample)
  assert.equal(visibleProposal(tty(sample, sample)), '')
  assert.equal(visibleProposal(tty('User prompt ' + sample)), '')
  assert.equal(visibleProposal(tty([sample])), '')
  assert.equal(visibleProposal(tty(sample.slice(0, 30))), '')
  const t = tty(sample)
  t.buffer.active.baseY = 1
  assert.equal(visibleProposal(t), '')
  assert.match(proposalPreview(sample), /&lt;script&gt;/)
  assert.doesNotMatch(proposalPreview(sample), /<script>/)
  assert.equal(proposalSummary(sample.replace('fix', 'Bearer ' + 'x'.repeat(30))), null)
  assert.equal(visibleProposal(tty('{"summary":"ok"}'), true), '{"summary":"ok"}')
  assert.equal(visibleProposal(tty('{"summary":"ok"}')), '')
  assert.equal(visibleProposal(tty(sample), true), '')
})
test('continuation targets only a live steer, the running terminal or a valid lease', async () => {
  const { continuation } = await import('../live-layout.js')
  assert.equal(continuation({ steerable: true }), 'steer')
  assert.equal(continuation({ steerable: true, changing: true }), undefined)
  assert.equal(continuation({ canRepeat: true }), undefined)
  const turn = { interactive: true, attached: true }
  assert.equal(continuation(turn, { state: 'running' }), 'focus')
  assert.equal(continuation(turn, null, { expires: Date.now() - 1 }), undefined)
  assert.equal(continuation(turn, null, { expires: Date.now() + 10000 }), 'rejoin')
})
test('intervention queue separates human tasks, and handoffs filter stale runs and attempts', () => {
  const m = { agent: { state: 'running' }, turn: { interactive: true, attached: true } }
  assert.equal(intervention(m, { state: 'running', placed: true }), 'Enter 대기')
  assert.equal(intervention(m, { state: 'running', placed: true, submitted: true }), '응답 확인')
  const roles = new Map([
    ['fix', { name: 'Fix', attempt: 'now' }],
    ['spec', { name: 'Tests' }],
  ])
  const live = {
    runId: 'r',
    events: ['old', 'now'].map((attempt) => ({
      kind: 'send',
      seq: 2,
      role: 'fix',
      attempt,
      from: ['spec'],
      to: 'fix',
      files: ['src/code.js', 'C:/secret'],
    })),
  }
  assert.deepEqual(handoffs(live, 'other', 'fix', roles), [])
  assert.deepEqual(handoffs(live, 'r', 'fix', roles), [
    { title: 'Tests → Fix', files: ['src/code.js'], jumps: ['spec'], seq: 2 },
  ])
})
test('swarm work and token counters skip reused roles and stale meters', () => {
  const graph = template('three-providers', { files: ['total.mjs'] })
  const run = {
    id: 'active',
    input: { graph },
    team: {
      roles: {
        plan: { state: 'completed', sourceAttempt: 'old', usage: { input_tokens: 120, output_tokens: 40 } },
        fix: { state: 'failed', provider: 'codex' },
        spec: {
          state: 'completed',
          provider: 'claude',
          usage: { input_tokens: 15, cached_input_tokens: 8, cache_write_tokens: 3, output_tokens: 4 },
        },
      },
    },
  }
  const live = { runId: 'other', budget: { meters: { fix: { input: 400, output: 101 } } } }
  assert.equal(swarmCost('plan', run, live), undefined)
  assert.equal(swarmCost('fix', run, live), undefined)
  assert.equal(swarmCost('spec', run, live), 30)
  const html = swarmStrip({ run, live, expanded: true })
  assert.match(html, /일부 30 토큰/)
  assert.match(html, /로컬 모델 검토/)
  assert.match(html, /전체 완료 역할/)
})
test('local fallback points to an actual completed peer and never automates a replacement', async () => {
  const { localCandidate } = await import('../swarm-health.js')
  const run = {
    input: {},
    team: {
      roles: {
        fix: { provider: 'ollama', model: 'small' },
        other: { state: 'completed', provider: 'ollama', model: 'large' },
      },
    },
  }
  assert.deepEqual(localCandidate(run, 'fix'), { provider: 'ollama', model: 'large' })
  run.team.roles.other.sourceAttempt = 'old'
  assert.equal(localCandidate(run, 'fix'), undefined)
  delete run.team.roles.other.sourceAttempt
  run.input.automation = true
  assert.equal(localCandidate(run, 'fix'), undefined)
})
test('overlap reports writer counts without exporting paths to the compact tree', () => {
  const graph = template('three-providers', { files: ['store.mjs'] })
  const node = structuredClone(graph.nodes.find((n) => n.id === 'fix'))
  node.id = 'more'
  node.config.paths = ['STORE.mjs']
  graph.nodes.push(node)
  assert.equal(swarmConflicts(graph).get('fix'), 1)
  assert.doesNotMatch(swarmStrip({ graph, expanded: true }), /store\.mjs/i)
  graph.nodes.find((n) => n.kind === 'Check').config.mode = 'compete'
  assert.equal(swarmConflicts(graph).size, 0)
})
test('rosters contain only role identity and model, respect local-only and preserve all fields on failure', () => {
  const graph = template('three-providers', { dir: 'C:/my-project', files: ['store.mjs'] })
  const templateRows = roster(graph)
  assert.doesNotMatch(JSON.stringify(templateRows), /my-project|store\.mjs/)
  templateRows.find((row) => row.id === 'fix').provider = 'claude'
  assert.equal(applyRoster(graph, templateRows), 1)
  const local = { ...graph, localOnly: true }
  const before = structuredClone(local)
  assert.throws(() => applyRoster(local, templateRows))
  assert.deepEqual(local, before)
  assert.throws(() => applyRoster(graph, [...templateRows, templateRows[0]]))
})

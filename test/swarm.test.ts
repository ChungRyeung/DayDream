import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { Engine } from '../daemon/engine.ts'
import type { Proposal, ProviderRequest } from '../daemon/provider-types.ts'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { swarmInstruction, swarmTargets, swarmTask, validateSwarmPlan } from '../daemon/swarm.ts'
import { active, type Run } from '../shared/contracts.ts'
import { analyze, makeNode, template, type Graph } from '../web/graph.js'

const source = 'export const sum = (x,y) => x - y\n'
const suite = "import {sum} from './sum.mjs'\nimport test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('sum',()=>assert.equal(sum(1,2),3))\n"
const rootTask = 'Break the change into a source fix and a regression case.'
const assignments = { fix: 'WRITER_ONLY: perform addition.', spec: 'TEST_ONLY: check zero plus four.' }
const config = (graph: Graph, id: string) => graph.nodes.find(node => node.id === id)!.config

function graphFor(dir: string) {
  const g = template('fix-and-test', { dir, files: ['sum.mjs'], tests: ['sum.test.mjs'], goal: 'Use addition.' })
  Object.assign(config(g, 'plan'), { provider: 'claude', model: 'sonnet', orchestrator: true })
  Object.assign(config(g, 'fix'), { provider: 'codex', model: 'writer' })
  Object.assign(config(g, 'spec'), { provider: 'claude', model: 'haiku' })
  const root = makeNode('Agent', 'lead', 28, 20, {
    role: 'plan', provider: 'gemini', model: 'gemini-lead', orchestrator: true,
  })
  g.nodes.push(root)
  g.edges = g.edges.filter(e => e.to !== 'plan.request')
  g.edges.push({ from: 'input.request', to: 'lead.request' },
    { from: 'workspace.workspace', to: 'lead.workspace' }, { from: 'lead.plan', to: 'plan.plan' })
  return g
}

test('assignment envelopes use exact recipient IDs and contain bounded untrusted text only', () => {
  const g = graphFor(import.meta.dirname)
  const summary = JSON.stringify(assignments)
  assert.equal(swarmTask(g, 'plan', 'fix', summary), assignments.fix)
  assert.equal(swarmTask(g, 'plan', 'spec', '직접 채택 · ' + summary), assignments.spec)
  assert.throws(() => swarmTask(g, 'plan', 'review', summary), /SWARM_INVALID_TARGETS/)
  for (const value of [
    '', 'not JSON', '[]', summary + '{}', '직접 채택 · ' + summary,
    '{"fix":"a","fix":"b","spec":"c"}', '{"fix":"a","fi\\u0078":"b","spec":"c"}',
    '{"fix":"a","spec":"b","__proto__":"c"}', '{"fix":"a"}', '{"fix":{},"spec":"x"}',
    '{"fix":"x","spec":["y"]}', '{"fix":"\\u0000","spec":"b"}',
    '{"fix":"  ","spec":"b"}', '{"fix":"a\\nb","spec":"b"}',
    JSON.stringify({ ...assignments, spec: 'x'.repeat(385) }), JSON.stringify({ ...assignments, wrong: 'other' }),
  ]) assert.throws(() => validateSwarmPlan(g, 'plan', value), /SWARM_INVALID_OUTPUT/)
  assert.throws(() => validateSwarmPlan(g, 'plan', '{"fix":"x","spec":"p\\u0061ssword=abcdef012345"}'), /SECRET_DETECTED/)
  assert.doesNotThrow(() => validateSwarmPlan(g, 'plan', '{"fix":"nested: \\"a:b\\"","spec":"따옴표: 테스트"}'))
  assert.doesNotThrow(() => validateSwarmPlan(g, 'review', 'ordinary plan'))
})

test('outbound planner hints stay within its own visible files and exclude recipient configuration', () => {
  const g = graphFor(import.meta.dirname)
  config(g, 'plan').sendPaths = ['sum.mjs']
  config(g, 'spec').instruction = 'private assignment context'
  const targets = swarmTargets(g, 'plan')!
  assert.deepEqual(targets, [{ id: 'fix', role: 'code', paths: ['sum.mjs'] }, { id: 'spec', role: 'test', paths: [] }])
  assert.doesNotMatch(swarmInstruction(targets), /sum\.test\.mjs|private assignment|haiku|sonnet|codex/)
  g.edges.reverse()
  assert.deepEqual(swarmTargets(g, 'plan'), targets)
  config(g, 'spec').sendPaths = ['sum.test.mjs']
  assert.throws(() => swarmTargets(g, 'plan'), /SWARM_INVALID_TARGETS/)
  delete config(g, 'spec').sendPaths
  g.edges.push({ from: 'plan.plan', to: 'review.target' })
  assert.throws(() => swarmTargets(g, 'plan'), /SWARM_INVALID_TARGETS/)
  assert.ok(analyze(g).errors.some(e => e.code === 'SWARM_INVALID_TARGETS'))
})

async function setup(t: TestContext, model: (req: ProviderRequest) => Promise<Proposal>) {
  const root = await mkdtemp(join(import.meta.dirname, 'swarm-'))
  const [dir, home, registry] = ['project', 'state', 'registry'].map(n => join(root, n))
  for (const path of [dir, home, registry]) await mkdir(path)
  await writeFile(join(dir, 'sum.mjs'), source)
  await writeFile(join(dir, 'sum.test.mjs'), suite)
  const store = new Store(home)
  const engine = new Engine(store, home, model, registry)
  const app = createServer(engine, 'test', () => assert.fail('unexpected shutdown'))
  t.after(async () => {
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    assert.ok(dirname(root) === import.meta.dirname && basename(root).startsWith('swarm-'))
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  async function api(path: string, body: object) {
    const res = await app.inject({
      url: '/api/' + path, method: 'POST', payload: body,
      headers: { host: '127.0.0.1:8765', 'x-canvas': 'test', 'idempotency-key': randomUUID() },
    })
    assert.equal(res.statusCode, 200, path + ': ' + res.body.slice(0, 400))
    return res.json()
  }
  const graph = graphFor(dir)
  async function run(extra = {}) {
    assert.deepEqual(analyze(graph).errors, [])
    const plan = await api('flows/plan', { graph, ...extra })
    const { id } = await api('flows/run', { graph, ...extra, planHash: plan.planHash, allowSend: true })
    const until = Date.now() + 25000
    while (Date.now() < until) {
      const r = store.get(id)
      if (!active.includes(r.state) && !engine.slots.has(id)) return r
      if (r.state === 'waiting_tool_approval') {
        const tool = r.tool!
        await api('tool-requests/' + tool.id + '/decision', {
          stateVersion: r.stateVersion, decision: 'allow_once', fingerprint: tool.fingerprint, acceptedChanges: tool.binding,
        })
      }
      await pause(15)
    }
    assert.fail(store.get(id).phase)
  }
  return { graph, run, dir, api }
}

test('Gemini to Claude delegation fans out into scoped concurrent author calls before host review and approval', async t => {
  const calls: ProviderRequest[] = []
  const writers = Promise.withResolvers<void>()
  const { run, dir, graph, api } = await setup(t, async req => {
    calls.push(req)
    if (req.task === 'plan') return { edits: [], summary: JSON.stringify(
      req.model === 'gemini-lead' ? { plan: rootTask } : assignments) }
    if (req.task === 'review') return { edits: [], summary: 'Reviewed the tested change.', verdict: 'approved',
      targetHash: req.targetHash, reviewedPaths: req.files.map(f => f.path), findings: [] }
    if (calls.filter(c => !c.task).length === 2) writers.resolve()
    await Promise.race([writers.promise, pause(5000, undefined, { ref: false }).then(() => { throw Error('NOT_PARALLEL') })])
    return req.model === 'writer'
      ? { summary: 'Changed the expression.', edits: [{ path: 'sum.mjs', content: source.replace('x - y', 'x + y') }] }
      : { summary: 'Extended checks.', edits: [{ path: 'sum.test.mjs', content: suite + "test('zero',()=>assert.equal(sum(0,4),4))\n" }] }
  })
  const r: Run = await run()
  assert.equal(r.state, 'waiting_approval', r.reason)
  assert.equal(r.team!.calls, 5)
  assert.deepEqual(calls.slice(0, 2).map(c => c.model), ['gemini-lead', 'sonnet'])
  assert.ok(calls[1].instruction.includes(rootTask))
  assert.ok(calls[1].instruction.includes('Required shape:'))
  const code = calls.find(c => c.model === 'writer')!, spec = calls.find(c => c.model === 'haiku')!
  assert.ok(code.instruction.includes(assignments.fix))
  assert.ok(spec.instruction.includes(assignments.spec))
  assert.doesNotMatch(code.instruction, /TEST_ONLY|Break the change/)
  assert.doesNotMatch(spec.instruction, /WRITER_ONLY|Break the change/)
  assert.deepEqual(code.readOnly, ['sum.test.mjs'])
  assert.deepEqual(spec.readOnly, ['sum.mjs'])
  assert.equal(await readFile(join(dir, 'sum.mjs'), 'utf8'), source)
  const rerun = { parentId: r.id, from: ['review'], intent: 'compare', stateVersion: r.stateVersion }
  const same = await api('flows/plan', { graph, rerun })
  assert.ok(same.reuse.includes('plan'))
  const replay = await run({ rerun: { ...rerun, from: ['fix'] } })
  assert.equal(replay.state, 'waiting_approval', replay.reason)
  assert.equal(replay.team!.roles.plan.sourceAttempt, r.team!.roles.plan.attemptId)
  assert.equal(replay.team!.roles.spec.sourceAttempt, r.team!.roles.spec.attemptId)
  assert.equal(calls.filter(req => req.task === 'plan').length, 2)
  const retried = calls.filter(req => req.model === 'writer')
  assert.equal(retried.length, 2)
  assert.equal(retried[1].instruction, retried[0].instruction)
  graph.nodes.find(n => n.id === 'spec')!.id = 'suite'
  for (const e of graph.edges) {
    e.from = e.from.replace(/^spec\./, 'suite.')
    e.to = e.to.replace(/^spec\./, 'suite.')
  }
  const changed = await api('flows/plan', { graph, rerun })
  assert.ok(!changed.reuse.includes('plan'))
})

test('invalid lead results stop all dependent work after charging exactly the attempted call', async t => {
  let count = 0
  const { run } = await setup(t, async () => {
    count++
    return { edits: [], summary: '{"plan":"valid","new_recipient":"run tools"}',
      usage: { input_tokens: 14, output_tokens: 5 } }
  })
  const r = await run()
  assert.equal(r.state, 'stopped')
  assert.equal(count, 1)
  assert.equal(r.team!.roles.lead.reason, 'SWARM_INVALID_OUTPUT')
  assert.equal(r.team!.roles.plan.reason, 'UPSTREAM_FAILED')
  assert.equal(r.team!.calls, 1)
  assert.equal(r.team!.roles.lead.summary, undefined)
  assert.deepEqual(r.team!.roles.lead.usage, { input_tokens: 14, output_tokens: 5 })
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { runCli } from '../cli/main.ts'
import { Engine } from '../daemon/engine.ts'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { hashBody } from '../shared/local.ts'
import { analyze, semantic, template, type Graph } from '../web/graph.js'

function renameNode(graph: Graph, old: string, name: string) {
  graph.nodes.find((n) => n.id === old)!.id = name
  for (const edge of graph.edges) {
    for (const port of ['from', 'to'] as const)
      if (edge[port].startsWith(old + '.')) edge[port] = name + edge[port].slice(old.length)
  }
}

async function fixture(t: TestContext, { failPlan = false } = {}) {
  const root = await mkdtemp(join(import.meta.dirname, 'ac-flows-'))
  const [home, dir, registry] = ['state', 'project', 'registry'].map((n) => join(root, n))
  for (const path of [home, dir, registry]) await mkdir(path)
  const file = join(root, 'flow.json')
  await writeFile(join(dir, 'x.mjs'), 'export const x = 1\n')
  await writeFile(
    join(dir, 'x.test.mjs'),
    "import test from 'node:test'\nimport {x} from './x.mjs'\ntest('add one',()=>{if(x!==2)throw Error()})\n",
  )
  const graph = template('fix-and-test', {
    dir,
    files: ['x.mjs'],
    tests: ['x.test.mjs'],
    goal: 'Increase x to 2 and cover x * 3.',
  })
  await writeFile(file, JSON.stringify(graph))
  let calls = 0
  function boot() {
    const store = new Store(home)
    const engine = new Engine(
      store,
      home,
      async (req) => {
        calls++
        if (req.task === 'plan' && failPlan) throw Error('PLAN_PROVIDER_FAILED')
        if (req.task === 'plan') return { summary: 'Set the value of x to 2 and test x * 3.', edits: [] }
        if (req.task === 'review')
          return {
            summary: 'The new test and the project checks both pass.',
            edits: [],
            verdict: 'approved',
            findings: [],
            targetHash: req.targetHash,
            reviewedPaths: req.files.map((f) => f.path),
          }
        if (req.readOnly?.includes('x.mjs')) {
          const prior = req.files.find((f) => f.path === 'x.test.mjs')!.content
          return {
            summary: 'Added a case',
            edits: [
              { path: 'x.test.mjs', content: prior + "test('triple',()=>{if(x*3!==6)throw Error()})\n" },
            ],
          }
        }
        return { summary: 'Implemented x = 2.', edits: [{ path: 'x.mjs', content: 'export const x = 2\n' }] }
      },
      registry,
    )
    const app = createServer(engine, 'test', () => assert.fail())
    return {
      app,
      engine,
      store,
      async close() {
        await engine.stop()
        await app.close()
        engine.close()
        store.close()
      },
    }
  }
  let server = boot()
  t.after(async () => {
    await server.close()
    await rm(root, { recursive: true, force: true })
  })
  async function restart() {
    await server.close()
    server = boot()
  }
  async function api(url: string, payload?: object, status = 200, key = randomUUID()) {
    const res = await server.app.inject({
      method: payload ? 'POST' : 'GET',
      url: '/api' + url,
      payload,
      headers: { host: '127.0.0.1:8765', 'x-canvas': 'test', 'idempotency-key': key },
    })
    assert.equal(res.statusCode, status, url + ' ' + res.body.slice(0, 320))
    return res.json()
  }
  const out: string[] = []
  t.mock.method(console, 'log', (s: string) => out.push(s))
  t.mock.method(console, 'error', () => {})
  async function cli(...args: string[]) {
    out.length = 0
    const status = process.exitCode
    try {
      await runCli([...args, '--json'], async () => ({
        api: (url, body) => api(url, body),
        send: (url, body) => api(url, body),
      }))
      assert.equal(out.length, 1)
      return JSON.parse(out[0])
    } finally {
      process.exitCode = status
    }
  }
  // Simulate the final asynchronous origin check after publishing a
  // selection, without a timer or dependence on the filesystem's speed.
  async function finishingSlot(runId: string, changeVersion = false) {
    const { slots } = server.engine
    await slots.get(runId)?.done
    slots.set(runId, {
      controller: new AbortController(),
      get done() {
        return Promise.resolve().then(() => {
          if (changeVersion) server.store.tx(() => {
            const { state, team } = server.store.get(runId)
            server.store.updateTeam(runId, { state, team, phase: 'selection_updated' })
          })
          slots.delete(runId)
        })
      },
    })
  }
  return { graph, api, cli, dir, file, restart, finishingSlot, calls: () => calls, runs: () => server.store.list() }
}

test('flow saves are atomic, versioned and recover the exact original receipt after restart', async (t) => {
  const { graph, api, restart, calls } = await fixture(t)
  const key = randomUUID()
  const one = await api('/flows', { graph }, 200, key)
  assert.equal(one.version, 1)
  assert.equal(one.graphHash, hashBody(semantic(graph)))
  const { id } = one
  const path = '/flows/' + id
  const layout = structuredClone(graph)
  layout.nodes[0].x += 47
  const two = await api('/flows', { graph: layout, id, expectedVersion: 1 })
  assert.equal(two.version, 2)
  assert.equal(two.graphHash, one.graphHash)
  await restart()
  assert.deepEqual(await api(path + '/versions/1'), one)
  assert.deepEqual(await api(path), two)
  assert.deepEqual(await api('/flows', { graph }, 200, key), one)
  assert.deepEqual((await api('/requests/' + key)).receipt.result, { id, version: 1 })
  assert.equal((await api('/flows', { graph: layout }, 409, key)).error, 'REQUEST_KEY_CONFLICT')
  assert.equal((await api('/flows', { graph, id, expectedVersion: 1 }, 409)).error, 'STALE_FLOW_VERSION')
  await api('/flows', { graph, id }, 400)
  await api('/flows', { graph, expectedVersion: 1 }, 400)
  await api(path + '/versions/3', undefined, 404)
  await api(path + '/versions/0', undefined, 400)
  assert.equal((await api('/flows')).flows.length, 1)
  const list = await api(path + '/versions')
  assert.deepEqual(
    list.versions.map((x: { version: number }) => x.version),
    [2, 1],
  )
  const diff = await api(path + '/compare?from=1&to=2')
  assert.deepEqual(diff.moved, [graph.nodes[0].id])
  assert.equal(diff.layoutOnly, true)
  assert.equal(diff.semanticChanged, false)
  assert.deepEqual(diff.affected, [])
  assert.equal(calls(), 0)
})

test('changed edges update the semantic digest, affected nodes, plan and layer order', async (t) => {
  const { graph, api, calls } = await fixture(t)
  const { id, graphHash } = await api('/flows', { graph })
  const reference = { from: 'fix.patch', to: 'spec.reference' }
  const after = { ...graph, edges: [...graph.edges, reference] }
  const v2 = await api('/flows', { graph: after, id, expectedVersion: 1 })
  assert.notEqual(v2.graphHash, graphHash)
  const diff = await api('/flows/' + id + '/compare?from=1&to=2')
  assert.deepEqual(diff.addedEdges, [reference])
  assert.equal(diff.semanticChanged, true)
  assert.ok(diff.affected.includes('spec'))
  assert.ok(!diff.affected.includes('fix'))
  const plan = await api('/flows/plan', { graph, flowId: id, version: 1 })
  const next = await api('/flows/plan', { graph: after, flowId: id, version: 2 })
  const layer = (p: { layers: string[][] }, name: string) => p.layers.findIndex((l) => l.includes(name))
  assert.equal(layer(plan, 'fix'), layer(plan, 'spec'))
  assert.ok(layer(next, 'fix') < layer(next, 'spec'))
  assert.notEqual(plan.snapshotHash, next.snapshotHash)
  assert.equal(
    (await api('/flows/plan', { graph, flowId: id, version: 2 }, 409)).error,
    'FLOW_VERSION_CHANGED',
  )
  await api(
    '/flows/run',
    { graph: after, flowId: id, version: 2, planHash: plan.planHash, allowSend: true },
    409,
  )
  assert.equal(calls(), 0)
})

test('incomplete wires can be saved but never dispatched, and unknown nodes receive shared errors', async (t) => {
  const { graph, api, calls, runs } = await fixture(t)
  const draft = { ...graph, edges: graph.edges.filter((e) => e.to !== 'apply.approval') }
  const one = await api('/flows', { graph: draft })
  assert.deepEqual((await api('/flows/' + one.id)).graph, draft)
  const validation = await api('/flows/validate', { graph: draft })
  assert.equal(validation.allowed, false)
  assert.deepEqual(validation.errors, analyze(draft).errors)
  const body = { graph: draft, flowId: one.id, version: one.version }
  const plan = await api('/flows/plan', body, 409)
  assert.deepEqual(plan.errors, validation.errors)
  await api('/flows/run', { ...body, planHash: 'f'.repeat(64), allowSend: true }, 409)
  const unknown = { ...draft, nodes: [...draft.nodes, { ...draft.nodes[0], id: 'loop', kind: 'Retry' }] }
  assert.deepEqual((await api('/flows/validate', { graph: unknown })).errors, analyze(unknown).errors)
  await api('/flows', { graph: { ...graph, name: 'api_key = aaaaaaaa' } }, 400)
  await api('/flows', { graph: { ...graph, approval: 'fake' } }, 400)
  assert.equal((await api('/flows')).flows.length, 1)
  assert.equal(runs().length, 0)
  assert.equal(calls(), 0)
})

test('CLI watches a saved graph and keeps test and final approval as separate decisions', async (t) => {
  const { graph, file, cli, calls } = await fixture(t)
  const repair = 'repair_3A'
  renameNode(graph, 'fix', repair)
  await writeFile(file, JSON.stringify(graph))
  const saved = await cli('flow', 'save', file)
  const plan = await cli('flow', 'plan', saved.id)
  const gate = await cli('flow', 'run', saved.id, '--confirm', plan.planHash, '--watch')
  assert.equal(gate.state, 'waiting_tool_approval', gate.reason)
  assert.equal(gate.graphHash, saved.graphHash)
  assert.equal(gate.snapshotHash, plan.snapshotHash)
  assert.equal(gate.input.flowId, saved.id)
  assert.equal(gate.input.flowVersion, saved.version)
  assert.ok(gate.trace.some((e: { id: string }) => e.id === repair))
  assert.equal(calls(), 3)
  assert.match((await cli('diff', gate.id, '--role', repair)).patch, /x = 2/)
  assert.deepEqual((await cli('hooks', gate.id, '--role', repair)).hostHooks, [])
  await assert.rejects(cli('decide', gate.tool.id, '--allow-once'), /REVIEW_REQUIRED/)
  const done = await cli('decide', gate.tool.id, '--allow-once', '--review-changes')
  assert.equal(done.state, 'waiting_approval', done.reason)
  assert.equal(calls(), 4)
  assert.equal(done.team.selected, 'combined')
  assert.equal((await cli('checks', gate.id, '--candidate', 'combined')).check.status, 'passed')
  await assert.rejects(
    cli('approve', gate.id, '--candidate', repair, '--preview'),
    /CANDIDATE_REVIEW_REQUIRED/,
  )
  const approval = await cli('approve', gate.id, '--candidate', 'combined', '--preview')
  assert.equal(approval.info.postTest, true)
  const noTests = await cli('approve', gate.id, '--no-post-test', '--preview')
  assert.equal(noTests.info.postTest, false)
  assert.notEqual(approval.confirm, noTests.confirm)
  await assert.rejects(
    cli('approve', gate.id, '--no-post-test', '--confirm', approval.confirm),
    /STALE_CONFIRMATION/,
  )
})

test('CLI selects and prepares a custom candidate node for final approval', async (t) => {
  const { dir, file, cli, calls, finishingSlot, api } = await fixture(t)
  const graph = template('best-of-n', {
    dir,
    files: ['x.mjs'],
    tests: ['x.test.mjs'],
    goal: 'Increase x to 2.',
  })
  const winner = 'local-fix'
  renameNode(graph, 'B', winner)
  await writeFile(file, JSON.stringify(graph))
  let result = await cli('flow', 'run', file, '--send', '--watch')
  for (let i = 0; i < 2; i++) {
    assert.equal(result.tool?.stage, 'candidate', result.reason)
    result = await cli('decide', result.tool.id, '--allow-once')
  }
  const { id } = result
  assert.equal(result.state, 'waiting_selection', result.reason)
  assert.equal(calls(), 2)
  assert.equal((await cli('diff', id, '--candidate', winner)).kind, 'candidate')
  assert.equal((await cli('checks', id, '--candidate', winner)).check.status, 'passed')
  await finishingSlot(id)
  assert.equal((await cli('prepare', id, '--candidate', winner, '--preview')).selectionAllowed, true)
  assert.equal(calls(), 2)
  await finishingSlot(id, true)
  const stale = await api('/runs/' + id + '/prepare', {
    candidate: winner, stateVersion: result.stateVersion, full: false,
  }, 409)
  assert.equal(stale.error, 'STALE_SELECTION')
  assert.equal(calls(), 2)
  await finishingSlot(id)
  const done = await cli('prepare', id, '--candidate', winner)
  assert.equal(done.state, 'waiting_approval', done.reason)
  assert.equal(calls(), 3)
  assert.equal(done.team.selected, winner)
  assert.match((await cli('diff', id, '--final', '--candidate', winner)).patch, /x = 2/)
  await assert.rejects(cli('approve', id, '--candidate', 'A', '--preview'), /CANDIDATE_REVIEW_REQUIRED/)
  await assert.rejects(cli('diff', id, '--candidate', 'constructor'), /INVALID_COMMAND/)
})

test('competition skips only the branch whose plan failed when one passing candidate is enough', async (t) => {
  const { dir, file, cli, calls, graph: defaults } = await fixture(t, { failPlan: true })
  const graph = template('best-of-n', {
    dir,
    files: ['x.mjs'],
    tests: ['x.test.mjs'],
    goal: 'Increase x to 2.',
  })
  graph.nodes.find((n) => n.kind === 'Check')!.config.minSuccess = 1
  const plan = defaults.nodes.find((n) => n.id === 'plan')!
  graph.nodes.push({ ...plan, id: 'planA' })
  graph.edges = graph.edges.filter((e) => e.to !== 'A.request')
  graph.edges.push(
    { from: 'input.request', to: 'planA.request' },
    { from: 'workspace.workspace', to: 'planA.workspace' },
    { from: 'planA.plan', to: 'A.plan' },
  )
  assert.deepEqual(analyze(graph).errors, [])
  await writeFile(file, JSON.stringify(graph))
  const gate = await cli('flow', 'run', file, '--send', '--watch')
  assert.equal(gate.tool?.stage, 'candidate', gate.reason)
  const result = await cli('decide', gate.tool.id, '--allow-once')
  assert.equal(calls(), 2)
  assert.equal(result.team.roles.planA.state, 'failed')
  assert.equal(result.team.roles.A.state, 'skipped')
  assert.equal(result.team.roles.A.reason, 'UPSTREAM_FAILED')
  assert.equal(result.team.roles.B.state, 'completed')
  assert.equal((await cli('checks', result.id, '--candidate', 'A')).state, 'failed')
  assert.equal((await cli('checks', result.id, '--candidate', 'B')).state, 'passed')
  assert.equal(result.state, 'waiting_selection', result.reason)
})

test('CLI names graph reviewers before requesting extra local-change consent', async (t) => {
  const { dir, file, cli, calls } = await fixture(t)
  const extra = join(dir, 'example.mjs')
  await writeFile(extra, '// before\n')
  const graph = template('plan-and-code', {
    dir,
    files: ['x.mjs', 'example.mjs'],
    tests: ['x.test.mjs'],
    goal: 'Increase x to 2.',
  })
  renameNode(graph, 'review', 'AuditFinal')
  await writeFile(file, JSON.stringify(graph))
  const gate = await cli('flow', 'run', file, '--send', '--watch')
  assert.equal(gate.state, 'waiting_tool_approval', gate.reason)
  await writeFile(extra, '// new local edit\n')
  const final = await cli('decide', gate.tool.id, '--allow-once')
  assert.equal(final.tool?.stage, 'final', final.reason)
  const review = await cli('decide', final.tool.id, '--allow-once')
  assert.equal(review.tool?.stage, 'review', review.reason)
  const preview = await cli('decide', review.tool.id, '--preview')
  assert.deepEqual(
    preview.recipients.map((r: { role: string }) => r.role),
    ['AuditFinal'],
  )
  assert.match(preview.patch, /new local edit/)
  await assert.rejects(cli('decide', review.tool.id, '--allow-once'), /TRANSFER_CONFIRMATION_REQUIRED/)
  assert.equal(calls(), 2)
  const end = await cli('decide', review.tool.id, '--allow-once', '--confirm', preview.confirm)
  assert.equal(end.state, 'waiting_approval', end.reason)
  assert.equal(calls(), 3)
})

test('CLI saves, clones, loads old versions, validates files and rejects stale launch consent', async (t) => {
  const { file, cli, graph, calls, runs } = await fixture(t)
  const { id, version } = await cli('flow', 'save', file)
  assert.equal(version, 1)
  const second = await cli('flow', 'save', file, '--id', id, '--version', '1', '--name', '원본 편집')
  assert.equal(second.version, 2)
  assert.equal((await cli('flow', 'list')).flows[0].name, '원본 편집')
  assert.deepEqual(await cli('flow', 'load', id, '--version', '1'), graph)
  assert.equal((await cli('flow', 'history', id)).versions.length, 2)
  const copy = await cli('flow', 'copy', id, '--version', '1', '--name', '독립 실행')
  assert.notEqual(copy.id, id)
  assert.equal(copy.version, 1)
  assert.equal(copy.graphHash, second.graphHash)
  assert.equal((await cli('flow', 'compare', id, '--from', '1', '--to', '2')).semanticChanged, false)
  const valid = await cli('flow', 'validate', file)
  assert.equal(valid.allowed, true)
  assert.deepEqual(await cli('flow', 'validate', id), valid)
  const plan = await cli('flow', 'plan', id)
  assert.equal((await cli('flow', 'run', id, '--preview')).planHash, plan.planHash)
  await assert.rejects(cli('flow', 'run', id, '--confirm', 'a'.repeat(64)), /STALE_CONFIRMATION/)
  await assert.rejects(cli('flow', 'run', id, '--send', '--preview'), /INVALID_COMMAND/)
  await assert.rejects(cli('flow', 'run', file, '--version', '1'), /INVALID_FLOW_VERSION/)
  await assert.rejects(cli('flow', 'save', file, '--id', id), /INVALID_FLOW_VERSION/)
  const invalid: Graph = { ...graph, edges: [] }
  await writeFile(file, JSON.stringify(invalid))
  assert.deepEqual((await cli('flow', 'run', file, '--send')).errors, analyze(invalid).errors)
  assert.equal(runs().length, 0)
  assert.equal(calls(), 0)
})

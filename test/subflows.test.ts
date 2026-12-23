import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Engine } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'
import { createServer } from '../daemon/server.ts'
import { template, makeNode, analyze, type Graph } from '../web/graph.js'
import { fragmentLabel } from '../web/fragments.js'
import { portableRecipe } from '../daemon/subflows.ts'

async function fixture(t: TestContext) {
  const tmp = await mkdtemp(join(import.meta.dirname, 'ac-sub-'))
  const [dir, home, reg] = ['dir', 'home', 'registry'].map((s) => join(tmp, s))
  for (const p of [dir, home, reg]) await mkdir(p)
  await writeFile(join(dir, 'x.mjs'), 'export const x=2\n')
  await writeFile(join(dir, 'x.test.mjs'), "import test from 'node:test'\ntest('simple',()=>{})\n")
  const calls: string[] = []
  const store = new Store(home)
  const engine = new Engine(
    store,
    home,
    async (r) => {
      calls.push(r.instruction)
      if (r.task === 'plan') return { summary: 'Check the assigned files, especially x.mjs.', edits: [] }
      if (r.task === 'review')
        return {
          summary: 'The assigned files have been reviewed.',
          edits: [],
          verdict: 'approved',
          targetHash: r.targetHash,
          reviewedPaths: r.files.map((f) => f.path),
          findings: [],
        }
      throw Error('UNEXPECTED_CALL')
    },
    reg,
  )
  const app = createServer(engine, 'test', () => assert.fail())
  t.after(async () => {
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(tmp, { recursive: true, force: true })
  })
  async function api(path: string, payload?: object, status = 200, key = randomUUID()) {
    const res = await app.inject({
      url: '/api' + path,
      method: payload ? 'POST' : 'GET',
      payload,
      headers: { host: '127.0.0.1:8765', 'x-canvas': 'test', 'idempotency-key': key },
    })
    assert.equal(res.statusCode, status, path + ' ' + res.body.slice(0, 480))
    return res.json()
  }
  const make = (name = 'local-to-review') => template(name, { dir, files: ['x.mjs'], tests: ['x.test.mjs'] })
  const save = (graph: Graph, nodes: string[], patch: object = {}, status = 200) =>
    api('/subflows', { graph, nodes, name: '계획과 검토', ...patch }, status)
  return { api, store, make, save, calls, engine }
}
function remove(graph: Graph, ids: string[]) {
  const g = structuredClone(graph)
  g.nodes = g.nodes.filter((n) => !ids.includes(n.id))
  g.edges = g.edges.filter((e) => !ids.includes(e.to.split('.')[0]) && !ids.includes(e.from.split('.')[0]))
  return g
}
test('V28 frozen subflow versions run the pinned expanded graph, can be copied and explicitly upgraded', async (t) => {
  const { api, make, calls, store, engine } = await fixture(t)
  const g = make()
  const key = randomUUID()
  const body = { name: '코드 검토', nodes: ['plan', 'review'], graph: g }
  const first = await api('/subflows', body, 200, key)
  assert.deepEqual(await api('/subflows', body, 200, key), first)
  assert.equal(first.record.version, 1)
  assert.equal(first.record.tasks.length, 2)
  assert.ok(
    first.record.ports.some(
      (x: { ref: string; type: string }) => x.ref === 'plan.request' && x.type === 'Request',
    ),
  )
  const { id } = first.record
  const v2 = structuredClone(g)
  v2.nodes.find((x) => x.id === 'review')!.config.instruction = 'Only version two includes this message'
  const next = await api('/subflows', { ...body, id, expectedVersion: 1, graph: v2 })
  assert.equal(next.record.version, 2)
  assert.equal(
    (await api('/subflows', { ...body, id, expectedVersion: 1 }, 409)).error,
    'STALE_SUBFLOW_VERSION',
  )
  const copy = await api('/subflows/copy', { id, version: 1, name: '복제본' })
  assert.notEqual(copy.id, id)
  assert.deepEqual(copy.nodes, first.record.nodes)
  const old = await api('/subflows/' + id + '/versions/1')
  assert.deepEqual(old, first.record)
  const root = remove(g, ['plan', 'review'])
  const result = await api('/subflows/insert', { id, version: 1, graph: root })
  assert.deepEqual(result.open, [])
  assert.equal(fragmentLabel(result.graph, 'review'), '코드 검토 v1')
  assert.equal(analyze(result.graph).allowed, true)
  const saved = await api('/flows', { graph: result.graph })
  const loaded = await api('/flows/' + saved.id)
  assert.deepEqual(loaded.graph, result.graph)
  const request = { graph: loaded.graph, flowId: saved.id, version: 1 }
  const plan = await api('/flows/plan', request)
  const r = await api('/flows/run', { ...request, planHash: plan.planHash, allowSend: true })
  await engine.slots.get(r.id)?.done
  assert.equal(store.get(r.id).state, 'report_ready', store.get(r.id).reason)
  assert.equal(calls.length, 3)
  assert.equal(
    calls.some((s) => s.includes('Only version two')),
    false,
  )
  const changed = await api('/subflows/insert', { id, version: 2, replaceVersion: 1, graph: loaded.graph })
  assert.equal(fragmentLabel(changed.graph, 'review'), '코드 검토 v2')
  assert.deepEqual(changed.open, [])
  assert.equal((await api('/flows/plan', { graph: changed.graph })).graphHash === plan.graphHash, false)
})
test('V28 rejects direct and indirect recursion, excessive nesting, duplicate assignments and host nodes', async (t) => {
  const { save, make, calls, api } = await fixture(t)
  const g = make()
  const a = await save(g, ['plan'])
  const update = { id: a.record.id, expectedVersion: 1 }
  assert.equal((await save(a.graph, ['plan'], update, 409)).error, 'RECURSIVE_SUBFLOW')
  const b = await save(a.graph, ['plan', 'review'])
  assert.equal(b.record.depth, 2)
  assert.equal(b.record.dependencies[0].digest, a.record.digest)
  assert.equal((await save(b.graph, ['plan', 'review'], update, 409)).error, 'RECURSIVE_SUBFLOW')
  assert.equal((await save(b.graph, ['plan'], {}, 409)).error, 'SUBFLOW_PARTIAL_GROUP')
  const c = await save(b.graph, ['plan', 'review', 'coverage'])
  assert.equal(c.record.depth, 3)
  assert.equal((await save(c.graph, ['plan', 'review', 'coverage'], {}, 409)).error, 'SUBFLOW_DEPTH')
  assert.equal((await save(g, ['workspace'], {}, 409)).error, 'SUBFLOW_HOST_NODE')
  assert.equal(
    (await save(g, ['plan', 'coverage'], { taskIds: { plan: 'one', coverage: 'ONE' } }, 409)).error,
    'DUPLICATE_TASK',
  )
  assert.equal(
    (await api('/subflows/insert', { id: a.record.id, version: 1, graph: g }, 409)).error,
    'DUPLICATE_TASK',
  )
  assert.equal((await api('/subflows')).flows.length, 3)
  assert.equal(calls.length, 0)
})
test('V28 broader files, edits to locked roles and internal wires, raised timeouts and changed settings fail before model lookup', async (t) => {
  const { api, save, make, calls } = await fixture(t)
  const g = make('fix-and-test')
  const settings = makeNode('Settings', 'settings', 0, 0, {
    context: 'Visible only to the designated implementation',
  })
  g.nodes.push(settings)
  g.edges.push({ from: 'settings.settings', to: 'fix.settings' })
  const p = await save(g, ['plan', 'fix'])
  assert.deepEqual(p.record.tasks.find((x: { node: string }) => x.node === 'fix').writes, ['x.mjs'])
  const alterations: [string, (g: Graph) => void][] = [
    ['SUBFLOW_SCOPE', (g) => g.nodes.find((n) => n.kind === 'Workspace')!.config.files!.push('other.mjs')],
    [
      'SUBFLOW_MEMBER_CHANGED',
      (g) => (g.nodes.find((n) => n.id === 'fix')!.config.instruction = 'Additional permissions'),
    ],
    [
      'SUBFLOW_WIRING_CHANGED',
      (g) => {
        g.edges = g.edges.filter((e) => e.to !== 'fix.plan')
        g.edges.push({ from: 'input.request', to: 'fix.request' })
      },
    ],
    ['SUBFLOW_PORT_CHANGED', (g) => (g.nodes.find((n) => n.id === 'settings')!.config.hooks = ['extra'])],
    ['SUBFLOW_BUDGET', (g) => g.timeoutSec++],
    ['SUBFLOW_BUDGET', (g) => g.maxCalls++],
    ['SUBFLOW_VERSION_CHANGED', (g) => (g.fragments![0].digest = '0'.repeat(64))],
    ['SUBFLOW_INPUT_MISSING', (g) => Object.assign(g, remove(g, ['settings']))],
  ]
  for (const [code, mutate] of alterations) {
    const changed = structuredClone(p.graph)
    mutate(changed)
    assert.equal((await api('/flows/plan', { graph: changed }, 409)).error, code)
  }
  assert.equal(calls.length, 0)
})
test('V28 portable recipes keep only typed topology and require fresh project input', async (t) => {
  const { api, make, save, calls } = await fixture(t)
  const g = make('retry')
  const { graph } = await save(g, ['fix', 'spec'])
  graph.nodes.find((n: { kind: string }) => n.kind === 'Agent').config.instruction =
    'Bearer ' + 'a'.repeat(32)
  graph.nodes.find((n: { kind: string }) => n.kind === 'Agent').config.hooks = ['secret-hook']
  graph.name = 'C:\\tmp\\sensitive'
  const recipe = await api('/subflows/export', { graph })
  assert.deepEqual(recipe, portableRecipe(graph))
  assert.doesNotMatch(
    JSON.stringify(recipe),
    /Bearer|secret-hook|sensitive|x\.mjs|approval|apply|qwen|ac-sub-|fragments/i,
  )
  assert.equal(recipe.graph.scope, 'proposal_only')
  const imported = await api('/subflows/import', recipe)
  assert.deepEqual(imported.graph, recipe.graph)
  assert.ok(imported.issues.length > 0)
  assert.equal(analyze(imported.graph).allowed, false)
  recipe.graph.name = 'injected metadata'
  assert.equal((await api('/subflows/import', recipe, 409)).error, 'NON_PORTABLE_RECIPE')
  assert.equal(calls.length, 0)
})
test('upgrading a single plan preserves every public consumer and never widens an old version', async (t) => {
  const { api, save, make } = await fixture(t)
  const g = make()
  const one = await save(g, ['plan'])
  const id = one.record.id
  const second = structuredClone(g)
  second.nodes.find((n) => n.id === 'plan')!.config.instruction = 'Read the implementation carefully'
  second.edges.reverse()
  await save(second, ['plan'], { id, expectedVersion: 1 })
  const next = await api('/subflows/insert', { graph: one.graph, id, version: 2, replaceVersion: 1 })
  assert.deepEqual(next.open, [])
  assert.equal(analyze(next.graph).allowed, true)
  assert.deepEqual(
    next.graph.edges
      .filter((e: { from: string }) => e.from === 'plan.plan')
      .map((e: { to: string }) => e.to)
      .sort(),
    ['coverage.target', 'review.target'],
  )
})

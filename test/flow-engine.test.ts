import { test, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { template, makeNode, analyze, type Graph } from '../web/graph.js'
import { Engine } from '../daemon/engine.ts'
import { effectiveSettings } from '../daemon/setting-sources.ts'
import { canDisableHooks } from '../daemon/team-hooks.ts'
import { Store } from '../daemon/store.ts'
import { createServer } from '../daemon/server.ts'
import { active, type Run } from '../shared/contracts.ts'
import type { ProviderRequest, Proposal } from '../daemon/provider-types.ts'
const original = 'export const sum = (x,y) => x - y\n\n// public interface\nexport const unit = 1\n'
const corrected = 'export const sum = (x,y) => x + y\n\n// public interface\nexport const unit = 1\n'
const suite =
  "import {sum} from './sum.mjs'\nimport test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('sum',()=>assert.equal(sum(1,2),3))\n"
const expanded = suite + "test('zero',()=>assert.equal(sum(0,4),4))\n"
const conf = (g: Graph, id: string) => g.nodes.find((n) => n.id === id)!.config
const pathOf = (r: Run) => '/runs/' + r.id
import { distribute, leadPlan } from '../web/delegate.js'
const approval = (r: Run) => ({
  stateVersion: r.stateVersion,
  generation: r.generation,
  reviewHash: r.review!.reviewHash,
  postTest: true,
})

async function fixture(
  t: TestContext,
  options: {
    split?: boolean
    sync?: boolean
    conflict?: boolean
    blocked?: boolean
    vetoModel?: string
    wrong?: number
    testBody?: string
    slow?: string
    ask?: boolean
  } = {},
) {
  const tmp = await mkdtemp(join(import.meta.dirname, 'flow-'))
  const [dir, home, registry] = ['project', 'state', 'registry'].map((s) => join(tmp, s))
  for (const name of [dir, home, registry]) await mkdir(name)
  const put = (p: string, s: string) => writeFile(join(dir, p), s)
  await put('sum.mjs', original)
  await put('sum.test.mjs', suite)
  const disk = () => Promise.all(['sum.mjs', 'sum.test.mjs'].map((p) => readFile(join(dir, p), 'utf8')))
  const store = new Store(home)
  const calls: ProviderRequest[] = [],
    permissions: NonNullable<Run['tool']>[] = []
  const writers = Promise.withResolvers<void>()
  let parallel = 0,
    peak = 0
  async function model(req: ProviderRequest): Promise<Proposal> {
    calls.push(req)
    parallel++
    peak = Math.max(peak, parallel)
    try {
      await pause(options.slow && req.model === options.slow ? 900 : 12)
      if (req.task === 'plan' && req.model === 'other') throw Error('PLAN_FAILED')
      if (req.task === 'plan') return { summary: 'Use the addition operator. Check 0 + 4.', edits: [] }
      if (req.task === 'review')
        return {
          summary: 'I inspected the assigned scope only.',
          edits: [],
          verdict:
            options.blocked || (options.vetoModel && req.model === options.vetoModel)
              ? 'changes_requested'
              : 'approved',
          targetHash: req.targetHash,
          reviewedPaths: req.files.map((f) => f.path),
          findings: [],
        }
      if (options.sync) {
        if (calls.filter((c) => !c.task).length === 2) writers.resolve()
        await Promise.race([
          writers.promise,
          pause(5000, undefined, { ref: false }).then(() => {
            throw Error('NO_PARALLELISM')
          }),
        ])
      }
      if (options.split && req.readOnly?.includes('sum.mjs') && !req.readOnly.includes('other.mjs'))
        return { summary: 'Second file', edits: [{ path: 'other.mjs', content: 'export const value = 5\n' }] }
      const test = req.readOnly?.includes('sum.mjs')
      if (options.ask && !test && !req.instruction.includes('Reply: add operands')) {
        return { edits: [], summary: '', question: 'Which operation?' }
      }
      return {
        summary: 'New change.',
        edits: test
          ? [{ path: 'sum.test.mjs', content: options.testBody ?? expanded }]
          : [
              {
                path: 'sum.mjs',
                content:
                  calls.filter((c) => !c.task && !c.readOnly?.includes('sum.mjs')).length <=
                  (options.wrong ?? 0)
                    ? original.replace('x - y', 'x * y')
                    : options.conflict && req.model === 'alternate'
                      ? corrected + '//different\n'
                      : corrected,
              },
            ],
      }
    } finally {
      parallel--
    }
  }
  const engine = new Engine(store, home, model, registry)
  const app = createServer(engine, 'test', () => assert.fail())
  t.after(async () => {
    writers.resolve()
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(tmp, { recursive: true, force: true })
  })
  const graph = (name = 'fix-and-test') =>
    template(name, { dir, files: ['sum.mjs'], tests: ['sum.test.mjs'], goal: 'Use addition. Check 0 + 4.' })
  async function api(path: string, body?: object, expected: number|'deferCurrentQuestion' = 200, key = randomUUID()) {
    const res = await app.inject({
      url: '/api' + path,
      method: body ? 'POST' : 'GET',
      payload: body,
      headers: { host: '127.0.0.1:8765', 'x-canvas': 'test', 'idempotency-key': key },
    })
    if(expected==='deferCurrentQuestion'){
      // A parallel writer may publish a new revision between the snapshot
      // and this fixture's defer. Let the loop read the current question
      // again. All other 409s and attempts against stale work must fail.
      if(res.statusCode===409 && res.json().error==='STALE_LIVE_CONTROL')return
      expected=200
    }
    assert.equal(res.statusCode, expected, path + ' ' + res.body.slice(0, 350))
    return res.json()
  }
  async function submit(g: Graph, extra: object = {}) {
    const { planHash } = await api('/flows/plan', { graph: g, ...extra })
    const key = randomUUID(),
      body = { graph: g, ...extra, planHash, allowSend: true }
    const r: Run = await api('/flows/run', body, 200, key)
    assert.equal((await api('/flows/run', body, 200, key)).id, r.id)
    return r
  }
  async function awaitRun(r: Run, onTool?: (r: Run) => Promise<void>) {
    const until = Date.now() + 35000
    while (Date.now() < until) {
      const current = store.get(r.id)
      if (!active.includes(current.state) && !engine.slots.has(r.id)) return current
      if (options.ask && current.state === 'running' && current.team?.roles.fix?.state === 'question') {
        const path = pathOf(r) + '/live'
        const live = await api(path)
        const role = current.team.roles.fix
        if (live.questions.some((q: {questionId:string}) => q.questionId === role.questionId)) {
          await api(path, { revision:live.revision, action:'deferRole', role:'fix',
            attempt:role.attemptId, questionId:role.questionId },'deferCurrentQuestion')
        }
      }
      if (current.state === 'waiting_hook_approval') {
        const b = { stateVersion: current.stateVersion, fingerprint: current.hookRequest!.fingerprint }
        const status = await api(pathOf(r) + '/hooks')
        assert.equal(status.canDisable, false)
        assert.equal(status.canTrust, true)
        assert.equal((await api(pathOf(r) + '/hooks', { ...b, decision: 'disable' }, 409)).error,'HOOK_REQUIRED')
        await api(pathOf(r) + '/hooks', { ...b, decision: 'allow_once' })
      }
      if (current.state === 'waiting_tool_approval') {
        if (onTool) await onTool(current)
        const live = store.get(r.id)
        if (live.tool?.id !== current.tool!.id) continue
        const tool = current.tool!
        const url = '/tool-requests/' + tool.id + '/decision'
        const reply = await app.inject({
          url: '/api' + url,
          method: 'POST',
          payload: {
            stateVersion: live.stateVersion,
            decision: 'allow_once',
            fingerprint: tool.fingerprint,
            acceptedChanges: tool.binding,
          },
          headers: { host: '127.0.0.1:8765', 'x-canvas': 'test', 'idempotency-key': randomUUID() },
        })
        if (reply.statusCode === 200) permissions.push(tool)
        else assert.equal(reply.json().error, 'STALE_DECISION')
      }
      await pause(15)
    }
    assert.fail(store.get(r.id).phase)
  }
  return { api, graph, store, calls, put, disk, submit, awaitRun, permissions, peak: () => peak }
}
test('V25 parallel siblings do not receive the other edit, one approval applies and undoes both files', async (t) => {
  const { submit, awaitRun, calls, graph, api, disk, peak } = await fixture(t, { sync: true })
  const g = graph()
  conf(g, 'input').targets = ['sum']
  const r = await awaitRun(await submit(g))
  assert.equal(r.state, 'waiting_approval', r.reason)
  assert.equal(peak(), 2)
  for (const req of calls) {
    if (req.task === 'review') assert.doesNotMatch(req.instruction, /Required test IDs/)
    else assert.match(req.instruction, /Required test IDs: \["sum"\]/)
  }
  const edits = calls.filter((r) => !r.task)
  assert.equal(edits.length, 2)
  for (const req of edits) {
    assert.match(req.instruction, /addition operator/)
    assert.doesNotMatch(req.instruction, /diff --git/)
  }
  assert.notEqual(edits[0].cwd, edits[1].cwd)
  assert.equal(r.team?.selected, 'combined')
  assert.deepEqual(await disk(), [original, suite])
  const body = approval(r)
  const receipt = await api(pathOf(r) + '/apply', body)
  assert.equal(receipt.state, 'applied')
  assert.equal(receipt.postTest, 'passed')
  assert.equal((await api(pathOf(r) + '/apply', body)).id, receipt.id)
  assert.deepEqual(await disk(), [corrected, expanded])
  const undo = await api('/receipts/' + receipt.id + '/undo', { version: receipt.version })
  assert.equal(undo.state, 'undone')
  assert.deepEqual(await disk(), [original, suite])
})
test('V25 a patch reference serializes only the dependent agent and supplies actual read-only data', async (t) => {
  const { submit, awaitRun, calls, graph, peak } = await fixture(t)
  const g = graph()
  g.edges.push({ from: 'fix.patch', to: 'spec.reference' })
  const r = await awaitRun(await submit(g))
  assert.equal(r.state, 'waiting_approval', r.reason)
  assert.match(calls[2].instruction, /diff --git/)
  assert.match(calls[2].instruction, /x \+ y/)
  assert.deepEqual(calls[2].readOnly, ['sum.mjs'])
  assert.equal(peak(), 1)
  assert.ok(
    r.trace!.findIndex((e) => e.id === 'fix' && e.state === 'completed') <
      r.trace!.findIndex((e) => e.id === 'spec' && e.state === 'running'),
  )
})
test('Split authors supply only explicitly wired patches with per-attempt evidence and rerun dependencies', async t => {
  const { submit, awaitRun, graph, api, calls, put } = await fixture(t, { split: true })
  const g = graph()
  conf(g,'workspace').files!.push('other.mjs')
  await put('other.mjs','export const value = 4\n')
  g.edges.push({from:'fix.patch',to:'spec.reference'})
  const partition = distribute(g, 'fix', [1, 2])
  const split = partition.graph
  const second = partition.roles[1].id
  const first = await awaitRun(await submit(split))
  assert.equal(first.state, 'waiting_approval', first.reason)
  const testRequest = () => calls.findLast(req => !req.task && req.readOnly?.includes('sum.mjs') &&
    req.readOnly.includes('other.mjs'))!
  assert.match(testRequest().instruction, /Read-only reference patch from fix /)
  assert.doesNotMatch(testRequest().instruction, /value = 5/)
  const rerun = { parentId:first.id, from:[second], intent:'compare', stateVersion:first.stateVersion }
  assert.ok((await api('/flows/plan',{graph:split,rerun})).reuse.includes('spec'))
  split.edges.unshift({from:second+'.patch',to:'spec.reference'})
  const plan = await api('/flows/plan', {graph:split,rerun})
  assert.deepEqual(plan.roles.find((role:{id:string}) => role.id === 'spec').references,
    ['fix.patch', second+'.patch'])
  assert.ok(plan.rerun.includes('spec'))
  const result = await awaitRun(await submit(split,{rerun}))
  assert.equal(result.state,'waiting_approval',result.reason)
  const roles = result.team!.roles, request = testRequest()
  assert.equal(roles.fix.sourceAttempt,first.team!.roles.fix.attemptId)
  assert.equal(roles.spec.sourceAttempt,undefined)
  assert.deepEqual(request.readOnly?.sort(),['other.mjs','sum.mjs'])
  assert.match(request.instruction,/value = 5/)
  assert.match(request.instruction,/x \+ y/)
  assert.equal(request.instruction.match(/Read-only reference patch from/g)?.length,2)
  assert.deepEqual(roles.spec.referenceDelivery,{
    attempt:roles.spec.attemptId,
    sources:['fix',second].map(id => ({
      id, attempt:roles[id].attemptId, hash:roles[id].patchHash, bytes:Buffer.byteLength(roles[id].patch!),
    })),
  })
  const live = await api(pathOf(result)+'/live')
  const sent = live.events.find((row:{kind:string;role:string})=>row.kind==='send'&&row.role==='spec')
  assert.ok(sent.from.includes('fix')&&sent.from.includes(second))
  assert.doesNotMatch(JSON.stringify(sent),/diff --git|value = 5/)
})
test('V99 review ports isolate request, plan, both patches, checked candidate and approval input', async (t) => {
  const { submit, awaitRun, graph, api, calls, put, permissions, disk } = await fixture(t)
  const g = graph()
  const targets = [
    'input.request',
    'plan.plan',
    'fix.patch',
    'spec.patch',
    'check.candidate',
    'check.checks',
    'check.finalChecks',
  ]
  for (const [i, target] of targets.entries()) {
    const id = 'reader' + i
    g.nodes.push(makeNode('Agent', id, 0, 0, { role: 'review', provider: 'gemini', model: id }))
    g.edges.push({ from: target, to: id + '.target' }, { from: id + '.findings', to: 'approval.reviews' })
  }
  g.maxCalls = 20
  const r = await awaitRun(await submit(g))
  assert.equal(r.state, 'waiting_approval', r.reason)
  assert.equal(r.team!.reviews.length, 8)
  assert.equal(new Set(r.team!.reviews.map((x) => x.targetHash)).size, 8)
  const files = (model: string) => calls.find((c) => c.model === model)!.files
  assert.deepEqual(
    files('reader0').map((f) => f.path),
    ['request.txt'],
  )
  assert.deepEqual(
    files('reader1').map((f) => f.path),
    ['plan.plan.txt'],
  )
  assert.deepEqual(
    files('reader2').map((f) => f.path),
    ['fix.patch'],
  )
  assert.match(files('reader3')[0].content, /zero/)
  assert.deepEqual(
    files('reader4').map((f) => f.path),
    ['sum.mjs', 'sum.test.mjs'],
  )
  assert.deepEqual(
    files('reader5').map((f) => f.path),
    ['checks.json'],
  )
  assert.deepEqual(
    files('reader6').map((f) => f.path),
    ['finalChecks.json'],
  )
  await put('sum.mjs', original + '// local note\n')
  await api(pathOf(r) + '/prepare', { stateVersion: r.stateVersion })
  const r2 = await awaitRun(r)
  assert.equal(r2.state, 'waiting_approval', r2.reason)
  assert.equal(r2.generation!, r.generation! + 1)
  assert.ok(
    permissions.some((p) => p.stage === 'review' && p.sensitive && p.reviewPatch?.includes('local note')),
  )
  assert.equal(calls.filter((c) => c.model === 'reader4').length, 1)
  assert.equal(calls.filter((c) => c.model === 'reader6').length, 2)
  assert.notEqual(r2.team!.reviewTarget, r.team!.reviewTarget)
  await api(pathOf(r) + '/apply', approval(r), 409)
  assert.deepEqual(await disk(), [original + '// local note\n', suite])
})
test('V98 same writers with conflicting effects stop integration before inspection or review', async (t) => {
  const { graph, submit, awaitRun, permissions, disk } = await fixture(t, { conflict: true })
  const g = graph('best-of-n')
  conf(g, 'check').mode = 'integrate'
  conf(g, 'B').model = 'alternate'
  const r = await awaitRun(await submit(g))
  assert.equal(r.state, 'stopped')
  assert.equal(r.reason, 'AGENT_CONFLICT')
  assert.equal(r.team!.candidates[0].conflict!.path, 'sum.mjs')
  assert.equal(permissions.length, 0)
  assert.deepEqual(await disk(), [original, suite])
})
test('V100 a changed graph, approval data or reviewer identity cannot apply a previously valid result', async (t) => {
  const { graph, submit, awaitRun, api, store, disk } = await fixture(t)
  const r = await awaitRun(await submit(graph('plan-and-code')))
  assert.equal(r.state, 'waiting_approval', r.reason)
  const changed = structuredClone(r.input)
  changed.graph!.edges = changed.graph!.edges.filter((e) => e.to !== 'apply.checks')
  const tampered = store.revise(r.id, { input: changed })
  await api(pathOf(r) + '/apply', approval(tampered), 409)
  const second = store.revise(r.id, { input: r.input, team: { ...r.team!, selected: 'other' } })
  await api(pathOf(r) + '/apply', approval(second), 409)
  const roles = structuredClone(r.team!.roles)
  roles.review.identity = 'stale'
  const last = store.revise(r.id, { team: { ...r.team!, roles } })
  await api(pathOf(r) + '/apply', approval(last), 409)
  assert.deepEqual(await disk(), [original, suite])
})
test('V55 changing editor capability or disconnecting human approval blocks invocation', async (t) => {
  const { graph, api, calls, disk } = await fixture(t)
  for (const readOnly of [true, false]) {
    const g = graph()
    if (readOnly) conf(g, 'fix').readOnly = true
    else g.edges = g.edges.filter((e) => e.to !== 'apply.approval')
    const expected = analyze(g)
    assert.equal(expected.allowed, false)
    assert.ok(
      expected.errors.some(
        (e) =>
          e.code === (readOnly ? 'READ_ONLY_AGENT' : 'MISSING_INPUT') &&
          e.port === (readOnly ? 'patch' : 'approval'),
      ),
    )
    for (const path of ['/flows/plan', '/flows/run']) {
      const actual = await api(path, { graph: g, planHash: '0'.repeat(64), allowSend: true }, 409)
      assert.deepEqual(actual.errors, expected.errors)
    }
  }
  assert.equal(calls.length, 0)
  assert.deepEqual(await disk(), [original, suite])
})
test('V24 unsupported nodes, incompatible ports, cycles and bypasses fail identically before dispatch', async (t) => {
  const { graph, calls, api } = await fixture(t)
  const g = graph()
  for (const next of [
    { ...g, nodes: [...g.nodes, { id: 'bad', kind: 'Retry', label: 'retry', config: {}, x: 0, y: 0 }] },
    { ...g, edges: g.edges.filter((e) => e.to !== 'approval.reviews') },
    {
      ...g,
      edges: [
        ...g.edges,
        { from: 'spec.patch', to: 'fix.reference' },
        { from: 'fix.patch', to: 'spec.reference' },
      ],
    },
    { ...g, edges: g.edges.map((e) => (e.to === 'apply.approval' ? { ...e, from: 'review.findings' } : e)) },
  ]) {
    const actual = await api('/flows/run', { graph: next, planHash: '0'.repeat(64), allowSend: true }, 409)
    assert.deepEqual(actual.errors, analyze(next).errors)
  }
  assert.equal(calls.length, 0)
})
test('Shared defaults keep mandatory hooks, omit optional resources, and bind only the pinned values', async t=>{
  const {api,graph}=await fixture(t)
  const g=graph()
  const n=g.nodes.find(n=>n.id==='fix')!
  const config={settingsLayer:'project',modelDefault:'codex=example-model',
    context:'private',optionalHooks:true,hooks:['optional'],skills:['manual']}
  const {id,version,digest}=await api('/setting-versions',{name:'team',previous:0,config})
  const source=makeNode('Settings','base',0,0)
  source.config={...config,settingsLayer:'project',settingPin:{id,version,digest},
    autoDefault:'project',autoTargets:['fix']}
  g.nodes.push(source)
  g.edges.push({from:'base.settings',to:'fix.settings'})
  Object.assign(n.config,{inheritance:'empty',modelMode:'inherit',model:'example-model'})
  const plan=await api('/flows/plan',{graph:g})
  const role=plan.roles.find((r:{id:string})=>r.id==='fix')
  assert.deepEqual(role.skills,[])
  assert.deepEqual(role.hooks,[])
  assert.deepEqual(role.settingOrigins.context,[])
  assert.deepEqual(role.settingOrigins.model,['base v1'])
  source.config.context='modified'
  assert.equal((await api('/flows/plan',{graph:g},409)).error,'SETTING_VERSION_CHANGED')
  source.config.context=config.context
  n.config.hooksMode='inherit'
  const fake={input:{graph:g},team:{roles:{fix:{id:'fix',hooks:['optional']}}}} as unknown as Run
  assert.equal(canDisableHooks(fake),true)
  assert.deepEqual(effectiveSettings(g,n).shared('hooks'),['optional'])
  g.nodes.push(makeNode('Settings','required',0,0,{hooks:['must-run']}))
  g.edges.push({from:'required.settings',to:'fix.settings'})
  n.config.hooksMode='default'
  n.config.hooks=['direct']
  assert.deepEqual(effectiveSettings(g,n).shared('hooks'),['must-run','direct'])
  n.config.hooksMode='empty'
  assert.deepEqual(effectiveSettings(g,n).shared('hooks'),['must-run'])
  assert.equal(canDisableHooks(fake),false)
})

test('V54 read-only plan and reviews have no apply route, limit concurrency and run pinned hooks after consent', async (t) => {
  const { graph, submit, awaitRun, peak, api, permissions, put } = await fixture(t)
  const g = graph('local-to-review')
  const dir = conf(g, 'workspace').dir!
  await mkdir(join(dir, '.agents', 'hooks'), { recursive: true })
  await put(
    '.agents/hooks.json',
    JSON.stringify({ hooks: [{ name: 'limit', event: 'beforeModel', script: 'hooks/limit.mjs' }] }),
  )
  await put('.agents/hooks/limit.mjs', "export default ({provider}) => provider === 'ollama'")
  conf(g, 'plan').hooks = ['limit']
  g.maxParallel = 1
  const r = await awaitRun(await submit(g))
  assert.equal(r.state, 'report_ready', r.reason)
  assert.equal(r.hookEvents?.length, 1)
  assert.equal(peak(), 1)
  assert.equal(permissions.length, 0)
  assert.equal(r.team?.calls, 3)
  assert.equal(r.patchHash, undefined)
  await api(pathOf(r) + '/apply', {}, 403)
})

test('P4-2 restores upstream bytes into fresh workspaces, invalidates only dependents and detects tampering', async (t) => {
  const { api, awaitRun, submit, graph, permissions, store } = await fixture(t)
  const g = graph()
  const parent = await awaitRun(await submit(g))
  assert.equal(parent.state, 'waiting_approval', parent.reason)
  const source = { parentId: parent.id, from: ['review'] }
  const rerun = { ...source, intent: 'compare', stateVersion: parent.stateVersion }
  for (const incomplete of [{ ...source, stateVersion: parent.stateVersion }, { ...source, intent: 'compare' }]) {
    assert.equal((await api('/flows/plan', { graph: g, rerun: incomplete }, 409)).error, 'RERUN_INTENT_REQUIRED')
  }
  const stale = { ...rerun, stateVersion: parent.stateVersion - 1 }
  assert.equal((await api('/flows/plan', { graph: g, rerun: stale }, 409)).error, 'STALE_RUN')
  conf(g, 'review').model = 'new-local'
  const preview = await api('/flows/plan', { graph: g, rerun })
  assert.deepEqual(preview.reuse.sort(), ['fix', 'plan', 'spec'])
  assert.equal(preview.plannedCalls, 1)
  const next = await awaitRun(await submit(g, { rerun }))
  assert.equal(store.get(parent.id).state, 'waiting_approval')
  assert.equal(store.get(parent.id).stateVersion, parent.stateVersion)
  assert.deepEqual(store.get(parent.id).review, parent.review)
  assert.equal(next.parentId, parent.id)
  assert.equal(next.state, 'waiting_approval', next.reason)
  assert.equal(next.team?.calls, 1)
  assert.equal(next.team!.roles.fix.sourceAttempt, parent.team!.roles.fix.attemptId)
  assert.notEqual(next.team!.roles.fix.workspace, parent.team!.roles.fix.workspace)
  assert.equal(await readFile(join(next.team!.roles.fix.workspace!, 'sum.mjs'), 'utf8'), corrected)
  assert.equal(permissions.length, 1)
  assert.notEqual(next.review!.reviewHash, parent.review!.reviewHash)
  const compareNext = { parentId: next.id, intent: 'compare', stateVersion: next.stateVersion }
  const same = await awaitRun(await submit(g, { rerun: { ...compareNext, from: ['approval'] } }))
  assert.equal(same.state, 'waiting_approval', same.reason)
  assert.equal(same.team!.calls, 0)
  assert.notEqual(same.review!.reviewHash, next.review!.reviewHash)
  const other = { ...compareNext, from: ['fix'] }
  assert.deepEqual((await api('/flows/plan', { graph: g, rerun: other })).reuse.sort(), ['plan', 'spec'])
  g.edges.push({ from: 'fix.patch', to: 'spec.reference' })
  assert.deepEqual((await api('/flows/plan', { graph: g, rerun: other })).reuse, ['plan'])
  g.edges.pop()
  const old = parent.team!.roles.fix.attemptId
  const asset = store.read<{ edits: { content: string }[] }>('agent-patch', old)
  asset.edits[0].content += '//corrupt\n'
  store.save('agent-patch', old, asset)
  assert.equal((await api('/flows/plan', { graph: g, rerun }, 409)).error, 'DAMAGED_ROLE_EVIDENCE')
})
test('DEV-26 · AI file groups remain a reviewable partition inside the original scope and budget', async (t) => {
  const { graph, api, submit, awaitRun } = await fixture(t, { split: true })
  const g = graph('fix-and-test')
  const ws = conf(g, 'workspace')
  ws.files!.push('other.mjs')
  await writeFile(join(ws.dir!, 'other.mjs'), 'export const value = 4\n')
  const plan = leadPlan(g, 'fix')
  const preview = await api('/flows/plan', { graph: plan })
  assert.equal(preview.roles.length, 1)
  assert.equal(preview.roles[0].nodeRole, 'plan')
  const result = distribute(g, 'fix', [1, 2], 1)
  assert.equal(result.graph.maxCalls, g.maxCalls - 1)
  const expanded = await api('/flows/plan', { graph: result.graph })
  const parts = expanded.roles.filter((r: { nodeRole: string }) => r.nodeRole === 'code')
  assert.equal(parts.length, 2)
  assert.deepEqual(
    parts
      .map((r: { writePaths: string[] }) => r.writePaths)
      .flat()
      .sort(),
    ['other.mjs', 'sum.mjs'],
  )
  assert.throws(() => distribute(g, 'fix', [1, 13]))
  assert.throws(() => distribute(g, 'fix', ['other.mjs', 2]))
  assert.throws(() => distribute({ ...g, maxCalls: 4 }, 'fix', [1, 2], 1))
  const r = await awaitRun(await submit(result.graph))
  assert.equal(r.state, 'waiting_approval', r.reason || JSON.stringify(r.team?.roles))
  const receipt = await api(pathOf(r) + '/apply', approval(r))
  assert.equal(receipt.postTest, 'passed')
  const read = (name: string) => readFile(join(ws.dir!, name), 'utf8')
  assert.equal(await read('other.mjs'), 'export const value = 5\n')
  assert.equal(await read('sum.mjs'), corrected)
  await api('/receipts/' + receipt.id + '/undo', { version: receipt.version })
  assert.equal(await read('other.mjs'), 'export const value = 4\n')
  assert.equal(await read('sum.mjs'), original)
})
test('V22 · graph honors a role output ceiling with model binding', async (t) => {
  const { graph, api, submit, awaitRun, calls } = await fixture(t)
  const g = graph('local-to-review')
  const role = conf(g, 'plan')
  role.outputTokens = 512
  const r = await awaitRun(await submit(g))
  assert.equal(r.state, 'report_ready', r.reason)
  assert.ok(calls.some((c) => c.task === 'plan' && c.outputTokens === 512))
  role.effort = 'high'
  await api('/flows/plan', { graph: g }, 409)
})
test('V26 · live Human branch waits without spending a call, validates generation and accepts only one answer', async (t) => {
  const { api, graph, submit, awaitRun, calls } = await fixture(t)
  const g = graph('branch')
  conf(g, 'choice').duringRun = true
  await api('/flows/plan', { graph: g, answers: { choice: '구현' } }, 409)
  const run = await submit(g)
  const path = pathOf(run),
    deadline = Date.now() + 10000
  let q
  while (!(q = (await api(path)).team.human?.choice)) {
    assert.ok(Date.now() < deadline, 'waiting for human node')
    await pause(25)
  }
  assert.equal(calls.length, 0)
  const input = { node: 'choice', questionId: q.questionId, answer: '구현' }
  await api(path + '/human', { ...input, answer: 'unlisted' }, 400)
  await api(path + '/human', { ...input, questionId: randomUUID() }, 409)
  const key = randomUUID()
  await api(path + '/human', input, 200, key)
  await api(path + '/human', input, 200, key)
  await api(path + '/human', input, 409)
  const done = await awaitRun(run)
  assert.equal(done.state, 'report_ready', done.reason)
  assert.equal(done.team!.roles.coverage.reason, 'BRANCH_NOT_SELECTED')
  assert.equal(calls.length, 1)
})
test('V26 answer and text branches skip the other action, required failed dependencies stay blocked', async (t) => {
  const { api, graph, awaitRun, submit, calls } = await fixture(t)
  const g = graph('branch')
  await api('/flows/plan', { graph: g }, 409)
  for (const choice of ['구현', '테스트']) {
    const r = await awaitRun(await submit(g, { answers: { choice } }))
    assert.equal(r.team!.calls, 1)
    assert.equal(r.team!.roles[choice === '구현' ? 'coverage' : 'review'].reason, 'BRANCH_NOT_SELECTED')
    assert.equal(r.state, 'report_ready', r.reason)
  }
  assert.equal(calls.length, 2)
  const g2 = graph()
  g2.nodes.push(makeNode('Condition', 'select', 0, 0, { op: 'contains', value: 'unrelated' }))
  g2.edges.push({ from: 'input.request', to: 'select.source' }, { from: 'select.yes', to: 'spec.when' })
  const r = await awaitRun(await submit(g2))
  assert.equal(r.state, 'stopped')
  assert.equal(r.team!.candidates.length, 0)
})
test('V26 first_succeeded locks the verified winner, late candidate cannot be selected', async (t) => {
  const { api, graph, awaitRun, submit } = await fixture(t, { slow: 'slow' })
  const g = graph('best-of-n')
  conf(g, 'check').join = 'first_succeeded'
  conf(g, 'B').model = 'slow'
  const r = await awaitRun(await submit(g))
  assert.equal(r.state, 'waiting_approval', r.reason)
  assert.equal(r.team?.winner, 'A')
  assert.equal(r.team?.selected, 'A')
  assert.equal(r.team!.candidates.filter((c) => c.state === 'passed').length, 1)
  await api(pathOf(r) + '/prepare', { stateVersion: r.stateVersion, candidate: 'B' }, 409)
})
const proofGraph = (g: Graph, limit = 1) => {
  Object.assign(conf(g, 'check'), {
    redGreen: true,
    testId: 'zero',
    assertion: 'assert.equal(sum(0,4),4)',
    expected: '4',
  })
  g.nodes.push(makeNode('Retry', 'retry', 0, 0, { limit, role: 'auto' }))
  g.edges.push({ from: 'retry.policy', to: 'check.retry' })
  return g
}
test('P4-2 file-specific assertions and imports invalidate reused writers and update host plans', async t=>{
  const {api,graph,submit,awaitRun}=await fixture(t)
  const g=proofGraph(graph(),0)
  const parent=await awaitRun(await submit(g))
  assert.equal(parent.state,'waiting_approval',parent.reason)
  const rerun={parentId:parent.id,from:['review'],intent:'compare',stateVersion:parent.stateVersion}
  for(const extra of [{proofRows:'sum.test.mjs | other | assert.equal(sum(2,3),5) | 5'},{testModule:'sum.mjs'}]){
    const changed=structuredClone(g)
    Object.assign(conf(changed,'check'),extra)
    const plan=await api('/flows/plan',{graph:changed,rerun})
    assert.equal(plan.reuseChecks,false)
    assert.deepEqual(plan.reuse,[])
    assert.ok(plan.rerun.includes('spec')&&plan.rerun.includes('fix'))
  }
  g.nodes=g.nodes.filter(n=>n.id!=='plan')
  g.edges=g.edges.filter(w=>!w.from.startsWith('plan.')&&!w.to.startsWith('plan.'))
  for(const role of ['fix','spec'])g.edges.push({from:'input.request',to:role+'.request'})
  conf(g,'workspace').create=['new.test.mjs']
  conf(g,'spec').paths=['new.test.mjs']
  conf(g,'check').proofRows='new.test.mjs | other | assert.equal(sum(2,3),5) | 5 | sum.mjs'
  const {hostPlan}=await api('/flows/plan',{graph:g})
  assert.deepEqual(hostPlan.check.tests,['new.test.mjs','sum.test.mjs'])
  assert.deepEqual(hostPlan.expected,[{assertion:'assert.equal(sum(2,3),5)',value:'5'}])
})
test('P4-3 and V27 a real assertion fails on base, one code repair passes all four checks', async (t) => {
  const { graph, submit, awaitRun, calls, disk, permissions, api, store } = await fixture(t, { wrong: 1 })
  const r = await awaitRun(await submit(proofGraph(graph())))
  assert.equal(r.state, 'waiting_approval', r.reason)
  assert.equal(r.team!.rounds?.[0].reason, 'GREEN_NOT_PROVEN')
  assert.deepEqual(
    r.check?.redGreen?.map((p) => [p.step, p.status]),
    ['base', 'red', 'green', 'regression'].map((k) => [k, 'passed']),
  )
  assert.equal(permissions.length, 2)
  assert.equal(calls.filter((r) => !r.task && r.readOnly?.includes('sum.mjs')).length, 1)
  assert.equal(calls.filter((r) => r.instruction.includes('Previous proposal and host failure')).length, 1)
  const rerun = { parentId: r.id, from: ['review'], intent: 'replace', stateVersion: r.stateVersion }
  const g = proofGraph(graph())
  const previousApproval = approval(r)
  await api('/flows/plan', { graph: g, rerun })
  assert.equal(store.get(r.id).state, 'waiting_approval')
  const replay = await awaitRun(await submit(g, { rerun }))
  const closed = store.get(r.id)
  assert.equal(closed.state, 'superseded')
  assert.equal(closed.supersededBy, replay.id)
  assert.equal(closed.review, undefined)
  assert.equal(replay.parentId, r.id)
  if(process.env.DAYDREAM_M6==='1'&&process.env.DAYDREAM_M7!=='1')
    assert.equal((await api(pathOf(r)+'/apply',previousApproval,403)).error,'M6_ORIGINAL_DISABLED')
  else await api(pathOf(r) + '/apply', previousApproval, 409)
  assert.equal((await api('/flows/plan', { graph: g, rerun }, 409)).error, 'STALE_RUN')
  assert.equal(replay.team?.calls, 1)
  assert.equal(replay.state, 'waiting_approval', replay.reason)
  assert.equal(replay.team!.roles.fix.sourceAttempt, r.team!.roles.fix.attemptId)
  assert.deepEqual(await disk(), [original, suite])
})
test('P4-3 a changed assertion cannot claim a Red → Green pass', async (t) => {
  const { graph, submit, awaitRun } = await fixture(t, {
    testBody: expanded.replace('sum(0,4),4', 'sum(0,0),0'),
  })
  const r = await awaitRun(await submit(proofGraph(graph(), 0)))
  assert.equal(r.state, 'stopped')
  assert.equal(r.reason, 'ASSERTION_CHANGED')
  assert.equal(r.team!.calls, 3)
})
test('V27 stop identical patches and honor remaining model call budget', async (t) => {
  const { graph, submit, awaitRun } = await fixture(t, { wrong: 100 })
  for (const budget of [4, 12]) {
    const g = proofGraph(graph(), 3)
    g.maxCalls = budget
    const r = await awaitRun(await submit(g))
    assert.equal(r.state, 'stopped', r.reason)
    assert.equal(r.team!.calls, budget === 4 ? 3 : 4)
    assert.ok(
      r.trace?.some((x) => x.id === 'retry' && x.state === 'stopped' &&
        x.detail === 'combined · ' + (budget === 4 ? 'BUDGET_EXHAUSTED' : 'REPEATED_FAILURE')),
      JSON.stringify(r.trace?.slice(-2)),
    )
  }
})
test('V29 pinned memory reaches only its assigned agent and is excluded after forgetting', async (t) => {
  const { api, graph, awaitRun, submit, calls } = await fixture(t)
  const g = graph(),
    dir = conf(g, 'workspace').dir!
  const pin = await api('/flows/memory/pin', {
    dir,
    text: 'PROJECT_CONSTANT',
    source: 'docs/policy.md',
    roles: ['code'],
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  })
  g.nodes.push(makeNode('Settings', 'rules', 0, 0, { memoryIds: [pin.id] }))
  const wire = { from: 'rules.settings', to: 'spec.settings' }
  g.edges.push(wire)
  await api('/flows/plan', { graph: g }, 409)
  wire.to = 'fix.settings'
  const r = await awaitRun(await submit(g))
  assert.equal(r.state, 'waiting_approval', r.reason)
  assert.equal(calls.filter((c) => c.instruction.includes('PROJECT_CONSTANT')).length, 1)
  await api('/flows/memory/forget', { dir, id: pin.id })
  assert.equal((await api(pathOf(r) + '/apply', approval(r), 409)).error, 'MEMORY_UNAVAILABLE')
  assert.deepEqual((await api('/flows/memory/list', { dir })).items, [])
  await api('/flows/plan', { graph: g }, 409)
})

test('V26 a failed candidate can be inspected on the failure branch but never applied', async (t) => {
  const { graph, submit, awaitRun, calls, disk } = await fixture(t, { wrong: 10 })
  const g = graph()
  g.nodes.push(makeNode('Condition', 'triage', 0, 0, { op: 'failed' }))
  g.edges = g.edges.filter((e) => e.to !== 'review.target')
  g.edges.push(
    { from: 'check.checks', to: 'triage.source' },
    { from: 'triage.yes', to: 'review.when' },
    { from: 'check.candidate', to: 'review.target' },
  )
  const result = await awaitRun(await submit(g))
  assert.equal(result.state, 'stopped', result.reason)
  assert.equal(result.check?.status, 'failed')
  assert.match(
    calls.find((c) => c.task === 'review')!.files.find((f) => f.path === 'sum.mjs')!.content,
    /x \* y/,
  )
  assert.deepEqual(await disk(), [original, suite])
  assert.equal(result.receiptId, undefined)
})
test('V26 approval honors conditional reviews on the verified candidate and skips the failure branch', async (t) => {
  const { graph, submit, awaitRun, api, calls } = await fixture(t)
  const g = graph()
  g.nodes.push(
    makeNode('Condition', 'ship', 0, 0, { op: 'passed' }),
    makeNode('Agent', 'triage', 0, 0, { role: 'review', provider: 'gemini', model: 'failure' }),
  )
  g.edges.push(
    { from: 'check.checks', to: 'ship.source' },
    { from: 'ship.no', to: 'triage.when' },
    { from: 'ship.yes', to: 'review.when' },
    { from: 'check.checks', to: 'triage.target' },
    { from: 'triage.findings', to: 'approval.reviews' },
  )
  const r = await awaitRun(await submit(g))
  assert.equal(r.state, 'waiting_approval', r.reason)
  assert.equal(r.team!.roles.triage.reason, 'BRANCH_NOT_SELECTED')
  assert.equal(
    calls.some((r) => r.model === 'failure'),
    false,
  )
  const applied = await api(pathOf(r) + '/apply', approval(r))
  assert.equal(applied.state, 'applied')
})
test('P4-3 rejects import failures and old test IDs, V27 does not retry after refusal', async (t) => {
  const broken = await fixture(t, { testBody: expanded + "import './missing.mjs'\n" })
  const g = proofGraph(broken.graph(), 0)
  const r = await broken.awaitRun(await broken.submit(g))
  assert.equal(r.state, 'stopped')
  assert.equal(r.reason, 'ASSERTION_CHANGED')
  const normal = await fixture(t, { wrong: 1 })
  const p = proofGraph(normal.graph(), 0)
  conf(p, 'check').testId = 'sum'
  const prior = await normal.awaitRun(await normal.submit(p))
  assert.equal(prior.reason, 'TEST_ID_EXISTS')
  const retry = proofGraph(normal.graph(), 2)
  const result = await normal.awaitRun(await normal.submit(retry), async (current) => {
    await normal.api('/tool-requests/' + current.tool!.id + '/decision', {
      stateVersion: current.stateVersion,
      decision: 'deny',
      fingerprint: current.tool!.fingerprint,
    })
  })
  assert.equal(result.team?.calls, 3)
  assert.equal(result.reason, 'CHECK_DENIED')
  assert.equal(result.team?.rounds, undefined)
})
test('V73 a PC canvas reply is scoped to the exact question, accepted once and restores the independent test', async (t) => {
  const { graph, api, submit, awaitRun, calls, store } = await fixture(t, { ask: true })
  const g = graph()
  const source = await awaitRun(await submit(g))
  const writer = source.team!.roles.fix
  assert.equal(writer.state, 'question')
  assert.equal(source.team!.roles.spec.state, 'completed')
  const reply = {
    role: 'fix',
    questionId: writer.questionId,
    stateVersion: source.stateVersion,
    memo: 'Reply: add operands',
  }
  const body = { graph: g, rerun: { parentId: source.id, from: ['fix'] }, reply }
  const replacement = structuredClone(g)
  conf(replacement, 'fix').model = 'unauthorized'
  await api('/flows/plan', { ...body, graph: replacement }, 409)
  await api('/flows/plan', { ...body, reply: { ...reply, questionId: randomUUID() } }, 409)
  const { planHash, reuse } = await api('/flows/plan', body)
  assert.deepEqual(reuse.sort(), ['plan', 'spec'])
  const request = { ...body, planHash, allowSend: true },
    key = randomUUID()
  const child = await api('/flows/run', request, 200, key)
  assert.equal((await api('/flows/run', request, 200, key)).id, child.id)
  await api('/flows/run', request, 409)
  assert.equal(store.get(source.id).state, 'superseded')
  const result = await awaitRun(child)
  assert.equal(result.state, 'waiting_approval', result.reason)
  assert.equal(result.team!.roles.spec.sourceAttempt, source.team!.roles.spec.attemptId)
  assert.equal(calls.filter((x) => x.instruction.includes(reply.memo)).length, 1)
  assert.equal(calls.filter((x) => x.readOnly?.includes('sum.mjs')).length, 1)
})
test('V96 a local-only parent cannot widen a partial replay to external models', async (t) => {
  const { graph, api, submit, awaitRun, calls } = await fixture(t)
  const g = graph('local-to-review')
  g.localOnly = true
  for (const n of g.nodes)
    if (n.kind === 'Agent') Object.assign(n.config, { provider: 'ollama', model: 'local' })
  const source = await awaitRun(await submit(g))
  const before = calls.length
  g.localOnly = false
  Object.assign(conf(g, 'review'), { provider: 'codex', model: '' })
  assert.equal(
    (await api('/flows/plan', { graph: g, rerun: { parentId: source.id, from: ['review'] } }, 403)).error,
    'LOCAL_ONLY_REQUIRED',
  )
  assert.equal(calls.length, before)
})
test('V26 all_succeeded cannot accept an otherwise passing subset when one branch fails', async (t) => {
  const { graph, submit, awaitRun } = await fixture(t)
  const g = graph('best-of-n')
  conf(g, 'check').join = 'all_succeeded'
  conf(g, 'B').paths = ['sum.mjs']
  g.nodes.push(makeNode('Agent', 'failed', 0, 0, { role: 'plan', provider: 'gemini', model: 'other' }))
  g.edges.push(
    { from: 'input.request', to: 'failed.request' },
    { from: 'workspace.workspace', to: 'failed.workspace' },
    { from: 'failed.plan', to: 'B.plan' },
  )
  g.edges = g.edges.filter((e) => e.to !== 'B.request')
  conf(g, 'failed').instruction = 'simulate planner failure'
  const r = await awaitRun(await submit(g))
  assert.equal(r.state, 'stopped')
  assert.equal(r.team?.candidates.filter((x) => x.state === 'passed').length, 1)
})

test('V20 · five saved providers integrate code and new test, both reviews, one approval and Undo (fixture adapters)', async (t) => {
  const { submit, awaitRun, calls, graph, api, disk } = await fixture(t)
  const g = graph('five-providers')
  conf(g, 'plan').model = 'local-plan'
  conf(g, 'coverage').model = 'local-coverage'
  const saved = await api('/flows', { graph: g })
  const source = await api('/flows/' + saved.id)
  const r = await awaitRun(await submit(source.graph, { flowId: source.id, version: source.version }))
  assert.equal(r.state, 'waiting_approval', r.reason)
  assert.equal(calls.length, 5)
  const roles = r.team!.roles
  for (const [id, provider] of Object.entries({
    plan: 'ollama',
    fix: 'codex',
    spec: 'claude',
    review: 'gemini',
    coverage: 'lmstudio',
  })) {
    assert.equal(roles[id].provider, provider)
    assert.equal(roles[id].state, 'completed')
  }
  const reviews = calls.filter((x) => x.task === 'review')
  assert.equal(reviews.length, 2)
  assert.ok(reviews[0].targetHash)
  // The two roles attest to identical bytes using role-specific, non-interchangeable digests.
  assert.notEqual(reviews[1].targetHash, reviews[0].targetHash)
  assert.deepEqual(
    reviews.map((x) => x.targetHash).sort(),
    [roles.review.targetHash, roles.coverage.targetHash].sort(),
  )
  for (const req of reviews)
    assert.deepEqual(req.files.map((f) => f.content).sort(), [corrected, expanded].sort())
  assert.deepEqual(await disk(), [original, suite])
  const receipt = await api(pathOf(r) + '/apply', approval(r))
  assert.equal(receipt.state, 'applied')
  assert.equal(receipt.postTest, 'passed')
  assert.equal((await api(pathOf(r) + '/apply', approval(r))).id, receipt.id)
  assert.deepEqual(await disk(), [corrected, expanded])
  const undo = await api('/receipts/' + receipt.id + '/undo', { version: receipt.version })
  assert.equal(undo.state, 'undone')
  assert.deepEqual(await disk(), [original, suite])
})

test('V20 · LM Studio review alone can veto the five-provider changes without loss of the other verdict (fixtures)', async (t) => {
  const { submit, awaitRun, graph, disk } = await fixture(t, { vetoModel: 'local-coverage' })
  const g = graph('five-providers')
  conf(g, 'plan').model = 'local-plan'
  conf(g, 'coverage').model = 'local-coverage'
  const r = await awaitRun(await submit(g))
  assert.equal(r.state, 'review_blocked', r.reason)
  assert.equal(r.team!.roles.review.verdict, 'approved')
  assert.equal(r.team!.roles.coverage.verdict, 'changes_requested')
  assert.ok(!r.receiptId)
  assert.deepEqual(await disk(), [original, suite])
})

for (const blocked of [false, true]) {
  test(
    'V20 · four providers require Gemini review before approval · ' +
      (blocked ? 'veto' : 'apply and Undo') +
      ' (fixtures)',
    async (t) => {
      const { submit, awaitRun, calls, graph, disk, api } = await fixture(t, { blocked })
      const g = graph('four-providers')
      conf(g, 'plan').model = 'local-plan'
      const r = await awaitRun(await submit(g))
      assert.equal(calls.length, 4)
      assert.deepEqual(
        Object.values(r.team!.roles)
          .map((role) => role.provider)
          .sort(),
        ['claude', 'codex', 'gemini', 'ollama'],
      )
      assert.equal(r.team!.roles.review.provider, 'gemini')
      assert.deepEqual(await disk(), [original, suite])
      if (blocked) {
        assert.equal(r.state, 'review_blocked', r.reason)
        assert.equal(r.team!.roles.review.verdict, 'changes_requested')
        assert.ok(!r.receiptId)
        return
      }
      assert.equal(r.state, 'waiting_approval', r.reason)
      const rec = await api(pathOf(r) + '/apply', approval(r))
      assert.equal(rec.postTest, 'passed')
      assert.deepEqual(await disk(), [corrected, expanded])
      const undo = await api('/receipts/' + rec.id + '/undo', { version: rec.version })
      assert.equal(undo.state, 'undone')
      assert.deepEqual(await disk(), [original, suite])
    },
  )
}

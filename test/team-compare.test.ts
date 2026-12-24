import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { active, type Run } from '../shared/contracts.ts'
import type { ProviderRequest, Proposal } from '../daemon/provider-types.ts'
import { Engine } from '../daemon/engine.ts'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'

const original = 'export const answer = 41\n'
const extra = 'export const other = 0\n'
const solutions: Record<string, string> = {
  A: 'export const answer = 42\n',
  B: 'export const answer = 6 * 7\n',
}
async function create(t: TestContext, mode = 'both', options: object = {}) {
  const root = await mkdtemp(join(import.meta.dirname, 'ac-ab-'))
  const [home, dir, registry] = ['state', 'work', 'registry'].map((x) => join(root, x))
  for (const path of [home, dir, registry]) await mkdir(path)
  const files = ['a.mjs', 'b.mjs'],
    tests = ['a.test.mjs']
  await writeFile(join(dir, files[0]), original)
  await writeFile(join(dir, files[1]), extra)
  await writeFile(
    join(dir, tests[0]),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {answer} from './a.mjs'\ntest('answer',()=>assert.equal(answer,42))\n",
  )
  const store = new Store(home)
  const calls: ProviderRequest[] = []
  const model = async (req: ProviderRequest): Promise<Proposal> => {
    calls.push(req)
    if (req.task === 'review')
      return {
        edits: [],
        summary: 'Reviewed the code and tests.',
        verdict: 'approved',
        targetHash: req.targetHash,
        reviewedPaths: req.files.map((f) => f.path),
        findings: [],
      }
    if (mode === 'bad' && req.model === 'A') throw Error('TRUNCATED_OUTPUT')
    if (mode === 'question' && req.model === 'A' && !req.instruction.includes('value should be 42'))
      return { edits: [], summary: '', question: 'What should the value be?' }
    if (mode === 'slow' && req.model === 'B') {
      // Deliberately resolve after the cancellation, without respecting the result.
      await new Promise((resolve) => req.signal.addEventListener('abort', resolve, { once: true }))
      await wait(25)
    }
    return {
      edits: [
        { path: 'a.mjs', content: solutions[req.model!] },
        { path: 'b.mjs', content: 'export const other = ' + (req.model === 'A' ? 1 : 2) + '\n' },
      ],
      summary: 'Candidate ' + req.model,
    }
  }
  const engine = new Engine(store, home, model, registry),
    app = createServer(engine, 'test', () => assert.fail())
  t.after(async () => {
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  async function api(url: string, payload?: object, status = 200, key = randomUUID()) {
    const result = await app.inject({
      url: '/api' + url,
      method: payload ? 'POST' : 'GET',
      payload,
      headers: { host: '127.0.0.1:8765', 'idempotency-key': key, 'x-canvas': 'test' },
    })
    assert.equal(result.statusCode, status, url + ' ' + result.body.slice(0, 240))
    return result.json()
  }
  const selected = { dir, base: 'current', files, tests }
  const body = {
    ...selected,
    recipe: 'best-of-n',
    scope: 'applicable',
    expectedHash: (await api('/preview', selected)).baseHash,
    allowSend: true,
    goal: 'Fix answer',
    team: {
      roles: {
        A: { provider: 'claude', model: 'A' },
        B: { provider: 'codex', model: 'B' },
        review: { provider: 'gemini', model: 'R' },
      },
      ...options,
    },
  }
  const { planHash } = await api('/plan', body)
  const { id } = await api('/runs', { ...body, planHash })
  let decisions = 0
  async function settle(runId: string, early = false): Promise<Run> {
    const until = Date.now() + 45000
    while (Date.now() < until) {
      const r = store.get(runId)
      if (early && r.team?.canProceed && (r.state === 'running' || r.state === 'waiting_tool_approval'))
        return r
      if (!active.includes(r.state) && !engine.slots.has(runId)) return r
      if (mode === 'question' && r.state === 'running' && r.team?.roles.A?.state === 'question') {
        const path = '/runs/' + runId + '/live'
        const live = await api(path)
        const role = r.team.roles.A
        if (live.questions.some((q: {questionId:string}) => q.questionId === role.questionId)) {
          await api(path,{revision:live.revision,action:'deferRole',role:'A',
            attempt:role.attemptId,questionId:role.questionId})
        }
      }
      if (r.state === 'waiting_tool_approval' && r.tool) {
        const { tool } = r
        const decision = await app.inject({
          method: 'POST',
          url: '/api/tool-requests/' + tool.id + '/decision',
          headers: { host: '127.0.0.1:8765', 'x-canvas': 'test', 'idempotency-key': randomUUID() },
          payload: {
            stateVersion: r.stateVersion,
            fingerprint: tool.fingerprint,
            decision: 'allow_once',
            acceptedChanges: tool.binding,
          },
        })
        if (decision.statusCode === 200) decisions++
        else assert.equal(decision.json().error, 'STALE_DECISION')
      }
      await wait(22)
    }
    assert.fail('Run did not settle: ' + store.get(runId).phase)
  }
  async function select(run: Run, candidate: string, groupIds?: string[]) {
    await api('/runs/' + run.id + '/prepare', { stateVersion: run.stateVersion, candidate, groupIds })
    return settle(run.id)
  }
  const disk = () => Promise.all(files.map((x) => readFile(join(dir, x), 'utf8')))
  return { api, id, store, settle, calls, select, disk, checks: () => decisions }
}
const approval = (r: Run) => ({
  stateVersion: r.stateVersion,
  generation: r.generation,
  reviewHash: r.review!.reviewHash,
  postTest: true,
})
test('two winners remain independent, switching and narrowing the selection invalidate prior approvals', async (t) => {
  const { id, api, settle, select, disk, calls, checks } = await create(t, 'both', { minSuccess: 2 })
  const compared = await settle(id)
  assert.equal(compared.state, 'waiting_selection', compared.reason)
  assert.equal(compared.team!.candidates.length, 2)
  assert.equal(checks(), 2)
  const first = await select(compared, 'A')
  assert.equal(first.state, 'waiting_approval', first.reason)
  const winner = await select(first, 'B')
  assert.equal(winner.state, 'waiting_approval', winner.reason)
  assert.notEqual(first.team!.reviewTarget, winner.team!.reviewTarget)
  assert.equal(winner.generation, 2)
  await api('/runs/' + id + '/apply', approval(first), 409)
  const group = (name: string) =>
    winner.team!.candidates.find((c) => c.id === name)!.groups.find((g) => g.paths.includes('a.mjs'))!.id
  await api(
    '/runs/' + id + '/prepare',
    { stateVersion: winner.stateVersion, candidate: 'B', groupIds: [group('A')] },
    409,
  )
  const subset = await select(winner, 'B', [group('B')])
  assert.equal(subset.state, 'waiting_approval', subset.reason)
  assert.deepEqual(subset.review!.changed, ['a.mjs'])
  assert.equal(checks(), 3)
  assert.equal(subset.generation, 3)
  assert.equal(calls.filter((x) => x.task === 'review').length, 3)
  await api('/runs/' + id + '/apply', approval(winner), 409)
  assert.deepEqual(await disk(), [original, extra])
  const receipt = await api('/runs/' + id + '/apply', approval(subset))
  assert.equal(receipt.state, 'applied')
  assert.deepEqual(await disk(), [solutions.B, extra])
  assert.equal(receipt.groups.length, 1)
  await api('/receipts/' + receipt.id + '/undo', { version: receipt.version })
  assert.deepEqual(await disk(), [original, extra])
})
test('the surviving candidate can continue after its sibling emits truncated output', async (t) => {
  const { id, settle, api, select } = await create(t, 'bad')
  const r = await settle(id)
  assert.equal(r.state, 'waiting_selection')
  assert.equal(r.team!.roles.A.reason, 'TRUNCATED_OUTPUT')
  await api('/runs/' + id + '/prepare', { stateVersion: r.stateVersion, candidate: 'A' }, 409)
  const ready = await select(r, 'B')
  assert.equal(ready.state, 'waiting_approval', ready.reason)
})
test('V73 a fixed team question is accepted once and only for the previewed recipient', async (t) => {
  const { id, api, settle, calls } = await create(t, 'question')
  const source = await settle(id)
  const role = source.team!.roles.A
  assert.equal(role.state, 'question')
  const path = '/runs/' + id + '/retry'
  const answer = {
    role: 'A',
    memo: 'value should be 42',
    answerId: role.questionId,
    stateVersion: source.stateVersion,
  }
  const changed = { ...answer, assignment: { provider: 'codex', model: 'A' } }
  const { planHash } = await api(path + '/preview', answer)
  assert.equal((await api(path, { ...changed, planHash }, 409)).error, 'PLAN_CHANGED')
  const child = await api(path, { ...answer, planHash })
  const result = await settle(child.id)
  assert.equal(result.team!.roles.A.state, 'completed')
  assert.equal(result.team!.roles.B.sourceAttempt, source.team!.roles.B.attemptId)
  assert.equal(calls.filter((c) => c.instruction.includes(answer.memo)).length, 1)
  await api(path, { ...answer, planHash }, 409)
})
test('proceed waits for the loser to terminate and discards its late output', async (t) => {
  const { id, settle, api, store } = await create(t, 'slow')
  await api('/runs/' + id + '/proceed', { stateVersion: store.get(id).stateVersion }, 409)
  const early = await settle(id, true)
  assert.equal(early.team!.canProceed, true)
  await api('/runs/' + id + '/proceed', { stateVersion: early.stateVersion })
  const winner = await settle(id)
  assert.equal(winner.state, 'waiting_selection')
  assert.equal(winner.team!.roles.B.state, 'cancelled')
  assert.equal(winner.team!.roles.B.patch, undefined)
  assert.deepEqual(
    winner.team!.candidates.map((c) => c.id),
    ['A'],
  )
})
test('proceed also closes a pending check request for the losing candidate', async (t) => {
  const { id, settle, store, api } = await create(t)
  await settle(id, true)
  for (let i = 0; i < 80 && store.get(id).state !== 'waiting_tool_approval'; i++) await wait(20)
  const current = store.get(id)
  assert.equal(current.state, 'waiting_tool_approval')
  const tool = current.tool!
  await api('/runs/' + id + '/proceed', { stateVersion: current.stateVersion })
  await api(
    '/tool-requests/' + tool.id + '/decision',
    { decision: 'allow_once', fingerprint: tool.fingerprint, stateVersion: current.stateVersion },
    409,
  )
  const result = await settle(id)
  assert.equal(result.state, 'waiting_selection')
  assert.deepEqual(result.team!.candidates.map((c) => c.state).sort(), ['cancelled', 'passed'])
})

test('a limited parallel budget retains one call for mandatory review', async (t) => {
  const { id, settle, select, calls } = await create(t, 'both', { maxCalls: 2 })
  const comp = await settle(id)
  const available = comp.team!.candidates.find((c) => c.state === 'passed')!
  assert.equal(comp.team!.candidates.filter((c) => c.reason === 'BUDGET_EXHAUSTED').length, 1)
  const ready = await select(comp, available.id)
  assert.equal(ready.state, 'waiting_approval', ready.reason)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].task, 'review')
})
test('two inline comments reach A alone, B and its check are reused, reviewer feedback survives selection', async (t) => {
  const { api, id, settle, store, select, calls, checks } = await create(t)
  let run = await select(await settle(id), 'A')
  const prior = approval(run)
  const a = run.team!.roles.A
  const path = '/runs/' + id
  const body = {
    role: 'A',
    attemptId: a.attemptId,
    patchHash: a.patchHash,
    path: 'a.mjs',
    line: 1,
    side: 'new',
    text: 'direct value',
  }
  await api(path + '/comments', { ...body, stateVersion: run.stateVersion, line: 99 }, 409)
  for (const [side, text] of [
    ['new', 'direct value'],
    ['old', 'remove previous'],
  ]) {
    run = await api(path + '/comments', { ...body, side, text, stateVersion: run.stateVersion })
  }
  const retry = { stateVersion: run.stateVersion, role: 'A', memo: 'please revise' }
  const info = await api(path + '/retry/preview', retry)
  assert.equal(info.lineComments.length, 2)
  const key = randomUUID()
  const child = await api(path + '/retry', { ...retry, planHash: info.planHash }, 200, key)
  assert.equal((await api(path + '/retry', { ...retry, planHash: info.planHash }, 200, key)).id, child.id)
  assert.equal(store.get(id).state, 'superseded')
  await api(path + '/apply', prior, 409)
  const comparison = await settle(child.id)
  assert.equal(comparison.state, 'waiting_selection', comparison.reason)
  assert.equal(checks(), 3)
  assert.equal(calls.filter((c) => c.model === 'B').length, 1)
  const originalB = run.team!.roles.B,
    restoredB = comparison.team!.roles.B
  assert.equal(restoredB.sourceAttempt, originalB.attemptId)
  assert.notEqual(restoredB.attemptId, originalB.attemptId)
  assert.notEqual(restoredB.workspace, originalB.workspace)
  assert.equal(await readFile(join(restoredB.workspace!, 'a.mjs'), 'utf8'), solutions.B)
  for (const k of ['cwd', 'elapsedMs', 'usage', 'sessionId'] as const) assert.equal(restoredB[k], undefined)
  const writer = calls.filter((c) => c.model === 'A').at(-1)!
  assert.match(writer.instruction, /direct value/)
  assert.match(writer.instruction, /remove previous/)
  assert.ok(comparison.team!.comments.every((c) => c.stale))
  const ready = await select(comparison, 'A')
  assert.equal(ready.state, 'waiting_approval', ready.reason)
  assert.doesNotMatch(calls.at(-1)!.instruction, /direct value/)
  const target = '/runs/' + child.id + '/retry'
  const feedback = { stateVersion: ready.stateVersion, role: 'review', memo: 'verify numeric output' }
  const { planHash } = await api(target + '/preview', feedback)
  const again = await api(target, { ...feedback, planHash })
  const review = await select(await settle(again.id), 'A')
  assert.equal(review.state, 'waiting_approval', review.reason)
  assert.match(calls.at(-1)!.instruction, /verify numeric output/)
  assert.equal(checks(), 3)
})
test('P2-7 damaged sibling patch or check blocks retry before replacing a valid approval', async (t) => {
  const { api, id, settle, store, calls, select } = await create(t)
  const parent = await select(await settle(id), 'A')
  const sibling = parent.team!.roles.B
  const priorCalls = calls.length
  const path = '/runs/' + id + '/retry/preview'
  const input = { stateVersion: parent.stateVersion, role: 'A' }
  const asset = store.read<{ edits: { content: string }[] }>('agent-patch', sibling.attemptId)
  const corrupted = structuredClone(asset)
  corrupted.edits[0].content += '// unexpected extra edit'
  store.save('agent-patch', sibling.attemptId, corrupted)
  assert.equal((await api(path, input, 409)).error, 'DAMAGED_ROLE_EVIDENCE')
  store.save('agent-patch', sibling.attemptId, asset)
  const candidate = parent.team!.candidates.find((c) => c.id === 'B')!
  store.save('canvas-check', candidate.attemptId, 'wrong')
  assert.equal((await api(path, input, 409)).error, 'DAMAGED_CHECK_EVIDENCE')
  assert.equal(store.get(id).state, 'waiting_approval')
  assert.equal(calls.length, priorCalls)
})

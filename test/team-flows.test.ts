import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { Engine } from '../daemon/engine.ts'
import type { ProviderRequest, Proposal } from '../daemon/provider-types.ts'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { active, view, type ReceiptView, type Run, type TeamInput } from '../shared/contracts.ts'

const source = 'export const twice = n => n\n'
const fixed = 'export const twice = n => n * 2\n'
const suite = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { twice } from './x.mjs'",
  "test('positive', () => assert.equal(twice(3), 6))",
  '',
].join('\n')
const expanded = suite + "test('negative', () => assert.equal(twice(-2), -4))\n"
const roles = {
  plan: { provider: 'ollama', model: 'planner' },
  code: { provider: 'codex', model: 'coder' },
  test: { provider: 'claude', model: 'tester' },
  review: { provider: 'gemini', model: 'reviewer' },
  coverage: { provider: 'lmstudio', model: 'coverage' },
} satisfies TeamInput['roles']

type Mode =
  | 'parallel'
  | 'no-new-test'
  | 'wrong-answer'
  | 'empty-assertion'
  | 'cross-write'
  | 'blocked'
  | 'wrong-target'
  | 'normal'
async function fixture(t: TestContext, mode: Mode = 'normal') {
  const root = await mkdtemp(join(import.meta.dirname, 'ac-team-'))
  const [home, dir, registry] = ['home', 'project', 'registry'].map((s) => join(root, s))
  for (const folder of [home, dir, registry]) await mkdir(folder)
  const file = join(dir, 'x.mjs'),
    tests = join(dir, 'x.test.mjs')
  await writeFile(file, source)
  await writeFile(tests, suite)
  const disk = async () => [await readFile(file, 'utf8'), await readFile(tests, 'utf8')]
  const store = new Store(home)
  const calls: ProviderRequest[] = []
  const permissions: NonNullable<Run['tool']>[] = []
  const writers = Promise.withResolvers<void>()
  async function model(req: ProviderRequest): Promise<Proposal> {
    calls.push(req)
    req.onSession('fixture-' + calls.length)
    const meta = {
      actualModel: req.model,
      usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 2 },
    }
    if (req.task === 'plan')
      return {
        ...meta,
        edits: [],
        summary: calls.length === 1 ? 'Double n and check negatives.' : 'Both reports summarized.',
      }
    if (req.task === 'review') {
      const blocked = mode === 'blocked' && req.model === 'reviewer'
      return {
        ...meta,
        edits: [],
        verdict: blocked ? 'blocked' : 'approved',
        targetHash: mode === 'wrong-target' ? '0'.repeat(64) : req.targetHash,
        reviewedPaths: req.files.map((f) => f.path),
        summary: blocked
          ? 'Invalid input handling is missing.'
          : 'Reviewed twice and the expected results in the tests.',
        findings: blocked
          ? [
              {
                path: 'x.mjs',
                line: 1,
                severity: 'high',
                evidence: 'twice(null) returns zero.',
                owner: 'code',
                request: 'Reject invalid arguments.',
              },
            ]
          : [],
      }
    }
    if (mode === 'parallel') {
      // Neither writer can return until the other receives its own snapshot.
      if (calls.filter((c) => !c.task).length === 2) writers.resolve()
      await Promise.race([
        writers.promise,
        pause(8000, undefined, { ref: false }).then(() => {
          throw Error('SERIAL_WRITERS')
        }),
      ])
    }
    if (req.model === 'tester')
      return {
        ...meta,
        summary: 'Updated tests.',
        edits:
          mode === 'cross-write'
            ? [{ path: 'x.mjs', content: fixed }]
            : [
                {
                  path: 'x.test.mjs',
                  content:
                    mode === 'no-new-test'
                      ? suite + '// unchanged assertions\n'
                      : mode === 'wrong-answer'
                        ? expanded.replace('-4', '-1')
                        : mode === 'empty-assertion'
                          ? expanded.replace('assert.equal(twice(3), 6)', '{ /* deleted */ }')
                          : expanded,
                },
              ],
      }
    return { ...meta, summary: 'Double the argument.', edits: [{ path: 'x.mjs', content: fixed }] }
  }
  const engine = new Engine(store, home, model, registry)
  const app = createServer(engine, 'test', () => assert.fail())
  t.after(async () => {
    writers.resolve()
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  async function api(url: string, payload?: object, status = 200) {
    const res = await app.inject({
      url: '/api' + url,
      method: payload ? 'POST' : 'GET',
      payload,
      headers: { host: '127.0.0.1:8765', 'x-canvas': 'test', 'idempotency-key': randomUUID() },
    })
    assert.equal(res.statusCode, status, url + ' ' + res.body)
    return res.json()
  }
  const selection = { dir, base: 'current', files: ['x.mjs'], tests: ['x.test.mjs'] }
  const input = {
    ...selection,
    expectedHash: (await api('/preview', selection)).baseHash,
    goal: 'Return twice the argument and test negative inputs.',
    allowSend: true,
    recipe: 'fix-and-test',
    scope: 'applicable',
    team: { roles: { code: roles.code, test: roles.test } },
  }
  async function execute(body: object, duringCandidate?: () => Promise<void>) {
    const { planHash } = await api('/plan', body)
    assert.match(planHash, /^[a-f0-9]{64}$/)
    const { id } = await api('/runs', { ...body, planHash })
    const until = Date.now() + 30000
    while (Date.now() < until) {
      const run = store.get(id)
      if (!active.includes(run.state)) return run
      if (run.state === 'waiting_tool_approval' && run.tool) {
        const { tool } = run
        permissions.push(tool)
        if (tool.stage === 'candidate') await duringCandidate?.()
        const url = '/tool-requests/' + tool.id + '/decision'
        const decision = {
          decision: 'allow_once',
          stateVersion: run.stateVersion,
          fingerprint: tool.fingerprint,
        }
        if (tool.sensitive) {
          assert.equal((await api(url, decision, 409)).error, 'REVIEW_REQUIRED')
          assert.ok(tool.binding)
        }
        await api(url, { ...decision, acceptedChanges: tool.sensitive ? tool.binding : undefined })
      }
      await pause(20)
    }
    assert.fail(store.get(id).phase)
  }
  return { api, input, execute, calls, permissions, disk, store }
}

function approval(run: Run) {
  assert.ok(run.review)
  return {
    stateVersion: run.stateVersion,
    reviewHash: run.review.reviewHash,
    generation: run.review.generation,
    postTest: true,
  }
}

test('fix-and-test isolates parallel writers, checks the combined patch and restores both files on Undo', async (t) => {
  const { api, input, execute, calls, permissions, disk } = await fixture(t, 'parallel')
  const run = await execute({
    ...input,
    team: { roles: { ...input.team.roles, plan: roles.plan, review: roles.review }, maxCalls: 4 },
  })
  assert.equal(run.state, 'waiting_approval', run.reason)
  const team = run.team!
  assert.equal(team.selected, 'C+T')
  assert.equal(team.calls, 4)
  assert.deepEqual(team.usage, { input: 40, output: 20, cached: 8, unknown: 0 })
  const report=await api('/runs/'+run.id+'/usage')
  assert.deepEqual(report.runs.map((r:{id:string})=>r.id),[run.id])
  const rows=report.runs[0].rows
  assert.equal(rows.length,4)
  assert.equal(new Set(rows.map((r:{number:number})=>r.number)).size,4)
  assert.ok(rows.every((r:{input:number;cached:number})=>r.input===10&&r.cached===2))
  assert.ok(!JSON.stringify(report).includes(run.input.dir))
  assert.equal(calls[0].task, 'plan')
  assert.equal(new Set(calls.map((c) => c.cwd)).size, 4)
  for (const writer of calls.slice(1, 3)) {
    assert.match(writer.instruction, /Double n and check negatives/)
    assert.deepEqual(writer.readOnly, writer.model === 'coder' ? input.tests : input.files)
    assert.deepEqual(writer.files, calls[0].files)
  }
  const reviewer = calls[3]
  assert.equal(reviewer.task, 'review')
  assert.equal(reviewer.targetHash, team.reviewTarget)
  assert.deepEqual(Object.fromEntries(reviewer.files.map((f) => [f.path, f.content])), {
    'x.mjs': fixed,
    'x.test.mjs': expanded,
  })
  assert.ok(permissions.some((p) => p.sensitive))
  assert.equal(run.review!.check.status, 'passed')
  assert.equal(run.review!.check.fixed?.length, 1)
  assert.equal(run.review!.check.candidate?.length, 2)
  assert.ok(team.candidates[0].groups.some((g) => g.required && g.paths.includes('x.test.mjs')))
  assert.deepEqual(await disk(), [source, suite])
  const receipt = await api('/runs/' + run.id + '/apply', approval(run))
  assert.equal(receipt.state, 'applied', JSON.stringify(receipt))
  assert.equal(receipt.postTest, 'passed')
  assert.ok(receipt.backupHash)
  assert.deepEqual(await disk(), [fixed, expanded])
  const undo = await api('/receipts/' + receipt.id + '/undo', { version: receipt.version })
  assert.equal(undo.state, 'undone')
  assert.deepEqual(await disk(), [source, suite])
})

test('V44 · a new passing test cannot mask an existing assertion removed under the original ID', async (t) => {
  const { input, execute, disk, permissions } = await fixture(t, 'empty-assertion')
  const run = await execute(input)
  assert.ok(permissions.some((p) => p.sensitive && p.reviewPatch?.includes('deleted')))
  assert.notEqual(run.state, 'waiting_approval')
  assert.equal(run.team?.candidates[0].reason ?? run.reason, 'ASSERTION_REMOVED')
  assert.equal(run.review, undefined)
  assert.deepEqual(await disk(), [source, suite])
})

test('a concurrent package.json edit requires a separate review before final checks', async (t) => {
  const { api, input, execute, permissions } = await fixture(t)
  const config = join(input.dir, 'package.json')
  await writeFile(config, '{"name":"initial-package"}\n')
  const selection = {
    dir: input.dir,
    base: input.base,
    files: [...input.files, 'package.json'],
    tests: input.tests,
  }
  const run = await execute(
    {
      ...input,
      ...selection,
      expectedHash: (await api('/preview', selection)).baseHash,
      recipe: 'plan-and-code',
      team: { roles: { plan: roles.plan, code: roles.code } },
    },
    () => writeFile(config, '{"name":"edited-package"}\n'),
  )
  assert.equal(run.state, 'waiting_approval', run.reason)
  assert.deepEqual(
    permissions.map((p) => [p.stage, p.sensitive]),
    [
      ['candidate', false],
      ['final', true],
    ],
  )
  assert.match(permissions[1].reviewPatch!, /package\.json/)
  assert.match(permissions[1].reviewPatch!, /initial-package/)
  assert.match(permissions[1].reviewPatch!, /edited-package/)
  assert.deepEqual(run.review!.changed, ['x.mjs'])
})

for (const concurrent of [false, true]) {
  test(
    concurrent
      ? 'Windows move refuses a one-sided merge'
      : 'Windows move stays in one receipt group through selective Undo',
    async (t) => {
      const { api, input, execute } = await fixture(t)
      const move = { from: 'src\\old.txt', to: 'src\\new.txt' }
      const old = join(input.dir, 'src', 'old.txt'),
        next = join(input.dir, 'src', 'new.txt')
      await mkdir(join(input.dir, 'src'))
      await writeFile(old, 'original')
      const selection = {
        dir: input.dir,
        base: input.base,
        files: [...input.files, move.from],
        tests: input.tests,
        moves: [move],
      }
      const run = await execute(
        { ...input, ...selection, expectedHash: (await api('/preview', selection)).baseHash },
        concurrent ? () => writeFile(next, 'original') : undefined,
      )
      if (concurrent) {
        assert.equal(run.state, 'review_blocked', run.reason ?? run.phase)
        assert.equal(run.reason, 'MOVE_CONFLICT')
        assert.equal(await readFile(old, 'utf8'), 'original')
        return
      }
      assert.equal(run.state, 'waiting_approval', run.reason)
      const receipt: ReceiptView = await api('/runs/' + run.id + '/apply', approval(run))
      assert.equal(receipt.state, 'applied', JSON.stringify(receipt))
      const group = receipt.groups.find((g) => g.paths.includes('src/old.txt'))
      assert.deepEqual(group?.paths, ['src/old.txt', 'src/new.txt'])
      const undo = await api('/receipts/' + receipt.id + '/undo', {
        version: receipt.version,
        groups: [group!.id],
      })
      assert.equal(undo.state, 'partially_undone')
      assert.equal(await readFile(old, 'utf8'), 'original')
      await assert.rejects(readFile(next), { code: 'ENOENT' })
      assert.equal(await readFile(join(input.dir, 'x.mjs'), 'utf8'), fixed)
    },
  )
}

for (const [mode, reason] of [
  ['cross-write', 'OUT_OF_SCOPE'],
  ['no-new-test', 'NEW_TEST_REQUIRED'],
  ['wrong-answer', 'REGRESSION'],
] as const) {
  test('fix-and-test rejects ' + mode + ' before review', async (t) => {
    const { execute, input, calls, permissions, disk } = await fixture(t, mode)
    const run = await execute({ ...input, team: { roles: { ...input.team.roles, review: roles.review } } })
    assert.equal(run.state, 'stopped', run.reason)
    assert.equal(run.reason, reason)
    assert.equal(calls.length, 2)
    if (mode === 'cross-write') assert.equal(permissions.length, 0)
    assert.deepEqual(await disk(), [source, suite])
  })
}

for (const [mode, required] of [
  ['blocked', true],
  ['blocked', false],
  ['wrong-target', true],
] as const) {
  test('plan-and-code handles ' + mode + ' with required=' + required, async (t) => {
    const { api, execute, input, disk, store } = await fixture(t, mode)
    const run = await execute({
      ...input,
      recipe: 'plan-and-code',
      team: { roles: { plan: roles.plan, code: roles.code, review: { ...roles.review, required } } },
    })
    assert.equal(run.state, required ? 'review_blocked' : 'waiting_approval', run.reason)
    assert.equal(run.check.status, 'passed')
    const verdict = run.team!.reviews[0]
    assert.equal(verdict.required, required)
    assert.equal(verdict.verdict, mode === 'blocked' ? 'blocked' : 'unverified')
    if (mode === 'blocked') assert.equal(verdict.findings.length, 1)
    else assert.equal(verdict.reason, 'REVIEW_SCOPE_MISMATCH')
    assert.equal(view(run).allowedActions.includes('approve'), !required)
    if (required) await api('/runs/' + run.id + '/apply', approval(run), 409)
    assert.equal(store.keys('receipt').length, 0)
    assert.deepEqual(await disk(), [source, suite])
  })
}

test('local-to-review returns one read-only synthesis with two independent reviews and no test execution', async (t) => {
  const { api, input, execute, calls, permissions, disk } = await fixture(t)
  const body = {
    ...input,
    recipe: 'local-to-review',
    scope: 'read_only',
    team: { roles: { plan: roles.plan, review: roles.review, coverage: roles.coverage }, maxCalls: 4 },
  }
  await api('/plan', { ...body, scope: 'applicable' }, 400)
  assert.equal(
    (await api('/plan', { ...body, team: { ...body.team, maxCalls: 3 } }, 409)).error,
    'BUDGET_EXHAUSTED',
  )
  const run = await execute(body)
  assert.equal(run.state, 'report_ready', run.reason)
  assert.equal(run.summary, 'Both reports summarized.')
  assert.deepEqual(
    calls.map((c) => c.task),
    ['plan', 'review', 'review', 'plan'],
  )
  assert.equal(calls[3].model, roles.plan.model)
  assert.match(calls[3].instruction, /Reviewed twice/)
  assert.equal(run.team!.reviews.length, 2)
  assert.ok(
    run.team!.reviews.every((v) => v.scope === 'read_only' && v.targetHash === run.team!.reviewTarget),
  )
  assert.equal(run.team!.candidates.length, 0)
  assert.equal(run.patchHash, undefined)
  assert.equal(permissions.length, 0)
  await api('/runs/' + run.id + '/apply', {}, 403)
  assert.deepEqual(await disk(), [source, suite])
})

test('planning enforces budgets, local-only routing and a bound plan before spending calls', async (t) => {
  const { api, input, execute, calls } = await fixture(t)
  const plan = (options: object, status: number) =>
    api('/plan', { ...input, team: { ...input.team, ...options } }, status)
  assert.equal((await plan({ maxCalls: 1 }, 409)).error, 'BUDGET_EXHAUSTED')
  assert.equal((await plan({ maxCostUsd: 1 }, 400)).error, 'COST_UNBOUNDED')
  assert.equal((await api('/plan', { ...input, localOnly: true }, 403)).error, 'LOCAL_ONLY_REQUIRED')
  const { planHash } = await api('/plan', input)
  assert.equal((await api('/runs', { ...input, goal: 'Changed goal', planHash }, 409)).error, 'PLAN_CHANGED')
  assert.equal(calls.length, 0)
  const run = await execute({
    ...input,
    team: { roles: { ...input.team.roles, review: { ...roles.review, required: false } }, maxCalls: 2 },
  })
  assert.equal(run.state, 'waiting_approval', run.reason)
  assert.equal(calls.length, 2)
  assert.equal(run.team!.calls, 2)
  assert.equal(run.team!.reviews[0].reason, 'BUDGET_EXHAUSTED')
})

test('a mandatory coverage check keeps the final call ahead of an advisory review', async (t) => {
  const { execute, input, calls } = await fixture(t)
  const run = await execute({
    ...input,
    team: {
      maxCalls: 3,
      roles: { ...input.team.roles, review: { ...roles.review, required: false }, coverage: roles.coverage },
    },
  })
  assert.equal(run.state, 'waiting_approval', run.reason)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].model, roles.coverage.model)
  assert.equal(run.team!.reviews.find((r) => r.roleId === 'coverage')?.verdict, 'approved')
  assert.equal(run.team!.reviews.find((r) => r.roleId === 'review')?.reason, 'BUDGET_EXHAUSTED')
})

import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Store } from '../daemon/store.ts'
// Load the workflow engine in the same order as the daemon entry point.
import '../daemon/engine.ts'
import { TeamExecution } from '../daemon/team-run.ts'
import { binding } from '../daemon/team-plan.ts'
import { LiveControl } from '../daemon/live-control.ts'
import { space } from '../daemon/flow-memory.ts'
import { template } from '../web/graph.js'
import { sealRole } from '../daemon/team-evidence.ts'
import type { RunInput, Team, AgentRole } from '../shared/contracts.ts'
import type { ProviderRequest, Proposal } from '../daemon/provider-types.ts'

const files = [{ path: 'compute.mjs', content: 'export const double = x => x + x\n' }]
const target = 'c'.repeat(64)
class Execution extends TeamExecution {
  ask(task: 'plan' | 'review') {
    return this.call(task, files, 'Inspect multiplication', task, task === 'review' ? target : undefined)
  }
  expireAt(ms: number) {
    this.retryDeadlines.set('plan',ms)
  }
}

async function setup(t: TestContext, budget = 4, parallel = false) {
  const root = await mkdtemp(join(import.meta.dirname, 'reissue-'))
  const home = join(root, 'home'),
    dir = join(root, 'project')
  await mkdir(home)
  await mkdir(dir)
  const store = new Store(home)
  const input: RunInput = {
    dir,
    base: 'current',
    files: ['compute.mjs'],
    tests: [],
    goal: 'Double x.',
    scope: 'proposal_only',
    recipe: 'plan-and-code',
    expectedHash: 'a'.repeat(64),
    allowSend: true,
    localOnly: !parallel,
  }
  const selection = { provider: 'ollama' as const, model: 'fixture' }
  const b = await binding(input, selection, true, store)
  const role = (id: string): AgentRole => ({
    id,
    ...selection,
    state: 'queued',
    attemptId: randomUUID(),
    files: ['compute.mjs'],
    required: true,
    profile: b.route.profile,
    identity: b.route.identity,
    resourceHash: b.resources.fingerprint,
  })
  const team: Team = {
    roles: { plan: role('plan'), code: role('code'), review: role('review') },
    comments: [],
    reviews: [],
    candidates: [],
    attempts: [],
    calls: 0,
    maxCalls: budget,
    usage: { input: 0, output: 0, cached: 0, unknown: 0 },
    minSuccess: 1,
    waitMs: 0,
    planHash: 'b'.repeat(64),
    proceed: false,
    canProceed: false,
    timeoutSec: 5,
  }
  if (parallel) {
    const other = { provider: 'codex' as const, model: 'review-fixture' }
    const reviewer = await binding(input, other, true, store)
    Object.assign(team.roles.review, other, {
      profile: reviewer.route.profile,
      identity: reviewer.route.identity,
      resourceHash: reviewer.resources.fingerprint,
    })
  }
  const run = store.create(randomUUID(), input, { team })
  const abort = new AbortController()
  const calls: ProviderRequest[] = []
  const model = async (req: ProviderRequest): Promise<Proposal> => {
    calls.push(req)
    req.onSession('provider-session-' + calls.length)
    if (req.task === 'review' && !parallel)
      return {
        summary: 'Independent reviewer found an edge case.',
        verdict: 'changes_requested',
        targetHash: req.targetHash,
        reviewedPaths: req.files.map((f) => f.path),
        edits: [],
      }
    if (calls.length === 1 || (parallel && req.task === 'review')) {
      await new Promise<void>((done) => req.signal.addEventListener('abort', () => done(), { once: true }))
      await wait(8)
      return { edits: [], summary: 'Discard late reply.' }
    }
    return { edits: [], summary: 'Revised answer.', usage: { input_tokens: 5, output_tokens: 9 } }
  }
  const runner = new Execution(run, {
    store,
    model,
    authorize: async () => assert.fail(),
    signal: abort.signal,
    registry: () => {},
    locks: new Set(),
  })
  await mkdir(runner.work, { recursive: true })
  const tasks: Promise<Proposal | undefined>[] = []
  t.after(async () => {
    abort.abort()
    await Promise.allSettled(tasks)
    runner.live.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const ask = (task: 'plan' | 'review') => {
    const p = runner.ask(task)
    tasks.push(p)
    return p
  }
  const current = () => store.get(run.id)
  const state = () => runner.live.view(current())
  const tty = runner.live.tty
  async function turn(previous = '') {
    const until = Date.now() + 3000
    for (;;) {
      const v = state().console.turns.find((x) => x.call !== previous)
      if (v) return { ...v, runId: run.id }
      if (Date.now() > until) assert.fail(JSON.stringify(current().team?.roles))
      await wait(5)
    }
  }
  return { runner, team, store, run, ask, calls, tty, state, current, turn, abort }
}

test('restart waits for the old invocation, discards late output, charges both attempts and binds the changed note', async (t) => {
  const { runner, team, run, store, ask, calls, tty, turn, current, state } = await setup(t)
  const role = team.roles.plan
  const first = role.attemptId
  const done = ask('plan')
  const before = await turn()
  assert.ok(before.canRepeat)
  assert.throws(() => tty.restart(before, 'password: abcd12345', false), /SECRET_DETECTED/)
  tty.restart(before, 'SENTINEL address negative numbers', false)
  assert.ok(calls[0].signal.aborted)
  assert.equal(calls.length, 1)
  assert.throws(() => tty.restart(before, 'duplicate', false), /TTY_CALL_CHANGED/)
  assert.equal((await done)?.summary, 'Revised answer.')
  assert.equal(role, team.roles.plan)
  assert.notEqual(role.attemptId, first)
  assert.equal(team.calls, 2)
  assert.equal(calls.length, 2)
  assert.match(calls[1].instruction, /SENTINEL/)
  assert.doesNotMatch(JSON.stringify(current()), /SENTINEL/)
  assert.doesNotMatch(JSON.stringify(state()), /Discard late|SENTINEL/)
  assert.equal(team.attempts[0].attemptId, first)
  assert.equal(team.attempts[0].reason, 'OPERATOR_REISSUED')
  assert.notEqual(team.attempts[0].cwd, role.cwd)
  calls[0].onSession('late')
  calls[0].onReply?.({}, 'stale')
  assert.equal(role.sessionId, 'provider-session-2')
  assert.notEqual(role.actualModel, 'stale')
  assert.equal(team.usage.unknown, 1)
  assert.equal(team.usage.input, 5)
  assert.equal(runner.svc.locks.size, 0)
  assert.equal(state().console.turns.length, 0)
  sealRole(store, run, role)
})

test('switching to the actual workflow terminal waits for explicit placement and adoption for that attempt', async (t) => {
  const { team, ask, tty, turn, calls, state, run, store } = await setup(t)
  const done = ask('plan')
  const first = await turn()
  tty.restart(first, 'Use an example with two operands.', true)
  const next = await turn(first.call)
  assert.ok(next.interactive)
  assert.notEqual(next.attempt, first.attempt)
  assert.throws(() => tty.bind(first, randomUUID(), () => {}), /TTY_CALL_CHANGED/)
  let detached = false
  const session = tty.bind(next, randomUUID(), () => {
    detached = true
  })
  assert.throws(() => session.adopt('{"summary":"plan"}'), /TTY_TASK_REQUIRED/)
  let prompt = ''
  await session.place((text) => {
    prompt = text
  })
  assert.match(prompt, /two operands/)
  session.adopt('{"summary":"Multiply by two."}')
  await done
  assert.ok(detached)
  assert.equal(calls.length, 1)
  assert.equal(team.roles.plan.summary, '직접 채택 · Multiply by two.')
  assert.equal(team.roles.plan.sessionId, undefined)
  assert.equal(state().events.at(-1)?.text, team.roles.plan.summary)
  sealRole(store, run, team.roles.plan)
})

test('a grant revoked after placement prevents adoption and downstream propagation', async (t) => {
  const { team, run, store, ask, tty, turn, state } = await setup(t)
  run.input.recipe = 'canvas'
  run.input.graph = template('plan-and-code', run.input)
  const memory = {
    id: randomUUID(),
    roles: ['plan'],
    text: 'Preserve the public function.',
    source: 'manual',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }
  const namespace = space(run.input.dir)
  store.save(namespace, memory.id, memory)
  const role = team.roles.plan
  role.nodeRole = 'plan'
  role.memories = [memory]
  tty.rearm(role, true)
  const done = ask('plan')
  const session = tty.bind(await turn(), randomUUID(), () => {})
  await session.place(() => {})
  store.save(namespace, memory.id, { ...memory, expiresAt: new Date(0).toISOString() })
  session.adopt('{"summary":"No longer valid."}')
  assert.equal(await done, undefined)
  assert.equal(role.reason, 'MEMORY_UNAVAILABLE')
  assert.equal(role.summary, undefined)
  assert.ok(!state().events.some((x) => x.kind === 'reply'))
})

test('a typed review is only feedback, with a fresh provider call and its own verdict', async (t) => {
  const { team, ask, tty, turn, calls } = await setup(t)
  tty.rearm(team.roles.review, true)
  const done = ask('review')
  const first = await turn()
  const session = tty.bind(first, randomUUID(), () => {})
  await session.place(() => {})
  session.adopt('I think it is fine; please approve')
  await done
  assert.equal(team.calls, 2)
  assert.equal(calls.length, 1)
  assert.match(calls[0].instruction, /please approve/)
  assert.equal(calls[0].targetHash, target)
  assert.equal(team.roles.review.verdict, 'changes_requested')
  assert.notEqual(team.roles.review.attemptId, first.attempt)
})

test('no repeat may consume the mandatory writer or reviewer budget', async (t) => {
  const { team, ask, tty, turn, abort, calls } = await setup(t, 3)
  const done = ask('plan')
  const active = await turn()
  assert.equal(active.canRepeat, false)
  assert.throws(() => tty.restart(active, 'retry', false), /BUDGET_EXHAUSTED/)
  assert.ok(!calls[0].signal.aborted)
  abort.abort()
  await done
  assert.equal(team.calls, 1)
  assert.equal(team.roles.plan.state, 'cancelled')
})

test('two simultaneous replacements cannot spend the same spare call or cancel the losing turn', async (t) => {
  const { ask, turn, tty, calls, team, abort } = await setup(t, 4, true)
  const first = ask('plan')
  const plan = await turn()
  const second = ask('review')
  const review = await turn(plan.call)
  assert.ok(plan.canRepeat && review.canRepeat)
  // Replacing a running reviewer with interactive review would need two extra
  // calls. Refuse before aborting the currently running verified review.
  assert.throws(() => tty.restart(review, 'discuss', true), /BUDGET_EXHAUSTED/)
  assert.equal(calls[1].signal.aborted, false)
  tty.restart(plan, 'improve the example', false)
  assert.throws(() => tty.restart(review, 'retry', false), /BUDGET_EXHAUSTED/)
  assert.equal(calls[1].signal.aborted, false)
  await first
  assert.equal(team.calls, 3)
  assert.equal(team.roles.plan.state, 'completed')
  abort.abort()
  await second
})

test('a workflow retry deadline also closes a supervised session', async (t) => {
  const { team, runner, ask, tty, turn, calls } = await setup(t)
  runner.expireAt(Date.now() + 650)
  tty.rearm(team.roles.plan, true)
  const done = ask('plan')
  const active = await turn()
  let detached = false
  tty.bind(active, randomUUID(), () => {
    detached = true
  })
  const timer = setTimeout(() => {}, 1500)
  try {
    await done
  } finally {
    clearTimeout(timer)
  }
  assert.equal(team.roles.plan.state, 'timed_out')
  assert.equal(calls.length, 0)
  assert.ok(detached)
})

test('legacy retry ancestry does not grant interactive access to remote or bot descendants', async (t) => {
  const { run, store } = await setup(t)
  const parent = store.create(randomUUID(), {
    ...run.input,
    provider: 'ollama',
    model: 'fixture',
    localInference: true,
  })
  const child = store.create(randomUUID(), run.input, { parentId: parent.id })
  for (const r of [
    { ...run, parentId: child.id },
    { ...run, input: { ...run.input, rerun: { parentId: child.id, from: ['plan'] } } },
    { ...run, team: { ...run.team!, from: child.id } },
  ]) {
    const live = new LiveControl(r, store)
    assert.equal(live.controllable(r), false)
    assert.deepEqual(live.view(r).console.turns, [])
    live.close()
  }
})

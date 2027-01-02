import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Engine } from '../daemon/engine.ts'
import type { PtyOptions } from '../daemon/conpty.ts'
import type { Profile, Proposal, ProviderRequest } from '../daemon/provider-types.ts'
import { withLocalInference } from '../daemon/provider-policy.ts'
import { registerStudio } from '../daemon/studio.ts'
import { registerWorkflowTTY, Reissue, WorkflowTTY, type Binding } from '../daemon/workflow-tty.ts'
import { Problem, port, type AgentRole } from '../shared/contracts.ts'

const Fastify = createRequire(new URL('../daemon/package.json', import.meta.url))(
  'fastify',
) as () => Parameters<typeof registerWorkflowTTY>[0]
const browser = {
  host: '127.0.0.1:' + port,
  origin: 'http://127.0.0.1:' + port,
  'sec-fetch-site': 'same-origin',
}
const profile: Profile = {
  provider: 'codex',
  available: true,
  auth: 'chatgpt',
  local: false,
  models: ['model1'],
  profileId: 'codex.fixture',
  version: '1',
  reasons: [],
}
const role = () => ({ id: 'fix', attemptId: randomUUID(), provider: 'codex', state: 'queued' }) as AgentRole
const request = (extra: Partial<ProviderRequest> = {}): ProviderRequest => ({
  cwd: 'C:\\no-terminal-here',
  model: 'model1',
  files: [
    { path: 'f.ts', content: 'export const f=1\n' },
    { path: 'suite.ts', content: 'test()' },
  ],
  readOnly: ['suite.ts'],
  instruction: 'Change @f to 2.\r\nDo not run commands.',
  signal: new AbortController().signal,
  onSession() {},
  ...extra,
})
const result = {
  summary: 'Updated f',
  question: '',
  edits: [{ path: 'f.ts', content: 'export const f=2\n' }],
}
const never = async (): Promise<Proposal> => assert.fail('must not dispatch an additional model')
const current = (tty: WorkflowTTY, runId: string): Binding => {
  const { role, attempt, call } = tty.snapshot(true).turns[0]
  return { runId, role, attempt, call }
}
async function fixture(t: TestContext, provider: 'claude' | 'codex' = 'codex') {
  const selected: Profile = provider === 'claude'
    ? { ...profile, provider, auth: 'claude.ai', profileId: 'claude.fixture' }
    : profile
  const home = await mkdtemp(join(import.meta.dirname, 'workflow-console-'))
  const tty = new WorkflowTTY()
  const r = role(),
    owner = randomUUID(),
    runId = randomUUID(),
    app = Fastify()
  const access = { control: true, profile: true, editable: true }
  r.provider = provider
  const writes: Buffer[] = [],
    procs: PtyOptions[] = []
  const live = {
    tty,
    controllable: () => access.control,
    view: () => ({ console: tty.snapshot(true), editable: access.editable ? [r.id] : [] }),
  }
  const journal = new Map<string, unknown>()
  const engine = {
    slots: new Map([[runId, { team: { live } }]]),
    store: {
      get: () => ({ team: { roles: { [r.id]: r } } }),
      find: (topic: string, key: string) => journal.get(topic + key),
      save: (topic: string, key: string, value: unknown) => journal.set(topic + key, value),
    },
  } as unknown as Engine
  app.setErrorHandler((e, _, reply) => {
    if (e instanceof Problem) return reply.code(e.status).send({ error: e.message })
    if (e instanceof Error)
      return reply.code(400).send({ error: e.name === 'ZodError' ? 'INVALID_INPUT' : e.message })
    throw e
  })
  registerWorkflowTTY(app, engine)
  for (const route of ['/api/runs', '/api/flows/run'])
    app.post(route, async () => {
      await Promise.resolve()
      return new WorkflowTTY().snapshot(true)
    })
  registerStudio(
    app,
    home,
    {
      spec: async (slot, connection) => {
        if (!access.profile) throw new Problem(409, 'PROFILE_CHANGED')
        if (connection) assert.equal(connection.profile, selected)
        return { executable: 'fixture', args: [slot], env: {} }
      },
      open: async (o) => ({
        pid: 200 + procs.push(o),
        write: (b) => writes.push(b),
        resize: () => {},
        close: () => o.onExit(0),
      }),
    },
    engine,
  )
  t.after(async () => {
    tty.close()
    await app.close()
    await rm(home, { recursive: true, force: true })
  })
  async function post(path: string, body: object, status = 200, headers: Record<string, string> = browser) {
    const response = await app.inject({ url: '/api/' + path, method: 'POST', headers, payload: body })
    assert.equal(response.statusCode, status, path + ' · ' + response.json().error)
    return response.json()
  }
  const api = (path: string, body: object, status = 200, headers: Record<string, string> = browser) =>
    post('studio/' + path, { owner, ...body }, status, headers)
  const consoleRoute = 'runs/' + runId + '/console'
  function begin(req = request()) {
    tty.rearm(r, true)
    const answer = tty.invoke(r, req, never, true, true, selected)
    void answer.catch(() => {})
    const target = current(tty, runId)
    return { answer, target, attach: { target, cols: 80, rows: 24 } }
  }
  async function connect(attach: object) {
    const { id } = await api('attach', attach)
    await t.waitFor(async () => assert.equal((await api('attach', attach)).state, 'running'))
    return { id }
  }
  return { begin, connect, tty, r, runId, access, writes, procs, api, post, consoleRoute }
}

test('Claude launch permission is checked against the bound provider before a custom role is claimed', async t => {
  const { api, begin, connect, tty, procs } = await fixture(t, 'claude')
  const { attach } = begin()
  assert.equal((await api('attach', attach, 403)).error, 'CLAUDE_LAUNCH_PERMISSION_REQUIRED')
  assert.equal(tty.snapshot(true).turns[0].attached, false)
  assert.equal(procs.length, 0)
  const { id } = await connect({ ...attach, claudePermission:true })
  assert.equal(procs.length, 1)
  assert.equal((await api('attach', attach, 403)).error, 'CLAUDE_LAUNCH_PERMISSION_REQUIRED')
  await api('close', { id })
})

test('interactive launch selection is same-origin, explicit, supported and scoped to a single PC request', async (t) => {
  const { post, api, procs } = await fixture(t)
  const options = { ...browser, 'x-canvas-interactive': '["fix"]' }
  const team = { team: { roles: { fix: { provider: 'codex' } } } }
  const graph = { graph: { nodes: [{ kind: 'Agent', id: 'fix', config: { provider: 'claude' } }] } }
  for (const [url, body] of [
    ['runs', team],
    ['flows/run', graph],
  ] as const) {
    const [one, two] = await Promise.all([post(url, body, 200, options), post(url, body)])
    assert.deepEqual(one.armed, ['fix'])
    assert.deepEqual(two.armed, [])
    await post(url, body, 403, { ...options, origin: 'https://other.invalid' })
    await post(url, body, 400, { ...browser, 'x-canvas-interactive': 'not-json' })
    await post(url, body, 409, { ...browser, 'x-canvas-interactive': '["other"]' })
    await withLocalInference(() => post(url, body, 403, options))
  }
  await post('runs', { team: { roles: { fix: { provider: 'gemini' } } } }, 409, options)
  for (const action of ['attach', 'preview', 'place', 'adopt']) {
    await api(action, {}, 403, { ...browser, 'x-canvas-recorded': '1' })
    await api(action, {}, 403, { ...browser, 'sec-fetch-site': 'cross-site' })
    await withLocalInference(() => api(action, {}, 403))
  }
  assert.equal(procs.length, 0)
})

test('scheduling is guarded by live access, role attempt, revision and queue state', async (t) => {
  const { post, r, tty, consoleRoute, access } = await fixture(t)
  const command = {
    action: 'schedule',
    role: r.id,
    attempt: r.attemptId,
    interactive: true,
    revision: tty.snapshot(true).revision,
  }
  await post(consoleRoute, command, 403, { ...browser, 'x-canvas-recorded': '1' })
  await post(consoleRoute, { ...command, attempt: randomUUID() }, 409)
  await post(consoleRoute, { ...command, role: 'unknown' }, 409)
  access.control = false
  await post(consoleRoute, command, 403)
  access.control = true
  access.editable = false
  await post(consoleRoute, command, 409)
  access.editable = true
  await post(consoleRoute, command)
  assert.equal(tty.planned(r), true)
  assert.equal(tty.planned(role()), false)
  assert.deepEqual(tty.snapshot(false).armed, [])
  await post(consoleRoute, command, 409)
  await post(consoleRoute, { ...command, interactive: false, revision: tty.snapshot(true).revision })
  assert.equal(tty.planned(r), false)
})

test('a workflow PTY accepts only its bound role and owner, stages exactly once, then requires user Enter and validated JSON', async (t) => {
  const { begin, connect, api, writes, tty, procs, access, post, runId } = await fixture(t)
  let checks = 0
  let submissions = 0
  const { target, attach, answer } = begin(
    request({
      beforeSend: async () => {
        checks++
      },
      onTerminalSubmit:()=>{submissions++},
    }),
  )
  for (const field of [{ call: randomUUID() }, { attempt: randomUUID() }, { role: 'other' }]) {
    await api('attach', { ...attach, target: { ...target, ...field } }, 409)
  }
  await api('attach', { ...attach, target: { ...target, runId: randomUUID() } }, 403)
  await api('attach', { ...attach, executable: 'invalid' }, 400)
  const h = await connect(attach)
  assert.equal(procs.length, 1)
  assert.equal(tty.snapshot(true).turns[0].attached, true)
  await api('attach', { ...attach, owner: randomUUID() }, 409)
  await api('attach', { ...attach, target: { ...target, attempt: randomUUID() } }, 409)
  await api('attach', { ...attach, target: { ...target, role: 'other' } }, 409)
  await api('attach', { ...attach, target: { ...target, runId: randomUUID() } }, 403)
  for (const action of ['preview', 'place', 'adopt']) {
    await api(action, { ...h, owner: randomUUID(), ...(action === 'adopt' ? { text: '{}' } : {}) }, 404)
  }
  access.control = false
  await api('attach', attach, 403)
  await api('preview', h, 403)
  access.control = true
  access.profile = false
  await api('place', h, 409)
  access.profile = true
  const { text } = await api('preview', h)
  assert.doesNotMatch(text, /[\n\r@]|no-terminal-here/)
  assert.equal(writes.length, 0)
  await api('place', h)
  await api('place', h, 409)
  assert.equal(checks, 1)
  assert.equal(submissions,0)
  assert.equal(tty.snapshot(true).turns[0].submitted,false)
  assert.equal(Buffer.concat(writes).toString(), text)
  const val = { ...h, text: JSON.stringify(result) }
  await api('adopt', val, 409)
  access.control=false
  await api('input', { ...h, data: '\r', sequence: 1 },403)
  access.control=true
  access.profile=false
  await api('input', { ...h, data: '\r', sequence: 1 },409)
  access.profile=true
  assert.equal(submissions,0)
  await api('input', { ...h, data: '\r', sequence: 1 })
  await api('input', { ...h, data: '\r', sequence: 1 })
  assert.equal(checks,2)
  assert.equal(submissions,1)
  assert.equal(tty.snapshot(true).turns[0].submitted,true)
  await post('studio/progress', {runId}, 403, { ...browser, 'sec-fetch-site':'cross-site' })
  const pending = await post('studio/progress', {runId})
  assert.deepEqual(pending.connections,[{role:target.role,attempt:target.attempt,call:target.call,state:'running'}])
  assert.deepEqual(pending.log.map((row:{step:string})=>row.step),['connected','prepared','submitted'])
  for(const row of pending.log)assert.deepEqual(Object.keys(row).sort(),['at','attempt','call','role','step'])
  assert.doesNotMatch(JSON.stringify(pending),/f\.ts|suite\.ts|fixture|Updated|pid|owner|lease/)
  await api('adopt', { ...h, text: val.text.replace('f.ts', 'suite.ts') }, 400)
  assert.equal(tty.snapshot(true).turns.length, 1)
  access.profile = false
  await api('adopt', val, 409)
  access.profile = true
  await api('adopt', val)
  const proposal = await answer
  assert.equal((proposal as Proposal & { operatorConfirmed?: boolean }).operatorConfirmed, true)
  assert.deepEqual(proposal.edits, result.edits)
  const saved = await post('studio/progress', {runId})
  assert.equal(saved.log.filter((row:{step:string})=>row.step==='adopted').length,1)
  assert.doesNotMatch(JSON.stringify(saved),/Updated|export const/)
  assert.equal(tty.snapshot(true).turns.length, 0)
  await api('adopt', val, 409)
  await api('close', h)
})

test('closing a terminal releases its claim, and late permission checks cannot inject text into its replacement', async (t) => {
  const { begin, connect, api, tty, writes } = await fixture(t)
  const entered = Promise.withResolvers<void>(),
    allow = Promise.withResolvers<void>()
  const { attach, answer } = begin(
    request({
      beforeSend: async () => {
        entered.resolve()
        await allow.promise
      },
    }),
  )
  const h = await connect(attach)
  const placing = api('place', h, 409)
  await entered.promise
  await api('close', h)
  assert.equal(tty.snapshot(true).turns[0].attached, false)
  const h2 = await connect(attach)
  assert.notEqual(h.id, h2.id)
  allow.resolve()
  await placing
  assert.equal(writes.length, 0)
  await api('place', h2)
  assert.ok(writes.length)
  tty.close()
  await assert.rejects(answer, { name: 'AbortError' })
  await api('close', h2)
})

test('a previous lease cannot place or submit after rejoining the same workflow CLI in the same tab',async t=>{
  const {begin,connect,api,writes,tty,procs}=await fixture(t)
  let wait: (()=>Promise<void>) | undefined
  const {attach,answer}=begin(request({beforeSend:async()=>{await wait?.()}}))
  const h=await connect(attach)
  for(const name of ['place','input']){
    const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>()
    wait=async()=>{entered.resolve();await resume.promise}
    const body=name==='place'?h:{...h,sequence:1,data:'\r'}
    const prior=api(name,body,404)
    await entered.promise
    const count=writes.length
    try {
      const {lease}=await api('park',h)
      procs[0].onData(Buffer.from(name))
      const rejoined=await api('reattach',{...attach,lease})
      assert.equal(rejoined.id,h.id)
      assert.equal(rejoined.replayThrough,name==='place'?1:2)
    } finally {wait=undefined;resume.resolve()}
    assert.equal((await prior).error,'TERMINAL_GONE')
    assert.equal(writes.length,count)
    assert.equal(tty.snapshot(true).turns[0].submitted,false)
    await api(name,body)
  }
  assert.equal(procs.length,1)
  assert.equal(writes.at(-1)?.toString(),'\r')
  assert.equal(tty.snapshot(true).turns[0].submitted,true)
  await api('adopt',{...h,text:JSON.stringify(result)})
  assert.equal((await answer).summary,result.summary)
})

test('an in-flight reissue cancels the exact request, waits for a known completion, strips private progress and cannot race twice', async (t) => {
  const { tty, r, runId, post, consoleRoute } = await fixture(t)
  const req = request(),
    done = Promise.withResolvers<Proposal>()
  const execution = tty.invoke(r, req, () => done.promise, true, true, profile)
  req.onProgress?.({ kind: 'status', text: 'turn.started' })
  req.onProgress?.({ kind: 'status', text: 'password=abcdefghij' })
  assert.equal(tty.snapshot(true).turns[0].lines.at(-1)?.text, 'turn.started')
  assert.deepEqual(tty.snapshot(false).turns, [])
  const { call, attempt, role } = current(tty, runId)
  const body = { action: 'restart', call, attempt, role, text: 'operator note', interactive: true }
  await post(consoleRoute, { ...body, call: randomUUID() }, 409)
  await post(consoleRoute, { ...body, text: 'Bearer abcdefghijklmnopqrstuvwxyz' }, 400)
  assert.equal(req.signal.aborted, false)
  await post(consoleRoute, body)
  assert.equal(req.signal.aborted, true)
  assert.equal(tty.snapshot(true).turns[0].changing, true)
  await post(consoleRoute, body, 409)
  done.resolve(result)
  await assert.rejects(
    execution,
    (err: unknown) => err instanceof Reissue && err.text === 'operator note' && err.interactive,
  )
  assert.equal(tty.snapshot(true).turns.length, 0)
  assert.equal(req.onProgress, undefined)
})

test('a later budget or permission change denies replacement without interrupting the existing call', async () => {
  const tty = new WorkflowTTY(),
    r = role(),
    req = request(),
    done = Promise.withResolvers<Proposal>()
  const requested: boolean[] = []
  const promise = tty.invoke(
    r,
    req,
    () => done.promise,
    true,
    true,
    profile,
    (interactive) => {
      requested.push(interactive)
      return false
    },
  )
  const target = current(tty, randomUUID())
  assert.throws(() => tty.restart(target, 'change', true), /BUDGET_EXHAUSTED/)
  assert.throws(() => tty.restart(target, 'change', false), /BUDGET_EXHAUSTED/)
  assert.deepEqual(requested, [true, false])
  assert.equal(req.signal.aborted, false)
  done.resolve(result)
  assert.equal(await promise, result)
})

test('unknown jobs, parent cancellation and exhausted budgets never trigger automatic replacement', async () => {
  for (const reason of ['JOB_UNKNOWN', 'cancelled', 'budget']) {
    const parent = new AbortController(),
      tty = new WorkflowTTY(),
      r = role(),
      done = Promise.withResolvers<Proposal>()
    const execution = tty.invoke(
      r,
      request({ signal: parent.signal }),
      () => done.promise,
      true,
      reason !== 'budget',
      profile,
    )
    const target = current(tty, randomUUID())
    if (reason === 'budget') {
      assert.throws(() => tty.restart(target, 'change', true), /BUDGET_EXHAUSTED/)
      done.resolve(result)
      await execution
    } else {
      tty.restart(target, 'change', true)
      if (reason === 'cancelled') parent.abort()
      done.reject(Error(reason))
      await assert.rejects(
        execution,
        (err: unknown) => err instanceof Error && !(err instanceof Reissue) && err.message === reason,
      )
    }
  }
})

test('review adoption cannot substitute a typed approval, and automation or local restrictions cannot open cloud consoles', async () => {
  const tty = new WorkflowTTY(),
    r = role()
  tty.rearm(r, true)
  await assert.rejects(tty.invoke(r, request(), never, false, true, profile), /LIVE_CONTROL_DENIED/)
  await assert.rejects(
    withLocalInference(() => tty.invoke(r, request(), never, true, true, profile)),
    /LIVE_CONTROL_DENIED/,
  )
  await assert.rejects(
    tty.invoke(r, request({ localOnly: true }), never, true, true, profile),
    /LOCAL_ONLY_UNVERIFIED/,
  )
  await assert.rejects(
    tty.invoke(r, request(), never, true, true, { ...profile, provider: 'gemini' }),
    /TTY_PROFILE_UNSUPPORTED/,
  )
  const review = () => request({ task: 'review', targetHash: 'a'.repeat(64) })
  await assert.rejects(tty.invoke(r, review(), never, true, false, profile), /BUDGET_EXHAUSTED/)
  const execution = tty.invoke(r, review(), never, true, true, profile)
  const conn = tty.bind(current(tty, randomUUID()), randomUUID(), () => {})
  assert.throws(() => conn.adopt('{}'), /TTY_TASK_REQUIRED/)
  await conn.place(() => {})
  assert.throws(() => conn.adopt(' '), /TTY_NOTE_REQUIRED/)
  conn.adopt('{"verdict":"approved"}')
  await assert.rejects(execution, (e: unknown) => e instanceof Reissue && !e.interactive)
})

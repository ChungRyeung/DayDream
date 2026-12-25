import assert from 'node:assert/strict'
import test from 'node:test'
import { liveArgs, liveProtocol, checkLiveHome } from '../daemon/codex-live.ts'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { featureArgs } from '../daemon/codex.ts'

type Options = Parameters<typeof liveProtocol>[0]
type Data = Record<string, unknown>
const cwd = 'C:\\private\\empty'
const model = 'gpt-test'
const thread = 'thread-1'
const turn = 'turn-1'
const last = { id: 'previous-turn', status: 'completed', itemsView: 'notLoaded', items: [] }
const args = liveArgs(featureArgs)
const config = {
  forced_login_method: 'chatgpt',
  chatgpt_base_url: 'https://chatgpt.com/backend-api/',
  approval_policy: 'never',
  sandbox_mode: 'read-only',
  web_search: 'disabled',
  model_provider: 'openai',
  project_doc_max_bytes: 0,
  mcp_servers: {},
  features: Object.fromEntries(featureArgs.filter((v) => v !== '--disable').map((v) => [v, false])),
}
const profile = { type: 'chatgpt', email: 'private@example.test', planType: 'plus', workspaceName: 'private' }
test(
  'a nonempty Codex startup file blocks live mode before any dispatch',
  { skip: process.platform !== 'win32' },
  async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'live-test-'))
    const env = { CODEX_HOME: home.path }
    await checkLiveHome(env)
    await writeFile(join(home.path, 'config.toml'), '# custom profile')
    await assert.rejects(checkLiveHome(env), /CODEX_LIVE_CONFIG/)
  },
)
const ready = {
  model,
  modelProvider: 'openai',
  cwd,
  sandbox: { type: 'readOnly', networkAccess: false },
  approvalPolicy: 'never',
  instructionSources: [],
  thread: { id: thread, cwd, modelProvider: 'openai', model, status: { type: 'idle' } },
}
function mock(overrides: Partial<Options> = {}, replies: Data = {}) {
  const controller = new AbortController()
  const sent: Data[] = []
  const started = Promise.withResolvers<Parameters<Options['onStart']>[0]>()
  let emit: (msg: unknown) => void = () => assert.fail()
  let sends = 0
  const opts: Options = {
    executable: 'C:\\mock\\codex.exe',
    cwd,
    env: {},
    signal: controller.signal,
    featureArgs,
    model,
    input: 'edit the supplied text',
    beforeSend: async () => {
      sends++
    },
    onStart: started.resolve,
    ...overrides,
  }
  const results: Data = {
    initialize: {},
    'config/read': { config },
    'account/read': { account: profile, requiresOpenaiAuth: true, userId: 'private-id' },
    'thread/start': ready,
    'thread/turns/list': { data: [last], itemsRevision: 'rev1' },
    'thread/resume': ready,
    'turn/start': { turn: { id: turn, status: 'inProgress' } },
    'turn/steer': { turnId: turn },
    ...replies,
  }
  const result = liveProtocol(
    opts,
    (message) => {
      sent.push(message)
      const result = results[String(message.method)]
      const value = typeof result === 'function' ? result() : result
      if (value) queueMicrotask(() => emit({ id: message.id, result: value }))
    },
    (receive) => {
      emit = receive
    },
  )
  const notify = (method: string, params: Data) =>
    emit({ method, params: { threadId: thread, turnId: turn, ...params } })
  function finish() {
    notify('thread/tokenUsage/updated', {
      tokenUsage: { last: { inputTokens: 25, outputTokens: 13, cachedInputTokens: 3 } },
    })
    notify('item/completed', {
      item: {
        type: 'agentMessage',
        text: '{"summary":"ok","question":"","edits":[]}',
        phase: 'final_answer',
      },
    })
    notify('turn/completed', { turn: { id: turn, status: 'completed' } })
  }
  return {
    sent,
    result,
    started: started.promise,
    controller,
    notify,
    finish,
    emit: (msg: unknown) => emit(msg),
    sends: () => sends,
  }
}
test('Codex live locks stdio, login and isolation flags, rejecting additional command options', () => {
  assert.deepEqual(args.slice(0, 6), [
    'app-server',
    '--listen',
    'stdio://',
    '--forced-login-method',
    'chatgpt',
    '--strict-config',
  ])
  for (const x of [
    'mcp_servers={}',
    'web_search="disabled"',
    'model_provider="openai"',
    'sandbox_mode="read-only"',
  ])
    assert.ok(args.includes(x))
  assert.throws(() => liveArgs(['--disable', 'hooks']), /CODEX_LIVE_CONTROLS/)
  assert.throws(() => liveArgs([...featureArgs, '--enable', 'shell_tool']), /CODEX_LIVE_CONTROLS/)
})
test('Codex live declines overridden endpoints and conflicting authentication before opening a thread', async () => {
  for (const override of [{ chatgpt_base_url: 'https://example.invalid/' }, { forced_login_method: 'api' }]) {
    const attempt = mock({}, { 'config/read': { config: { ...config, ...override } } })
    await assert.rejects(attempt.result, /CODEX_LIVE_CONFIG/)
    assert.equal(attempt.sends(), 0)
    assert.ok(!attempt.sent.some((m) => m.method === 'account/read' || m.method === 'thread/start'))
  }
})
test('Codex passes numeric rate observations and leaves an absent cache counter unknown', async () => {
  const trace:unknown[]=[]
  const call=mock({onMeter:row=>trace.push(row)})
  await call.started
  call.notify('account/rateLimits/updated',{rateLimits:{
    account:'DO_NOT_STORE',primary:{usedPercent:12,resetsAt:10000,windowDurationMins:300}
  }})
  call.notify('thread/tokenUsage/updated',{tokenUsage:{
    modelContextWindow:512,last:{inputTokens:250,outputTokens:90}
  }})
  call.notify('item/completed',{item:{type:'agentMessage',text:'{}',phase:'final_answer'}})
  call.notify('turn/completed',{turn:{id:turn,status:'completed'}})
  assert.deepEqual((await call.result).usage,{input_tokens:250,output_tokens:90})
  assert.deepEqual(trace,[{limits:[{window:300,percent:12,reset:10000000}]},{context:512}])
})
test('Codex live uses only the completed turn’s final cached input observation', async () => {
  for (const cachedInputTokens of [undefined, 26, 0, 3]) {
    const trace: unknown[] = []
    const call = mock({ onMeter: (sample) => trace.push(sample) })
    await call.started
    for (const cached of [10, cachedInputTokens]) {
      call.notify('thread/tokenUsage/updated', { tokenUsage: {
        last: { inputTokens: 25, outputTokens: 13, cachedInputTokens: cached },
      } })
    }
    call.notify('item/completed', { item: { type: 'agentMessage', text: '{}', phase: 'final_answer' } })
    call.notify('turn/completed', { turn: { id: turn, status: 'completed' } })
    assert.deepEqual((await call.result).usage, {
      input_tokens: 25, output_tokens: 13,
      ...(cachedInputTokens == null ? {} : { cached_input_tokens: cachedInputTokens }),
    })
    assert.deepEqual(trace, cachedInputTokens != null && cachedInputTokens <= 25 ? [{ cacheBasis: 'input-detail' }] : [])
  }
})
test('Codex live starts a typed turn, binds steering to the turn and resumes only the same account', async () => {
  const first = mock()
  const state = await first.started
  assert.match(state.account, /^[0-9a-f]{64}$/)
  assert.equal(first.sends(), 1)
  await state.steer('One more constraint')
  const start = first.sent.find((m) => m.method === 'turn/start')!.params as Data
  assert.deepEqual(start.sandboxPolicy, { type: 'readOnly', networkAccess: false })
  assert.ok(start.outputSchema)
  assert.deepEqual(first.sent.find((m) => m.method === 'turn/steer')?.params, {
    threadId: thread,
    expectedTurnId: turn,
    input: [{ type: 'text', text: 'One more constraint', text_elements: [] }],
  })
  first.finish()
  const answer = await first.result
  assert.equal(JSON.parse(answer.text).summary, 'ok')
  assert.deepEqual(answer.usage, { input_tokens: 25, output_tokens: 13, cached_input_tokens: 3 })
  await assert.rejects(state.steer('late'), /CANCELLED/)
  const next = mock({ resume: thread, expectedAccount: state.account, expectedPreviousTurn: last.id })
  await next.started
  assert.ok(next.sent.some((m) => m.method === 'thread/resume'))
  assert.ok(!next.sent.some((m) => m.method === 'thread/start'))
  assert.deepEqual(
    next.sent.filter((m) => m.method === 'thread/turns/list').map((m) => m.params),
    Array(2).fill({ threadId: thread, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }),
  )
  next.finish()
  await next.result
})
test('Codex live rejects a missing or externally advanced thread and a previous scratch directory', async () => {
  const first = mock()
  const state = await first.started
  first.finish()
  await first.result
  const binding = { resume: thread, expectedAccount: state.account, expectedPreviousTurn: last.id }
  for (const response of [
    { data: [] },
    { data: [{ ...last, id: 'foreign' }] },
    { data: [{ ...last, status: 'inProgress' }] },
    { data: [last], itemsRevision: 'rev2' },
  ]) {
    let count = 0
    const changed = mock(binding, {
      'thread/turns/list': () => (++count === 1 ? { data: [last], itemsRevision: 'rev1' } : response),
    })
    await assert.rejects(changed.result, /CODEX_THREAD_CHANGED/)
    assert.equal(changed.sends(), 0)
    assert.ok(!changed.sent.some((m) => m.method === 'turn/start'))
  }
  const missing = mock({ resume: thread, expectedAccount: state.account })
  await assert.rejects(missing.result, /CODEX_PREVIOUS_TURN_REQUIRED/)
  assert.equal(missing.sent.length, 0)
  const old = mock({ ...binding, cwd: cwd + '-next' })
  await assert.rejects(old.result, /CODEX_LIVE_CONTROLS/)
  assert.equal(old.sends(), 0)
  const newCwd = cwd + '-next'
  const fresh = mock(
    { ...binding, cwd: newCwd },
    {
      'thread/resume': { ...ready, cwd: newCwd, thread: { ...ready.thread, cwd: newCwd } },
    },
  )
  await fresh.started
  assert.equal((fresh.sent.find((m) => m.method === 'thread/resume')?.params as Data).cwd, newCwd)
  fresh.finish()
  await fresh.result
})
test('Codex live refuses account changes, model replacement, tool overrides and inherited instructions before dispatch', async () => {
  for (const value of [
    mock({ resume: thread }),
    mock({ resume: thread, expectedAccount: 'wrong', expectedPreviousTurn: last.id }),
    mock({}, { 'account/read': { account: { type: 'apiKey' }, requiresOpenaiAuth: true } }),
    mock({}, { 'thread/start': { ...ready, model: 'different' } }),
    mock({}, { 'thread/start': { ...ready, instructionSources: ['hidden.md'] } }),
    mock({}, { 'thread/start': { ...ready, sandbox: { type: 'workspaceWrite' } } }),
    mock({}, { 'config/read': { config: { ...config, mcp_servers: { a: {} } } } }),
    mock({}, { 'config/read': { config: { ...config, chatgpt_base_url: 'unexpected' } } }),
  ].map((x) => ({ x, rejected: assert.rejects(x.result, /CODEX_/) }))) {
    await value.rejected
    assert.equal(value.x.sends(), 0)
    assert.ok(!value.x.sent.some((m) => m.method === 'turn/start'))
  }
})
test('Codex live refuses server approvals and interrupts on cancellation, tools and reroutes', async () => {
  for (const trigger of ['cancel', 'permission', 'tool', 'reroute']) {
    const m = mock()
    await m.started
    if (trigger === 'cancel') m.controller.abort()
    if (trigger === 'permission')
      m.emit({ id: 112, method: 'item/commandExecution/requestApproval', params: {} })
    if (trigger === 'tool') m.notify('item/started', { item: { type: 'fileChange' } })
    if (trigger === 'reroute') m.notify('model/rerouted', {})
    await assert.rejects(m.result, /CANCELLED|CODEX_/)
    assert.ok(m.sent.some((e) => e.method === 'turn/interrupt'))
    assert.doesNotMatch(JSON.stringify(m.sent), /acceptForSession|allowOnce|private@example/)
  }
})

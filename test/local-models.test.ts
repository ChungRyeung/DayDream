import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import { linkDisabled, localAdapter } from '../daemon/local-models.ts'
import type { ProviderRequest } from '../daemon/provider-types.ts'

// Real HTTP and JSON on an ephemeral loopback port. Substitute only the OS
// attestations and the responses, without assuming either app is installed.
async function fixture(t: TestContext, provider: 'ollama' | 'lmstudio' = 'ollama') {
  const ollama = provider === 'ollama'
  const name = ollama ? 'qwen2.5:3b' : 'qwen/qwen3'
  const blob = 'C:\\Users\\test\\.ollama\\models\\blobs\\sha256-' + '1'.repeat(64)
  const owner = { executable: provider + '.exe', version: '1.2.3', identity: 'a', linkDisabled: true }
  const tags = { name, model: name, digest: '1'.repeat(64), size: 12345, details: { format: 'gguf' } }
  const studio = {
    type: 'llm',
    key: name,
    size_bytes: 12345,
    format: 'gguf',
    max_context_length: 8192,
    loaded_instances: [{ id: name, config: { context_length: 4096 } }],
  }
  const state = {
    owner,
    disabled: true,
    weights: true,
    redirect: false,
    close: false,
    stall: false,
    models: ollama ? ([tags] as unknown[]) : ([studio] as unknown[]),
    show: {
      modelfile: 'FROM ' + blob + '\n',
      capabilities: ['completion'],
      model_info: { 'general.architecture': 'qwen2', 'qwen2.context_length': 8192 },
    } as Record<string, unknown>,
    stop: 'stop',
    requestedModel: name,
    responseModel: name,
    body: {} as Record<string, unknown>,
    extra: {} as Record<string, unknown>,
    onChat: () => {},
    edit: { path: 'lib/a.ts', content: 'answer = 42\n' },
    seen: [] as string[],
    chats: [] as string[],
    tokens: 20,
    tools: [] as unknown[],
    raw: '',
  }
  const peers = new Set<number>()
  const chatStarted = Promise.withResolvers<void>()
  const server = createServer(async (req, res) => {
    assert.equal(req.socket.remoteAddress, '127.0.0.1')
    assert.equal(peers.has(req.socket.remotePort!), true)
    assert.equal(req.headers.authorization, undefined)
    const path = req.url!
    state.seen.push(path)
    if (state.redirect) {
      res.writeHead(307, { Location: '/must-not-follow' }).end()
      return
    }
    if (state.close) res.setHeader('Connection', 'close')
    const reply = (json: unknown) =>
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(json))
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    switch (path) {
      case '/api/version':
        return reply({ version: owner.version })
      case '/api/status':
        return reply({ cloud: { disabled: state.disabled } })
      case '/api/v1/models':
      case '/api/tags':
        return reply({ models: state.models })
      case '/api/show':
        assert.deepEqual(JSON.parse(raw), { model: name })
        return reply(state.show)
      case '/api/chat':
      case '/v1/chat/completions':
        break
      default:
        assert.fail('unexpected request ' + path)
    }
    state.chats.push(raw)
    chatStarted.resolve()
    if (state.stall) return
    const body = JSON.parse(raw)
    assert.equal(body.model, state.requestedModel)
    assert.equal(body.stream, false)
    assert.equal(body.tools, undefined)
    const data = JSON.parse(body.messages.at(-1).content)
    const schema = ollama ? body.format : body.response_format.json_schema.schema
    if (data.fingerprint) assert.deepEqual(schema.properties.fingerprint.enum, [data.fingerprint])
    else if (data.targetHash) {
      assert.deepEqual(schema.properties.targetHash.enum, [data.targetHash])
      assert.deepEqual(
        schema.properties.scope.items.enum,
        data.files.map((f: { path: string }) => f.path),
      )
    } else assert.deepEqual(schema.required, ['summary'])
    state.onChat()
    const content =
      state.raw ||
      JSON.stringify({
        fingerprint: data.fingerprint,
        summary: 'updated',
        question: '',
        edits: [state.edit],
        ...state.body,
      })
    const message = { role: 'assistant', content, tool_calls: state.tools }
    const result = ollama
      ? { done: true, done_reason: state.stop, prompt_eval_count: 100, eval_count: state.tokens, message }
      : {
          choices: [{ finish_reason: state.stop, message }],
          usage: { prompt_tokens: 100, completion_tokens: state.tokens },
        }
    return reply({ model: state.responseModel, ...result, ...state.extra })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const adapter = localAdapter(provider, {
    port: address.port,
    owner: async (id, peer) => {
      assert.equal(id, provider)
      peers.add(peer)
      return owner
    },
    weights: async (path, size) => state.weights && path === blob && size === tags.size,
  })
  const control = new AbortController()
  const input: ProviderRequest = {
    cwd: 'C:\\unused-workspace',
    model: name,
    instruction: 'Make answer equal 42.',
    files: [{ path: 'lib/a.ts', content: 'answer = 41\n' }],
    signal: control.signal,
    localOnly: true,
    onSession: () => assert.fail(),
  }
  const profile = await adapter.probe()
  assert.deepEqual(profile.reasons, [])
  const generate = (overrides: Partial<ProviderRequest> = {}) =>
    adapter.generate(profile, { ...input, ...overrides })
  return {
    state,
    input,
    generate,
    profile,
    adapter,
    probe: adapter.probe,
    control,
    chatStarted: chatStarted.promise,
  }
}

test('a local test author may only append to a selected test file', async (t) => {
  const { state, generate } = await fixture(t)
  const path = 'a.test.mjs',
    content = "import test from 'node:test'\r\ntest('prior',()=>{})\r\n"
  const files = [
    { path, content },
    { path: 'a.mjs', content: 'export default 0' },
  ]
  const options = { files, readOnly: ['a.mjs'], appendTests: true }
  state.body = { edits: [{ path, append: "test('extra',()=>{})" }] }
  const result = await generate(options)
  assert.deepEqual(result.edits, [{ path, content: content + "test('extra',()=>{})\r\n" }])
  state.body = { edits: [{ path, content: 'replace' }] }
  await assert.rejects(generate(options), /LOCAL_INVALID_OUTPUT/)
  state.body = { edits: [{ path: 'a.mjs', append: 'write' }] }
  await assert.rejects(generate(options), /LOCAL_OUT_OF_SCOPE/)
})
for (const provider of ['ollama', 'lmstudio'] as const) {
  test(
    'V17/V93 · ' +
      provider +
      ' separates planning, coding, append-only tests and scope-bound reviews over HTTP',
    async (t) => {
      const { state, generate, input } = await fixture(t, provider)
      state.raw = JSON.stringify({ summary: 'Check the boundary at 42 and add a regression test.' })
      const plan = await generate({ task: 'plan' })
      assert.deepEqual(plan.edits, [])
      assert.match(plan.summary, /boundary/)
      state.raw = ''
      const code = await generate()
      const reference = { path: 'a.test.mjs', content: "import test from 'node:test'\n" }
      const append = "test('answer', () => {})"
      state.body = { edits: [{ path: reference.path, append }] }
      const tests = await generate({
        files: [...code.edits, reference],
        appendTests: true,
        readOnly: [input.files[0].path],
      })
      assert.deepEqual(tests.edits, [{ path: reference.path, content: reference.content + append + '\n' }])
      const files = [...code.edits, ...tests.edits]
      const targetHash = '3'.repeat(64)
      const review = {
        targetHash,
        scope: files.map((f) => f.path),
        verdict: 'approved',
        summary: 'Answer is 42 as required.',
        findings: [],
      }
      state.raw = JSON.stringify(review)
      const result = await generate({ task: 'review', files, targetHash })
      assert.equal(result.verdict, 'approved')
      assert.deepEqual(result.reviewedPaths, review.scope)
      assert.deepEqual(result.edits, [])
      assert.equal(state.chats.length, 4)
      for (const row of state.chats) assert.ok(!row.includes(input.cwd))
      state.raw = JSON.stringify({ ...review, targetHash: '4'.repeat(64) })
      await assert.rejects(generate({ task: 'review', files, targetHash }), /REVIEW_TARGET_CHANGED/)
      state.raw = JSON.stringify({ ...review, scope: [files[0].path] })
      await assert.rejects(generate({ task: 'review', files, targetHash }), /REVIEW_SCOPE_MISMATCH/)
      state.raw = JSON.stringify({ ...review, edits: code.edits })
      await assert.rejects(generate({ task: 'review', files, targetHash }), /ROLE_INVALID_OUTPUT/)
    },
  )
  test(
    'V93 · ' + provider + ' rejects a generation if the model behind the selected name changes mid-turn',
    async (t) => {
      const { state, generate } = await fixture(t, provider)
      state.onChat = () => {
        if (provider === 'ollama') (state.models[0] as { digest: string }).digest = '2'.repeat(64)
        else (state.models[0] as { size_bytes: number }).size_bytes++
      }
      await assert.rejects(generate(), /LOCAL_PROFILE_CHANGED/)
      assert.equal(state.chats.length, 1)
    },
  )
  test(provider + ' sends only approved text over the verified connection', async (t) => {
    const { state, profile, input, generate } = await fixture(t, provider)
    assert.equal(profile.profileId, provider + '.local.v1')
    assert.deepEqual(profile.verifiedModels, [input.model])
    assert.equal(profile.localOnlyVerified, true)
    const proposal = await generate()
    assert.deepEqual(proposal.edits, [state.edit])
    assert.equal(proposal.actualModel, input.model)
    assert.deepEqual(proposal.usage, { input_tokens: 100, output_tokens: 20 })
    assert.equal(state.chats.length, 1)
    assert.doesNotMatch(state.chats[0], /unused-workspace/)
    const data = JSON.parse(JSON.parse(state.chats[0]).messages.at(-1).content)
    assert.deepEqual(data.files, input.files)
    assert.deepEqual(data.allowed, ['lib/a.ts'])
  })
  test(provider + ' retains only verified malformed-response counts without reporting delivery twice', async (t) => {
    const { state, generate } = await fixture(t, provider)
    const failed: unknown[] = []
    const replies: unknown[] = []
    const options: Partial<ProviderRequest> = {
      onMeter: (sample) => { if (sample.failedUsage) failed.push(sample.failedUsage) },
      onReply: (usage) => replies.push(usage),
    }
    state.raw = '{"private":'
    await assert.rejects(generate(options), /LOCAL_INVALID_OUTPUT/)
    const measured = { input_tokens: 100, output_tokens: 20 }
    assert.deepEqual(failed.splice(0), [measured])
    assert.deepEqual(replies, [])
    state.tokens = -1
    await assert.rejects(generate(options), /LOCAL_USAGE_MISSING/)
    state.tokens = 20
    state.raw = ''
    await generate(options)
    assert.deepEqual(failed, [])
    assert.deepEqual(replies, [measured])
  })
  test(provider + ' rejects incomplete output, tools, truncation and model substitution', async (t) => {
    const { state, generate } = await fixture(t, provider)
    state.stop = 'length'
    await assert.rejects(generate(), /LOCAL_OUTPUT_LIMIT/)
    state.stop = 'unknown'
    await assert.rejects(generate(), /LOCAL_INCOMPLETE_TURN/)
    state.stop = 'stop'
    state.tokens = 4096
    await assert.rejects(generate(), /LOCAL_OUTPUT_LIMIT/)
    state.tokens = 0
    await assert.rejects(generate(), /LOCAL_USAGE_MISSING/)
    state.tokens = 20
    state.extra =
      provider === 'ollama'
        ? { prompt_eval_count: 8192 }
        : { usage: { prompt_tokens: 4096, completion_tokens: 20 } }
    await assert.rejects(generate(), /LOCAL_CONTEXT_LIMIT/)
    state.extra = {}
    state.tools = [{ function: 'shell' }]
    await assert.rejects(generate(), /LOCAL_UNEXPECTED_MESSAGE/)
    state.tools = []
    state.raw = '{"incomplete":'
    await assert.rejects(generate(), /LOCAL_INVALID_OUTPUT/)
    state.raw = ''
    state.responseModel = 'different'
    await assert.rejects(generate(), /LOCAL_MODEL_CHANGED/)
  })
}
test('V93 · LM Studio sends the selected instance ID and excludes ambiguous, remote and unloaded routes', async (t) => {
  const { state, input, adapter } = await fixture(t, 'lmstudio')
  const id = 'local-planner'
  const active = { id, config: { context_length: 4096 } }
  const row = {
    ...(state.models[0] as object),
    loaded_instances: [active, { id: 'local-coder', config: { context_length: 8192 } }],
  }
  state.models = [row]
  state.owner.version = '1.2.3+456'
  const ready = await adapter.probe()
  assert.deepEqual(ready.models, ['local-coder', id])
  assert.deepEqual(ready.installedModels, [input.model])
  state.requestedModel = id
  state.responseModel = id
  const generate = () => adapter.generate(ready, { ...input, model: id })
  const result = await generate()
  assert.equal(result.actualModel, id)
  assert.equal(JSON.parse(state.chats[0]).model, id)
  await assert.rejects(adapter.generate(ready, input), /LOCAL_MODEL_UNVERIFIED/)
  for (const other of [
    { key: id, loaded_instances: [] },
    { key: 'another', loaded_instances: [active] },
    { key: 'another', remote_host: 'proxy.invalid', loaded_instances: [{ ...active, id: id.toUpperCase() }] },
    { key: 'another', variants: [id] },
    { key: 'another', selected_variant: id },
  ]) {
    state.models = [row, other]
    assert.deepEqual((await adapter.probe()).models, ['local-coder'])
    await assert.rejects(generate(), /LOCAL_PROFILE_CHANGED/)
  }
  state.models = [
    { ...row, loaded_instances: [{ ...active, config: { ...active.config, remote_host: 'proxy.invalid' } }] },
  ]
  assert.equal((await adapter.probe()).available, false)
  assert.equal(state.chats.length, 1)
})
test('V93 · LM Link reactivation during a turn invalidates the result before it can be applied', async (t) => {
  const { state, generate } = await fixture(t, 'lmstudio')
  state.onChat = () => {
    state.owner.linkDisabled = false
  }
  await assert.rejects(generate(), /LOCAL_PROFILE_CHANGED/)
  assert.equal(state.chats.length, 1)
})
test('V17 · changed input at the final local send boundary never reaches HTTP chat', async (t) => {
  const { state, input, generate } = await fixture(t)
  await assert.rejects(
    generate({
      beforeSend: async () => {
        input.files[0].content = 'edited after planning'
      },
    }),
    /LOCAL_STALE_PROPOSAL/,
  )
  assert.equal(state.chats.length, 0)
})

test('Cloud aliases, proxy metadata and absent GGUFs do not qualify as local weights', async (t) => {
  const { state, probe, generate } = await fixture(t)
  const original = state.models[0] as object
  state.models = [
    { ...original, remote_host: 'https://example.invalid' },
    { ...original, name: 'g:cloud', model: 'g:cloud' },
    { ...original, name: 'h-cloud', model: 'h-cloud' },
    { ...original, name: 'indirect', model: 'indirect', remote_model: 'elsewhere' },
  ]
  const count = state.seen.length
  assert.deepEqual((await probe()).reasons, ['LOCAL_NO_MODELS'])
  state.models = [original, { ...original, remote_host: 'proxy.invalid' }]
  assert.deepEqual((await probe()).reasons, ['LOCAL_AMBIGUOUS_MODEL'])
  assert.equal(state.seen.slice(count).includes('/api/show'), false)
  state.models = [original]
  state.weights = false
  assert.equal((await probe()).available, false)
  state.weights = true
  state.show.remote_host = 'external'
  assert.deepEqual((await probe()).verifiedModels, [])
  delete state.show.remote_host
  state.disabled = false
  assert.equal((await probe()).localOnlyVerified, false)
  await assert.rejects(generate(), /LOCAL_PROFILE_CHANGED/)
  state.disabled = true
  state.owner.identity = 'changed-process'
  await assert.rejects(generate(), /LOCAL_PROFILE_CHANGED/)
  assert.equal(state.chats.length, 0)
})
test('LM Link and ambiguous or unloaded model instances block even ordinary code submission', async (t) => {
  const { state, probe, generate } = await fixture(t, 'lmstudio')
  assert.equal(linkDisabled({ enabled: false, peers: [] }), true)
  for (const status of [
    { enabled: true, peers: [] },
    { enabled: false, peers: [{}] },
    { enabled: false, status: 'connected' },
    { connected: false },
    null,
  ]) {
    assert.equal(linkDisabled(status), false)
  }
  state.owner.linkDisabled = false
  assert.equal((await probe()).available, false)
  await assert.rejects(generate({ localOnly: false }), /LOCAL_PROFILE_CHANGED/)
  state.owner.linkDisabled = true
  const model = state.models[0] as { loaded_instances: unknown[] }
  model.loaded_instances.push(model.loaded_instances[0])
  assert.equal((await probe()).available, false)
  model.loaded_instances = []
  assert.equal((await probe()).available, false)
  assert.deepEqual(state.chats, [])
})
test('Refuse redirects, server reconnect, arbitrary models, oversized prompts and secrets before chat', async (t) => {
  const { state, generate } = await fixture(t)
  await assert.rejects(generate({ model: 'other:cloud' }), /LOCAL_MODEL_UNVERIFIED/)
  await assert.rejects(generate({ instruction: 'api_key=notasecret' }), /SECRET_DETECTED/)
  await assert.rejects(generate({ instruction: 'x'.repeat(9000) }), /LOCAL_CONTEXT_LIMIT/)
  state.redirect = true
  await assert.rejects(generate(), /LOCAL_REDIRECT_BLOCKED/)
  state.redirect = false
  state.close = true
  await assert.rejects(generate(), /LOCAL_CONNECTION_CHANGED|LOCAL_CONNECTION_FAILED/)
  assert.deepEqual(state.chats, [])
})
test('Only a matching, in-scope, non-empty full replacement is a proposal', async (t) => {
  const { state, generate, input } = await fixture(t)
  for (const [body, code] of [
    [{ fingerprint: 'stale' }, /LOCAL_STALE_PROPOSAL/],
    [{ edits: [], summary: 'done' }, /LOCAL_NO_EDITS/],
    [{ edits: input.files }, /LOCAL_NO_EDITS/],
    [{ edits: [{ ...state.edit, line: 1 }] }, /LOCAL_INVALID_OUTPUT/],
    [{ edits: [{ ...state.edit, content: 'password = "notasecret"' }] }, /SECRET_DETECTED/],
    [{ edits: [{ ...state.edit, path: '../other.js' }] }, /LOCAL_OUT_OF_SCOPE/],
    [{ edits: [state.edit, state.edit] }, /LOCAL_OUT_OF_SCOPE/],
    [{ question: 'What?' }, /LOCAL_INVALID_OUTPUT/],
  ] as const) {
    state.body = body
    await assert.rejects(generate(), code)
  }
  state.body = { edits: [], question: 'Which change?' }
  assert.equal((await generate()).question, 'Which change?')
  state.body = { edits: [] }
  await assert.rejects(generate({ create: ['new.ts'] }), /LOCAL_MISSING_CREATION/)
  const move = { from: state.edit.path, to: 'moved.ts' }
  state.body = { edits: [state.edit] }
  await assert.rejects(generate({ moves: [move] }), /LOCAL_OUT_OF_SCOPE/)
  state.body = { edits: [{ ...state.edit, path: move.to }] }
  assert.equal((await generate({ moves: [move] })).edits[0].path, move.to)
})
test('Abort cancels an outstanding HTTP turn and a cancelled request never retries', async (t) => {
  const { state, control, chatStarted, generate } = await fixture(t)
  state.stall = true
  const running = generate()
  await chatStarted
  control.abort()
  await assert.rejects(running, /CANCELLED/)
  await assert.rejects(generate(), /CANCELLED/)
  assert.equal(state.chats.length, 1)
})

test('Ollama research license metadata blocks a model even if its tag is changed before a run', async (t) => {
  const { state, probe, input, adapter } = await fixture(t)
  state.show.license = 'Qwen RESEARCH LICENSE AGREEMENT'
  const profile = await probe()
  assert.deepEqual(profile.researchModels, [input.model])
  await assert.rejects(adapter.generate(profile, input), /RESEARCH_MODEL_RESTRICTED/)
  assert.equal(state.chats.length, 0)
})

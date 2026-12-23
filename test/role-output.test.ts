import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { parseCloudTurn } from '../daemon/cloud.ts'
import { parseTurn, editScope, parseProposal } from '../daemon/codex.ts'
import { localAdapter } from '../daemon/local-models.ts'
import { parseRole, roleInput } from '../daemon/role-output.ts'
import type { ProviderRequest, Proposal } from '../daemon/provider-types.ts'

const files = [
  { path: 'src/count.mjs', content: 'export const count = n => n * 2\n' },
  {
    path: 'test/count.test.mjs',
    content: 'import {count} from "../src/count.mjs"\nif (count(3) !== 6) throw Error()\n',
  },
]
const targetHash = '4a'.repeat(32)
const scope = files.map((f) => f.path)
const plan = { summary: 'Double n, then check that count(3) returns 6.' }
const approval = {
  targetHash,
  scope,
  summary: 'The multiplication matches the assertion for count(3).',
  verdict: 'approved',
  findings: [],
}
const finding = {
  path: scope[1],
  line: 2,
  severity: 'medium',
  owner: 'test',
  evidence: 'Only the positive case is covered.',
  request: 'Add a zero case.',
}
const request = (task?: ProviderRequest['task']): ProviderRequest => ({
  files,
  instruction: 'Double n. @private.txt',
  cwd: 'X:\\private-workspace',
  task,
  targetHash: task === 'review' ? targetHash : undefined,
  signal: new AbortController().signal,
  onSession: () => {},
})
const usage = { input_tokens: 100, output_tokens: 40 }
const stream = (events: unknown[]) => events.map((e) => JSON.stringify(e)).join('\n')
function parse(provider: 'codex' | 'claude' | 'gemini', req: ProviderRequest, value: unknown): Proposal {
  const body = JSON.stringify(value)
  if (provider === 'codex')
    return parseTurn(
      stream([
        { type: 'thread.started', thread_id: 'session-1' },
        { type: 'turn.started' },
        { type: 'item.completed', item: { type: 'agent_message', text: body } },
        { type: 'turn.completed', usage },
      ]),
      req,
    )
  return parseCloudTurn(
    provider,
    stream(
      provider === 'claude'
        ? [
            {
              type: 'system',
              subtype: 'init',
              session_id: 'session-1',
              model: 'claude-sonnet-5',
              apiKeySource: 'none',
              permissionMode: 'dontAsk',
              tools: [],
              mcp_servers: [],
            },
            { type: 'assistant', message: { content: [{ type: 'text', text: body }] } },
            {
              type: 'result',
              subtype: 'success',
              is_error: false,
              num_turns: 1,
              stop_reason: 'end_turn',
              result: body,
              usage,
            },
          ]
        : [
            { type: 'init', session_id: 'session-1', model: 'gemini-test' },
            { type: 'message', role: 'assistant', content: body },
            {
              type: 'result',
              status: 'success',
              stats: { ...usage, models: { 'gemini-test': {} }, tool_calls: 0 },
            },
          ],
    ),
    req,
  )
}

for (const provider of ['codex', 'claude', 'gemini'] as const) {
  test(provider + ' accepts only a role-specific plan or a complete review of this exact target', () => {
    const planner = request('plan')
    const result = parse(provider, planner, plan)
    assert.deepEqual(result.edits, [])
    assert.equal(result.summary, plan.summary)
    const review = request('review')
    const sessionIds: string[] = []
    review.onSession = (id) => sessionIds.push(id)
    const verified = parse(provider, review, approval)
    assert.deepEqual(sessionIds, ['session-1'])
    assert.deepEqual(verified.edits, [])
    assert.equal((verified.usage as typeof usage).output_tokens, 40)
    assert.equal(verified.targetHash, targetHash)
    assert.equal(verified.verdict, 'approved')
    assert.deepEqual(verified.reviewedPaths, scope)
    const changes = parse(provider, review, {
      ...approval,
      verdict: 'changes_requested',
      findings: [finding],
    })
    assert.deepEqual(changes.findings, [finding])
    for (const invalid of [
      'approved',
      plan,
      { ...approval, edits: [] },
      { ...approval, scope: scope.slice(0, 1) },
      { ...approval, targetHash: 'f'.repeat(64) },
      { ...approval, verdict: 'advisory' },
      { ...approval, verdict: 'blocked' },
      { ...approval, findings: [finding] },
    ])
      assert.throws(() => parse(provider, review, invalid))
    const edit = { summary: 'fixed', question: '', edits: [{ ...files[1], content: 'throw Error()' }] }
    assert.throws(() => parse(provider, planner, edit))
    assert.throws(() => parse(provider, review, edit))
    assert.throws(() => parse(provider, { ...request(), readOnly: [files[1].path] }, edit), /OUT_OF_SCOPE/)
  })
}

test('V74: verify evidence, line anchors, scope and ownership before promoting findings', () => {
  const r = request('review')
  const changes = { ...approval, verdict: 'blocked', findings: [finding] }
  assert.equal(parseRole(changes, r).verdict, 'blocked')
  assert.equal(parseRole({ ...approval, verdict: 'unverified' }, r).verdict, 'unverified')
  for (const value of [
    { owner: 'operator' },
    { line: 3 },
    { line: 1.5 },
    { line: -1 },
    { path: '../../stray' },
    { severity: 'unknown' },
    { request: ' ' },
    { evidence: 'password = 1234567890' },
    { request: '\u202ex' },
    { request: 'x'.repeat(1025) },
    { edits: [] },
  ])
    assert.throws(() => parseRole({ ...changes, findings: [{ ...finding, ...value }] }, r))
  assert.throws(() => parseRole('{', r))
  assert.throws(() => parseRole({ ...approval, scope: [scope[0], scope[0]] }, r))
  assert.throws(() => parseRole({ ...approval, summary: 'done' }, r))
  assert.throws(() => roleInput({ ...r, targetHash: undefined }))
  assert.throws(() => roleInput({ ...r, create: ['new.ts'] }), /ROLE_READ_ONLY/)
  assert.throws(() => roleInput({ ...r, files: [] }))
  assert.throws(() => roleInput({ ...r, files: [{ path: '.env', content: 'secret' }] }))
  const { user } = roleInput(r)
  assert.ok(!user.includes('@') && !user.includes(r.cwd))
  assert.equal(JSON.parse(user).instruction, r.instruction)
})

test('reference-only code never becomes writable by the test author', () => {
  const req = { ...request(), files: [files[0]], readOnly: [scope[0]], create: [scope[1]] }
  assert.deepEqual([...editScope(req)], [scope[1]])
  const edit = { summary: 'Added test', question: '', edits: [files[1]] }
  assert.deepEqual(parseProposal(JSON.stringify(edit), req).edits, [files[1]])
  assert.throws(() => editScope({ ...req, readOnly: [scope[1]] }), /READ_ONLY_SCOPE_INVALID/)
  assert.throws(() => editScope({ ...req, remove: [scope[0]] }), /READ_ONLY_SCOPE_INVALID/)
  assert.throws(
    () => editScope({ ...req, moves: [{ from: scope[0], to: 'lib.mjs' }] }),
    /READ_ONLY_SCOPE_INVALID/,
  )
})

// Exercise real loopback JSON and the exact schema used by both local backends.
async function local(t: TestContext, provider: 'ollama' | 'lmstudio') {
  const ollama = provider === 'ollama',
    model = 'test-model'
  const version = '1.0.0'
  const state = { stale: false, wrongFile: false }
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const reply = (value: unknown) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    const item = ollama
      ? { name: model, model, size: 12, digest: targetHash, details: { format: 'gguf' } }
      : {
          type: 'llm',
          key: model,
          size_bytes: 12,
          format: 'gguf',
          max_context_length: 8192,
          loaded_instances: [{ id: model, config: { context_length: 8192 } }],
        }
    switch (req.url) {
      case '/api/version':
        return reply({ version })
      case '/api/status':
        return reply({ cloud: { disabled: true } })
      case '/api/tags':
      case '/api/v1/models':
        return reply({ models: [item] })
      case '/api/show':
        return reply({
          capabilities: ['completion'],
          model_info: { 'general.architecture': 'arch', 'arch.context_length': 8192 },
          modelfile: 'FROM C:\\models\\blobs\\sha256-' + targetHash,
        })
    }
    const raw = JSON.parse(Buffer.concat(chunks).toString())
    assert.equal(raw.tools, undefined)
    const shape = ollama ? raw.format : raw.response_format.json_schema.schema
    const data = JSON.parse(raw.messages[1].content)
    let content: unknown = plan
    if (shape.properties.verdict) {
      assert.deepEqual(shape.properties.targetHash.enum, [data.targetHash])
      assert.deepEqual(data.scope, scope)
      content = { ...approval, targetHash: state.stale ? '5'.repeat(64) : data.targetHash }
    } else if (shape.properties.edits) {
      assert.deepEqual(data.allowed, [scope[1]])
      content = {
        summary: 'check zero',
        question: '',
        fingerprint: data.fingerprint,
        edits: [
          { path: state.wrongFile ? scope[0] : scope[1], content: 'if (count(0)!==0) throw Error()\n' },
        ],
      }
    } else assert.deepEqual(shape.required, ['summary'])
    const message = { role: 'assistant', content: JSON.stringify(content) }
    return reply(
      ollama
        ? { model, done: true, done_reason: 'stop', message, prompt_eval_count: 100, eval_count: 40 }
        : {
            model,
            choices: [{ finish_reason: 'stop', message }],
            usage: { prompt_tokens: 100, completion_tokens: 40 },
          },
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const adapter = localAdapter(provider, {
    port: address.port,
    owner: async () => ({ identity: 'test', executable: 'test.exe', version, linkDisabled: true }),
    weights: async () => true,
  })
  const profile = await adapter.probe()
  assert.equal(profile.available, true)
  const invoke = (req: ProviderRequest) => adapter.generate(profile, { ...req, model, localOnly: true })
  return { state, invoke }
}
for (const provider of ['ollama', 'lmstudio'] as const) {
  test(provider + ' limits outputs to the planned role, scope and hash', async (t) => {
    const { state, invoke } = await local(t, provider)
    assert.equal((await invoke(request('plan'))).summary, plan.summary)
    assert.equal((await invoke(request('review'))).verdict, 'approved')
    state.stale = true
    await assert.rejects(invoke(request('review')), /REVIEW_TARGET_CHANGED/)
    const testAuthor = { ...request(), readOnly: [scope[0]] }
    assert.equal((await invoke(testAuthor)).edits[0].path, scope[1])
    state.wrongFile = true
    await assert.rejects(invoke(testAuthor), /LOCAL_OUT_OF_SCOPE/)
  })
}

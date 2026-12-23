import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { interactivePrompt, interactiveProposal } from '../daemon/interactive-format.ts'
import type { ProviderProgress, ProviderRequest } from '../daemon/provider-types.ts'
import { providerProgress } from '../daemon/provider-progress.ts'
import { localAdapter } from '../daemon/local-models.ts'
import { runManaged } from '../daemon/runner.ts'

const req = (extra: Partial<ProviderRequest> = {}): ProviderRequest => ({
  cwd: 'C:\\unshared',
  files: [
    { path: 'app.ts', content: 'export const answer = 41\n' },
    { path: 'app.test.ts', content: 'test("answer", old)\r\n' },
  ],
  readOnly: ['app.test.ts'],
  instruction: 'Change 41 to 42.',
  signal: new AbortController().signal,
  onSession() {},
  ...extra,
})
const edited = {
  summary: '변경안',
  question: '',
  edits: [{ path: 'app.ts', content: 'export const answer = 42\n' }],
}

test('interactive prompt is a single safe line scoped to file data, with no terminal references', () => {
  const input = req({ instruction: '!open\r\n@docs /reset \u009b\u2028\u2029\t말' })
  for (const task of [undefined, 'plan'] as const) {
    const line = interactivePrompt({ ...input, task })
    assert.doesNotMatch(line, /^[!/@]|[@\u0000-\u001f\u007f-\u009f\u2028\u2029]/u)
    assert.match(line, /\\u0040docs/)
    assert.match(line, /app\.ts/)
    assert.doesNotMatch(line, /unshared/)
  }
  assert.throws(() => interactivePrompt(req({ instruction: 'api_key=abcdefgh1234' })), /SECRET_DETECTED/)
  assert.throws(() => interactivePrompt(req({ task: 'bot-chat' })), /ROLE_INVALID_TASK/)
  assert.throws(
    () => interactivePrompt(req({ files: [{ path: 'x.ts', content: '\u001b[2J' }] })),
    /INVALID_TEXT/,
  )
})
test('selected interactive JSON must pass the existing edit scope, data and role checks', () => {
  const answer = interactiveProposal(req(), JSON.stringify(edited))
  assert.equal(answer.edits[0].content, edited.edits[0].content)
  assert.throws(() => interactiveProposal(req(), JSON.stringify(edited) + '\n{}'))
  assert.throws(() => interactiveProposal(req(), JSON.stringify({ ...edited, question: 'question' })))
  for (const path of ['another.ts', 'app.test.ts', '../x', 'app.ts\\tail'])
    assert.throws(() =>
      interactiveProposal(req(), JSON.stringify({ ...edited, edits: [{ path, content: 'text' }] })),
    )
  assert.throws(
    () =>
      interactiveProposal(
        req(),
        JSON.stringify({ ...edited, edits: [{ path: 'app.ts', content: '\u001b[2J' }] }),
      ),
    /INVALID_TEXT/,
  )
  assert.throws(() => interactiveProposal(req({ task: 'plan' }), JSON.stringify(edited)))
  assert.deepEqual(interactiveProposal(req({ task: 'plan' }), '{"summary":"run checks"}'), {
    summary: 'run checks',
    edits: [],
  })
  const targetHash = 'a'.repeat(64)
  const review = req({ task: 'review', targetHash })
  const raw = {
    summary: 'verified all tests',
    scope: ['app.ts', 'app.test.ts'],
    verdict: 'approved',
    findings: [],
    targetHash,
  }
  assert.equal(interactiveProposal(review, JSON.stringify(raw)).verdict, 'approved')
  assert.throws(
    () => interactiveProposal(review, JSON.stringify({ ...raw, targetHash: 'b'.repeat(64) })),
    /TARGET_CHANGED/,
  )
  assert.throws(
    () => interactiveProposal(review, JSON.stringify({ ...raw, scope: ['app.ts'] })),
    /SCOPE_MISMATCH/,
  )
})
test('manual append-only test authors cannot replace tests or edit references', () => {
  const input = req({ appendTests: true, readOnly: ['app.ts'] })
  const submit = (edit: object) => interactiveProposal(input, JSON.stringify({ ...edited, edits: [edit] }))
  assert.match(interactivePrompt(input), /"append":/)
  assert.equal(
    submit({ path: 'app.test.ts', append: 'test("new", next)\n' }).edits[0].content,
    'test("answer", old)\r\ntest("new", next)\r\n',
  )
  assert.throws(() => submit({ path: 'app.test.ts', content: 'replacement' }))
  assert.throws(() => submit({ path: 'app.ts', append: 'new text' }))
})
test('observer selects public provider events and verified summary only, independent of diagnostics or errors', () => {
  for (const vendor of ['codex', 'claude', 'gemini'] as const) {
    const rows: ProviderProgress[] = []
    const observer = providerProgress(vendor, req({ onProgress: (e) => rows.push(e) }))
    observer.onJsonLine!({ type: 'thread.started' })
    observer.start()
    for (const entry of [
      { type: 'thread.started', thread_id: 'private' },
      { type: 'item.completed', item: { type: 'reasoning', text: 'private' } },
      { type: 'item.completed', item: { type: 'agent_message', text: 'private' } },
      { type: 'system', subtype: 'init', session_id: 'private' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'private' }] } },
      { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 12 },
      { type: 'message', role: 'assistant', content: 'private' },
      { type: 'tool', cmd: 'private' },
      { type: 'error', message: 'private' },
    ])
      observer.onJsonLine!(entry)
    observer.finish(edited)
    assert.equal(rows[0].kind, 'start')
    assert.equal(rows.at(-1)?.kind, 'end')
    assert.ok(rows.some((x) => x.kind === 'status'))
    assert.deepEqual(
      rows.filter((x) => x.kind === 'output').map((x) => x.text),
      ['변경안'],
    )
    assert.doesNotMatch(JSON.stringify(rows), /private|reasoning|thinking|app\.ts|token|session_id/)
  }
  const rows: ProviderProgress[] = []
  const observer = providerProgress('codex', req({ onProgress: (e) => rows.push(e) }))
  observer.start()
  observer.finish({ ...edited, summary: '<think>do not show this</think>' })
  assert.equal(rows.find((e) => e.kind === 'output')?.text, '[비공개]')
  const failing = providerProgress(
    'claude',
    req({
      onProgress() {
        throw Error('observer is unavailable')
      },
    }),
  )
  failing.start()
  assert.equal(failing.finish(edited), edited)
})
test(
  'managed stdout tap handles split UTF-8 without leaking stderr, control trailer or mutating final bytes',
  { skip: process.platform !== 'win32' },
  async () => {
    const lines = [JSON.stringify({ key: '한글' }), JSON.stringify({ key: 'other' })]
    const payload = lines.join('\r\n')
    const seen: Record<string, unknown>[] = []
    const result = await runManaged(
      process.execPath,
      [
        '-e',
        "const b=Buffer.from(process.argv[1]);process.stderr.write('{}\\n');process.stdout.write(b.subarray(0,10));setTimeout(()=>process.stdout.write(b.subarray(10)),45)",
        payload,
      ],
      {
        cwd: import.meta.dirname,
        env: { SystemRoot: process.env.SystemRoot },
        onJsonLine: (e) => {
          seen.push(e)
          e.key = 'observed'
        },
      },
    )
    assert.equal(result.stdout, payload)
    assert.equal(result.code, 0)
    assert.deepEqual(seen, [{ key: 'observed' }, { key: 'observed' }])
  },
)
test('Ollama stream stays on the verified socket, with no text before validation and no acceptance of malformed frames', async (t) => {
  const model = 'gemma4:12b'
  const row = { name: model, model, details: { format: 'gguf' }, size: 1000, digest: '1'.repeat(64) }
  const endpoints: Record<string, object> = {
    '/api/version': { version: '1.2.3' },
    '/api/status': { cloud: { disabled: true } },
    '/api/tags': { models: [row] },
    '/api/show': {
      modelfile: 'FROM C:\\models\\sha256-' + row.digest,
      capabilities: ['completion'],
      model_info: { 'general.architecture': 'test', 'test.context_length': 8192 },
    },
  }
  const owner = { executable: 'ollama.exe', version: '1.2.3', identity: 'abc' }
  const peers = new Set<number>()
  const events: ProviderProgress[] = []
  let variant = 'normal'
  const server = createServer(async (req, res) => {
    assert.ok(peers.has(req.socket.remotePort!))
    const chunks = []
    for await (const b of req) chunks.push(b)
    if (req.url !== '/api/chat') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(endpoints[req.url!]))
      return
    }
    const body = JSON.parse(Buffer.concat(chunks).toString())
    assert.equal(body.stream, true)
    assert.equal(body.think, false)
    const first = {
      model,
      done: false,
      message: { role: 'assistant', content: '{"summary":"해', thinking: 'private' },
    }
    const end = {
      model,
      done: true,
      done_reason: 'stop',
      message: { role: 'assistant', content: '결"}' },
      prompt_eval_count: 64,
      eval_count: 13,
    }
    let frames: unknown[] = [first, end]
    if (variant === 'tool')
      frames = [{ ...first, message: { ...first.message, tool_calls: [{ cmd: 'private' }] } }, end]
    if (variant === 'remote') frames = [{ ...first, remote: true }, end]
    if (variant === 'model') frames = [{ ...first, model: 'wrong' }, end]
    if (variant === 'short') frames = [first]
    if (variant === 'extra') frames.push(end)
    if (variant === 'denied') frames = [first, { ...end, error: 'private' }]
    if (variant === 'changed') row.digest = '2'.repeat(64)
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' })
    const data = Buffer.from(frames.map((x) => JSON.stringify(x)).join('\r\n'))
    const cut = data.indexOf('해') + 1
    res.write(data.subarray(0, cut))
    if (variant === 'normal') {
      const line = data.indexOf(10, cut) + 1
      res.write(data.subarray(cut, line))
      await wait(70)
      assert.ok(events.some((e) => e.kind === 'status'))
      assert.equal(
        events.some((e) => e.kind === 'output'),
        false,
      )
      res.end(data.subarray(line))
    } else res.end(data.subarray(cut))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const adapter = localAdapter('ollama', {
    port: addr.port,
    owner: async (_, peer) => {
      peers.add(peer)
      return owner
    },
    weights: async () => true,
  })
  const profile = await adapter.probe()
  assert.equal(profile.available, true)
  const doRun = () =>
    adapter.generate(
      profile,
      req({ task: 'plan', localOnly: true, model, onProgress: (e) => events.push(e) }),
    )
  assert.equal((await doRun()).summary, '해결')
  assert.deepEqual(
    events.map((e) => e.kind),
    ['start', 'status', 'output', 'end'],
  )
  assert.doesNotMatch(JSON.stringify(events), /private|thinking/)
  for (variant of ['extra', 'short', 'tool', 'remote', 'model', 'denied', 'changed']) {
    events.length = 0
    await assert.rejects(doRun(), /LOCAL_/)
    assert.equal(
      events.some((e) => e.kind === 'output'),
      false,
    )
  }
})

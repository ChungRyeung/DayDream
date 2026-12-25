import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectCodex, parseTurn, requestCodex } from '../daemon/codex.ts'
import type { runManaged } from '../daemon/runner.ts'

const probe =
  (login: string, hooks = false): typeof runManaged =>
  async (_, args, opts) => {
    assert.equal(opts.env.UNRELATED_SECRET, undefined)
    assert.equal(opts.env.CODEX_APP_TOOLS_PIPE_PATH, undefined)
    let stdout = ''
    let stderr = ''
    switch (args[0]) {
      case '--version':
        stdout = 'codex-cli 0.180.0-alpha.5\r\n'
        break
      case 'exec':
        assert.deepEqual(args, ['exec', '--help'])
        stdout =
          '--ignore-user-config --ignore-rules --json --ephemeral --sandbox --skip-git-repo-check ' +
          '--no-read-memories --no-subagents --web-search --strict-config --output-schema'
        break
      case 'features': {
        const flags = args.filter((_, i) => args[i - 1] === '--disable')
        for (const required of ['hooks', 'shell_tool', 'apps', 'plugins']) assert.ok(flags.includes(required))
        stdout = flags.map((name) => [name, 'stable', name === 'hooks' && hooks].join(' ')).join('\n')
        break
      }
      case 'login':
        stderr = 'warning\n' + login + '\r\n'
        break
      default:
        assert.fail()
    }
    return { code: 0, stdout, stderr }
  }

test('Offline doctor verifies ChatGPT login and selected CLI flags, with no key fallback', async () => {
  const cli = 'C:\\Tools\\codex.exe'
  const src = { UNRELATED_SECRET: 'private', CODEX_APP_TOOLS_PIPE_PATH: 'private' }
  const login = 'Logged in using ChatGPT'
  const profile = await inspectCodex(probe(login), cli, 'X', src)
  assert.equal(profile.available, true)
  assert.equal(profile.version, '0.180.0-alpha.5')
  assert.equal(profile.auth, 'chatgpt')
  assert.equal((await inspectCodex(probe(login, true), cli, 'X', src)).available, false)
  const conflict = await inspectCodex(async () => assert.fail(), cli, 'X', { CODEX_API_KEY: 'private' })
  assert.equal(conflict.auth, 'conflict')
  assert.equal(conflict.available, false)
  const key = await inspectCodex(probe('Logged in using an API key - private'), cli, 'X', src)
  assert.equal(key.available, false)
  assert.equal(key.auth, 'api_key')
  assert.ok(!JSON.stringify([profile, conflict, key]).includes('private'))
})

test('Codex prioritizes visible CLI models, never combines hidden entries with bundled models', async () => {
  const base = probe('Logged in using ChatGPT')
  const calls: boolean[] = []
  let fail = false
  const catalog: typeof runManaged = async (exe, args, opts) => {
    if (args[0] === 'debug') {
      const bundled = args.includes('--bundled')
      calls.push(bundled)
      if (!bundled && fail) return { code: 1, stdout: '', stderr: '' }
      return {
        code: 0,
        stdout: JSON.stringify({
          models: [
            { slug: bundled ? 'offline' : 'host-a', visibility: 'list' },
            { slug: bundled ? 'offline' : 'host-a', visibility: 'list' },
            { slug: '--bad', visibility: 'list' },
            { slug: 'sk-abcdefghijfghijklmnop', visibility: 'list' },
            { slug: 'hidden', visibility: 'hide' },
          ],
        }),
        stderr: '',
      }
    }
    const response = await base(exe, args, opts)
    if (args[0] === 'exec') response.stdout += ' --model'
    return response
  }
  const p = await inspectCodex(catalog, 'codex.exe', 'X', {})
  assert.deepEqual(p.models, ['host-a'])
  assert.equal(p.modelSource, 'codex-cli')
  fail = true
  const offline = await inspectCodex(catalog, 'codex.exe', 'X', {})
  assert.deepEqual(offline.models, ['offline'])
  assert.equal(offline.modelSource, 'codex-bundled')
  await inspectCodex(catalog, 'codex.exe', 'X', { AC_CODEX_CATALOG: 'bundled' })
  assert.deepEqual(calls, [false, false, true, true])
})
const files = [{ path: 'src/한글.ts', content: 'const n = 0\r\n' }]
const expected = [{ ...files[0], content: 'const n = 1\r\n' }]
const proposal = { edits: expected, summary: '수정 완료', question: '' }
const events = [
  { type: 'thread.started', thread_id: 'abc' },
  { type: 'turn.started' },
  { type: 'item.completed', item: { type: 'reasoning', text: 'ignored' } },
  { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(proposal) } },
  { type: 'turn.completed', usage: { input_tokens: 30, output_tokens: 20 } },
]
const read = (items: unknown[], onSession = (_: string) => {}) =>
  parseTurn(items.map((x) => JSON.stringify(x)).join('\r\n'), { files, onSession })
const message = (value: unknown) => ({
  type: 'item.completed',
  item: { type: 'agent_message', text: JSON.stringify(value) },
})

test('Single JSONL turn preserves CRLF, session, question and bounded usage', () => {
  const sessions: string[] = []
  const result = read(events, (id) => sessions.push(id))
  assert.deepEqual(sessions, ['abc'])
  assert.deepEqual(result.edits, expected)
  assert.deepEqual(result.usage, events.at(-1)?.usage)
  const answer = message({ edits: [], summary: '', question: '대상은?' })
  assert.equal(read([...events.slice(0, 2), answer, events[4]]).question, '대상은?')
})

test('Codex exec attributes only explicit cached input and retains completed usage on invalid output', () => {
  const trace: unknown[] = []
  const run = (items: unknown[]) => parseTurn(items.map((item) => JSON.stringify(item)).join('\n'), {
    files, onSession: () => {}, onMeter: (sample) => trace.push(sample),
  })
  const finish = (cached: number) => ({
    type: 'turn.completed', usage: { input_tokens: 30, output_tokens: 20, cached_input_tokens: cached },
  })
  assert.deepEqual(run(events).usage, events.at(-1)?.usage)
  assert.deepEqual(run([...events.slice(0, -1), finish(31)]).usage, finish(31).usage)
  assert.deepEqual(trace, [])
  assert.deepEqual(run([...events.slice(0, -1), finish(0)]).usage, finish(0).usage)
  assert.deepEqual(trace.splice(0), [{ cacheBasis: 'input-detail' }])
  const bad = message({ ...proposal, edits: [{ path: '../out', content: 'private' }] })
  const completed = [...events.slice(0, 2), bad, finish(12)]
  assert.throws(() => run(completed), /OUT_OF_SCOPE/)
  assert.deepEqual(trace.splice(0), [{ cacheBasis: 'input-detail' }, { failedUsage: finish(12).usage }])
  assert.throws(() => run([...completed, ...events]), /UNEXPECTED_EVENT/)
  assert.throws(() => run([...events.slice(0, -1), finish(-1)]), /USAGE_MISSING/)
  assert.deepEqual(trace, [])
})

test('Missing usage, incomplete turns, additional tool activity and out-of-scope edits cannot yield a proposal', () => {
  assert.throws(() => read(events.slice(0, -1)), /INCOMPLETE_TURN/)
  assert.throws(() => read([...events.slice(0, -1), { type: 'turn.completed' }]), /USAGE_MISSING/)
  assert.throws(() => read([...events, ...events]), /UNEXPECTED_EVENT/)
  const tool = { type: 'item.started', item: { type: 'command_execution' } }
  assert.throws(() => read([...events.slice(0, 2), tool, ...events.slice(2)]), /TOOL_UNSUPPORTED/)
  for (const edits of [[...expected, ...expected], [{ path: '../outside', content: 'x' }]]) {
    const bad = message({ ...proposal, edits })
    assert.throws(() => read([...events.slice(0, 2), bad, events[4]]), /OUT_OF_SCOPE/)
  }
})

test('Pre-cancelled requests stop before diagnosis or model execution', async () => {
  await assert.rejects(
    requestCodex({
      cwd: '',
      instruction: '',
      files,
      signal: AbortSignal.abort(),
      onSession: () => assert.fail(),
    }),
    /CANCELLED/,
  )
})

test('the provider can create or edit explicit destinations only, the host performs deletions and moves', () => {
  const parse = (
    scope: { create?: string[]; remove?: string[]; moves?: { from: string; to: string }[] },
    edits: typeof files,
  ) =>
    parseTurn(
      [...events.slice(0, 2), message({ ...proposal, edits }), events[4]]
        .map((e) => JSON.stringify(e))
        .join('\n'),
      { files, ...scope, onSession: () => {} },
    )
  const original = files[0].path
  const moves = [{ from: original, to: 'new.ts' }]
  const created = [{ path: 'new.ts', content: 'new file\n' }]
  assert.deepEqual(parse({ moves }, []).edits, [])
  assert.deepEqual(parse({ moves }, created).edits, created)
  assert.deepEqual(parse({ create: ['new.ts'] }, created).edits, created)
  assert.deepEqual(parse({ remove: [original] }, []).edits, [])
  assert.throws(() => parse({ moves }, files), /CODEX_OUT_OF_SCOPE/)
  assert.throws(() => parse({ remove: [original] }, files), /CODEX_OUT_OF_SCOPE/)
  assert.throws(() => parse({ create: ['new.ts'] }, []), /CODEX_MISSING_CREATION/)
})

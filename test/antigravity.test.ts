import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectAcp } from '../cli/antigravity.ts'
import { runCli } from '../cli/main.ts'
import { resolveRoute } from '../daemon/providers.ts'
import type { RunInput } from '../shared/contracts.ts'

const init = {
  protocolVersion: 1,
  agentInfo: { name: 'Antigravity ACP Server' },
  agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
}
const opened = {
  sessionId: 'private-session',
  configOptions: [{ id: 'model', options: [{ value: 'model-A' }, { value: 'malformed model' }] }],
  models: { availableModels: [{ modelId: 'model-A' }, { modelId: 'model-B' }] },
}
const response = (id: number, result: object) => ({ jsonrpc: '2.0', id, result })
const folder = 'C:\\fixture\\empty'
function simulate(events: object[], resume = false, verify = async () => {}) {
  const sent: { method?: string; params?: unknown; result?: unknown; error?: unknown }[] = []
  async function* lines() {
    for (const event of events) yield JSON.stringify(event)
  }
  return { sent, result: inspectAcp(lines(), (s) => sent.push(JSON.parse(s)), folder, resume, verify) }
}
test('Antigravity ACP: opt-in lifecycle only reopens the same new scratch session', async () => {
  const { sent, result } = simulate(
    [response(1, init), response(2, opened), response(3, {}), response(4, {}), response(5, {})],
    true,
  )
  const summary = await result
  assert.equal(summary.resumed, true)
  assert.deepEqual(summary.models, ['model-A', 'model-B'])
  assert.doesNotMatch(JSON.stringify(summary), /private-session|malformed model/)
  assert.deepEqual(
    sent.map((m) => m.method),
    ['initialize', 'session/new', 'session/close', 'session/resume', 'session/close'],
  )
  assert.deepEqual(sent[1].params, { cwd: folder, mcpServers: [] })
  assert.deepEqual(sent[3].params, { cwd: folder, mcpServers: [], sessionId: opened.sessionId })
})
test('Antigravity ACP: agent capabilities and version are required before creating sessions', async () => {
  const limited = { ...init, agentCapabilities: { sessionCapabilities: { close: {} } } }
  const { sent, result } = simulate([response(1, limited), response(2, opened), response(3, {})], true)
  assert.equal((await result).resumed, false)
  assert.equal(sent.length, 3)
  for (const bad of [
    { ...init, protocolVersion: 2 },
    { ...init, agentCapabilities: {} },
    { ...init, agentInfo: { name: 'other' } },
  ]) {
    const trial = simulate([response(1, bad)])
    await assert.rejects(trial.result, /ACP_/)
    assert.equal(trial.sent.length, 1)
  }
})
test('Antigravity ACP: deny permission, file and terminal requests and stop on workspace change', async () => {
  for (const method of ['session/request_permission', 'fs/read_text_file', 'terminal/create']) {
    const { sent, result } = simulate([response(1, init), { jsonrpc: '2.0', method, id: 'opaque' }])
    await assert.rejects(result, /ACP_UNEXPECTED_REQUEST/)
    if (method === 'session/request_permission')
      assert.deepEqual(sent.at(-1)?.result, { outcome: { outcome: 'cancelled' } })
    else assert.ok(sent.at(-1)?.error)
    assert.doesNotMatch(JSON.stringify(sent), /session\/prompt|authenticate|session\/load/)
  }
  let n = 0
  const trial = simulate([response(1, init)], false, async () => {
    if (++n === 2) throw Error('ACP_SCRATCH_CHANGED')
  })
  await assert.rejects(trial.result, /ACP_SCRATCH_CHANGED/)
  assert.equal(trial.sent.length, 1)
})
test('Antigravity diagnostic never accepts workflow execution, prompts, roots or unattended flags', async () => {
  const opts = ['doctor', '--provider', 'antigravity', '--acp']
  for (const extra of [['--send'], ['--dir', '.'], ['--json'], ['prompt']])
    await assert.rejects(
      runCli([...opts, ...extra], async () => assert.fail()),
      /INVALID_COMMAND/,
    )
  await assert.rejects(resolveRoute({ provider: 'antigravity' } as RunInput, true), /ANTIGRAVITY_MANUAL_ONLY/)
})

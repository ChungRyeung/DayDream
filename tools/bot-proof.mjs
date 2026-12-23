// Explicit local-only integration check. No listener or existing daemon profile is used.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join, dirname, basename } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { version } from '../shared/contracts.ts'
import { Store } from '../daemon/store.ts'
import { Engine } from '../daemon/engine.ts'
import { createServer } from '../daemon/server.ts'
import { template, defaultOllamaModel } from '../web/graph.js'

if (process.env.AC_BOT_PROOF !== 'gemma4:12b' || defaultOllamaModel !== process.env.AC_BOT_PROOF)
  throw Error('Set AC_BOT_PROOF to gemma4:12b to run this disposable test')
const started = Date.now()
const result = {
  version,
  at: new Date(started).toISOString(),
  adapter: 'live',
  provider: 'ollama',
  model: defaultOllamaModel,
  temporaryProfile: true,
  networkListener: false,
}
const root = await mkdtemp(join(import.meta.dirname, 'bot-proof-'))
const [home, dir, registry] = ['profile', 'project', 'registry'].map((x) => join(root, x))
for (const folder of [home, dir, registry]) await mkdir(folder)
const source = 'export const total = (price, count, delivery) => price * count + delivery\n'
await writeFile(join(dir, 'total.mjs'), source)
const store = new Store(home),
  engine = new Engine(store, home, undefined, registry)
const token = randomUUID()
const app = createServer(engine, token, () => {})
async function api(path, payload, status = 200) {
  const response = await app.inject({
    url: '/api/' + path,
    method: payload ? 'POST' : 'GET',
    headers: { host: '127.0.0.1:8765', 'x-canvas': token, 'idempotency-key': randomUUID() },
    payload,
  })
  if (response.statusCode !== status)
    throw Error(path.split('/')[0] + ' ' + response.statusCode + ' ' + response.json().error)
  return response.json()
}
async function test() {
  assert.equal(engine.model, undefined)
  const p = (await api('providers/probe', { provider: 'ollama', localOnly: true })).profiles
  assert.equal(p.length, 1)
  assert.ok(p[0].available && p[0].localOnlyVerified && p[0].verifiedModels.includes(defaultOllamaModel))
  result.localOnlyVerified = true
  result.ollamaVersion = p[0].version
  const profile = {
    name: '주문 테스트',
    slug: 'test-orders',
    role: '주문 금액 계산을 한 문장으로 설명합니다.',
    dir,
  }
  const b = await api('bots', profile)
  assert.equal(b.model, defaultOllamaModel)
  assert.equal(b.provider, 'ollama')
  const path = 'bots/' + b.id
  const config = { kind: 'interval', minutes: 240, precheck: 'always', dailyLimit: 1 }
  result.blocked = {}
  for (const provider of ['codex', 'claude', 'gemini']) {
    const stop = await api('bots', { ...profile, provider, slug: 'test-denied' }, 403)
    assert.equal(stop.error, 'LOCAL_INFERENCE_REQUIRED')
    result.blocked[provider] = stop.error
  }
  const input = {
    dir,
    files: ['total.mjs'],
    tests: [],
    goal: 'Review total(20,4,5). The correct result is 85. Delivery should be added once.',
  }
  const mixed = await api('flows', { graph: template('three-providers', input) })
  const invalid = { ...config, flowId: mixed.id, version: mixed.version }
  for (const [id, url, body] of [
    ['automation', 'automations/preview', invalid],
    ['botRule', path + '/automations/preview', { config: invalid }],
  ]) {
    result.blocked[id] = (await api(url, body, 403)).error
    assert.equal(result.blocked[id], 'LOCAL_INFERENCE_REQUIRED')
  }
  const detail = () => api(path)
  const activate = async (config) => {
    const { consentHash } = await api(path + '/automations/preview', { config })
    await api(path + '/automations', { config, consentHash, allowFutureSend: true })
    return (await detail()).rules.find((r) => r.config.kind === config.kind)
  }
  const fire = async (r) => {
    await api('bot-automations/' + r.id + '/run', { botId: b.id, version: r.version })
    await app.bots.tick()
  }
  console.error('chat')
  await api(path + '/items', {
    title: '합계',
    text: '제 보고서는 항상 한국어로 작성하고 금액 단위는 원으로 표시해 주세요. 단가 20원, 수량 4개, 배송비는 한 번만 5원입니다. 합계를 알려 주세요.',
    askModel: true,
  })
  await app.bots.tick()
  const chat = (await detail()).items.find((i) => i.response)
  assert.ok(chat?.status === 'done' && chat.response.includes('85'), 'CHAT_NOT_CONFIRMED')
  result.chat = { status: 'done', expectedAmountFound: true }
  console.error('memory')
  await fire(await activate({ kind: 'memory', precheck: 'always', dailyLimit: 1 }))
  const prior = await detail()
  const proposal = prior.items.find((i) => i.proposal)
  assert.ok(proposal && proposal.status === 'needs_response' && !prior.memory, 'MEMORY_NOT_PROPOSED')
  await api(path + '/memory/accept', { itemId: proposal.id, version: proposal.version })
  const updated = await detail()
  assert.ok(updated.memory === proposal.proposal && updated.files.version > prior.files.version)
  result.memory = { initiallyHeld: true, accepted: true, version: updated.files.version }
  console.error('review')
  const graph = template('local-to-review', input)
  graph.nodes = graph.nodes.filter((n) => n.id !== 'coverage')
  graph.edges = graph.edges.filter((e) => !e.to.startsWith('coverage.'))
  const flow = await api('flows', { graph })
  const r = await activate({ ...config, flowId: flow.id, version: flow.version, useMemory: true })
  await fire(r)
  const runs = store.list()
  assert.equal(runs.length, 1)
  const id = runs[0].id,
    end = Date.now() + 170000
  while (engine.slots.has(id) && Date.now() < end) await wait(250)
  const run = store.get(id)
  assert.equal(run.input.automation?.id, r.id)
  assert.equal(run.input.localInference, true)
  assert.equal(run.state, 'report_ready', run.reason)
  const roles = Object.values(run.team.roles).map(({ id, provider, model, state }) => ({
    id,
    provider,
    model,
    state,
  }))
  assert.ok(
    roles.length === 2 &&
      roles.every(
        (n) => n.provider === 'ollama' && n.model === defaultOllamaModel && n.state === 'completed',
      ),
  )
  assert.ok(!run.receiptId && (await readFile(join(dir, 'total.mjs'), 'utf8')) === source)
  result.automation = {
    kind: r.config.kind,
    source: run.input.automation.source,
    state: run.state,
    roles,
    originalIntact: true,
    applied: false,
  }
}
try {
  await test()
  result.durationMs = Date.now() - started
  console.log(JSON.stringify(result))
} finally {
  await engine.stop()
  await app.close()
  engine.close()
  store.close()
  if (dirname(root) === import.meta.dirname && basename(root).startsWith('bot-proof-'))
    await rm(root, { recursive: true, force: true })
}

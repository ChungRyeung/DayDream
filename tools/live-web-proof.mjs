import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { Engine } from '../daemon/engine.ts'
import { active, version } from '../shared/contracts.ts'
import { template } from '../web/graph.js'

const model = 'gemma4:12b'
const provider = 'ollama'
const checked = (ok, code) => {
  if (!ok) throw Error(code)
}
checked(process.env.AC_LOCAL_LIVE_PROOF === model, 'LOCAL_OPT_IN_REQUIRED')
await mkdir(join(import.meta.dirname, '../.tmp'), { recursive: true })
const start = Date.now(),
  deadline = start + 152000
const root = await mkdtemp(join(tmpdir(), 'gemma-live-'))
const [dir, home, registry] = ['두 배 계산기', 'profile', 'owners'].map((k) => join(root, k))
for (const d of [dir, home, registry]) await mkdir(d)
const file = 'double.mjs',
  suite = 'double.test.mjs'
const before = 'export const double = x => x\n'
const after = 'export const double = x => x * 2\n'
const original =
  "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {double} from './double.mjs'\ntest('double',()=>assert.equal(double(3),6))\n"
await writeFile(join(dir, file), before)
await writeFile(join(dir, suite), original)
const store = new Store(home)
const engine = new Engine(store, home, undefined, registry)
const key = randomUUID()
const app = createServer(engine, key, () => {})
const result = {
  version,
  at: new Date().toISOString(),
  provider,
  model,
  transport: 'Chrome on loopback, local-only canvas',
  isolatedProfile: true,
  goal: 'double a number',
  completed: false,
}
const safe = (e) => (typeof e === 'string' && /^[A-Z][A-Z0-9_]{1,70}$/.test(e) ? e : 'UNEXPECTED_FAILURE')
const api = async (path, body) => {
  const r = await app.inject({
    url: '/api/' + path,
    method: body ? 'POST' : 'GET',
    headers: { host: '127.0.0.1:8765', 'x-canvas': key, 'idempotency-key': randomUUID() },
    payload: body,
  })
  if (r.statusCode !== 200) throw Error(safe(r.json().error))
  return r.json()
}
let id, browser, page
const errors = []
const { chromium } = createRequire(import.meta.url)('playwright-core')
const shot = (name) => page.screenshot({ path: join(import.meta.dirname, '../.tmp/11-' + name + '.png') })
const current = () => store.get(id)
const live = (body) => api('runs/' + id + '/live', body)
const expiry = setTimeout(() => {
  for (const slot of engine.slots.values()) slot.controller.abort()
}, 153000)
expiry.unref()
async function until(condition) {
  while (Date.now() < deadline) {
    const v = await live()
    if (condition(v)) return v
    const r = current()
    if (!active.includes(r.state))
      throw Error(safe(r.reason ?? r.team.roles.plan.reason ?? r.team.roles.fix.reason ?? 'RUN_STOPPED'))
    await wait(100)
  }
  throw Error('LOCAL_PROOF_TIMEOUT')
}
function capture(v) {
  result.events = v.events.map((e) => ({
    kind: e.kind,
    from: e.from,
    to: e.to,
    role: e.role,
    model: e.model,
    bytes: e.bytes,
  }))
  const r = current()
  result.roles = ['plan', 'fix'].map((id) => {
    const x = r.team.roles[id]
    return {
      id,
      provider: x.provider,
      actualModel: x.actualModel,
      state: x.state,
      elapsedMs: x.elapsedMs,
      reason: x.reason ? safe(x.reason) : undefined,
    }
  })
  result.runState = r.state
  result.modelCalls = r.team.calls
}
try {
  checked(!engine.model, 'MOCK_REJECTED')
  const p = (await api('providers/probe', { provider, localOnly: true })).profiles
  checked(
    p.length === 1 && p[0].available && p[0].localOnlyVerified && p[0].verifiedModels.includes(model),
    'LOCAL_ONLY_NOT_VERIFIED',
  )
  result.ollamaVersion = p[0].version
  result.localOnlyVerified = true
  const graph = template('plan-and-code', {
    dir,
    files: [file],
    tests: [suite],
    goal: 'Fix double(x) to return twice x. Preserve tests and exports.',
  })
  graph.localOnly = true
  graph.maxParallel = 1
  graph.timeoutSec = 82
  for (const n of graph.nodes.filter((n) => n.kind === 'Agent')) {
    n.config.provider = provider
    n.config.model = model
    if (n.id === 'plan') n.config.instruction = 'One short sentence about doubling a number.'
    if (n.id === 'fix')
      n.config.instruction =
        'Return the full corrected single line of double.mjs. Preserve arrow function and existing line endings.'
  }
  await app.listen({ host: '127.0.0.1', port: 8765 })
  browser = await chromium.launch({
    executablePath: join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-first-run'],
  })
  page = await browser.newPage({ viewport: { width: 1400, height: 830 }, locale: 'ko-KR' })
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(12500)
  await page.goto((await api('ui', {})).url)
  await page.locator('#dir:visible').waitFor()
  const { planHash } = await api('flows/plan', { graph })
  const created = await api('flows/run', { graph, planHash, allowSend: true })
  id = created.id
  const first = await until((v) => v.events.some((e) => e.kind === 'send' && e.role === 'plan'))
  checked(first.controllable && first.editable.includes('fix'), 'CONTROL_NOT_AVAILABLE')
  await page.locator('[data-act="studio"]:visible').first().click()
  await page.locator('[data-studio="workflow"]').click()
  await page.locator('[data-orch-pause]').click()
  const paused = await until((v) => v.waiting.includes('fix'))
  checked(
    paused.paused &&
      current().team.calls === 1 &&
      !paused.events.some((e) => e.role === 'fix' && e.kind === 'send'),
    'GATE_NOT_HELD',
  )
  result.pauseConfirmed = true
  const note = 'Use exactly this line in the source file: ' + after.trim()
  await page.locator('.orch-note').filter({ hasText: '배정 보류 중' }).waitFor()
  await page.locator('[data-orch-compose]').click()
  await page.locator('.orch-editor select').selectOption('fix')
  await page.locator('.orch-editor textarea').fill(note)
  await page.locator('[data-orch-submit]').click()
  await page.locator('.orch-pending').filter({ hasText: 'Use exactly' }).waitFor()
  const staged = await until((v) => v.pending.fix === note)
  checked(staged.pending.fix === note, 'NOTE_NOT_STAGED')
  await page.waitForTimeout(900)
  await shot('paused')
  await page.locator('[data-orch-pause]').click()
  const sent = await until((v) => v.events.some((e) => e.role === 'fix' && e.kind === 'send'))
  const handoff = sent.events.find((e) => e.role === 'fix' && e.kind === 'send')
  checked(
    handoff.from.includes('plan') &&
      handoff.text.includes('추가 지시 포함') &&
      handoff.bytes > 0 &&
      !sent.pending.fix,
    'HANDOFF_MISSING',
  )
  result.handoffConfirmed = true
  const done = await until(
    (v) => v.events.some((e) => e.role === 'fix' && e.kind === 'reply') && current().team.roles.fix.patchHash,
  )
  capture(done)
  checked(
    result.roles.every(
      (r) => r.actualModel === model && r.provider === provider && r.state === 'completed',
    ) && result.modelCalls === 2,
    'MODEL_MISMATCH',
  )
  checked(
    done.events.filter((e) => e.kind === 'send').length === 2 &&
      done.events.filter((e) => e.kind === 'reply').length === 2,
    'CALL_COUNT_MISMATCH',
  )
  const asset = store.read('agent-patch', current().team.roles.fix.attemptId)
  const simple = (s) => s.replace(/[\s;]/g, '')
  result.directedProposalMatched =
    asset.edits.length === 1 &&
    asset.edits[0].path === file &&
    simple(asset.edits[0].content) === simple(after)
  checked(result.directedProposalMatched, 'PROPOSAL_DIFFERENT')
  await page.waitForFunction(() =>
    document.querySelector('.st-managed [data-key="fix"]')?.textContent.includes('응답'),
  )
  await page.locator('[data-studio="focus"]').filter({ hasText: '검사 허용 검토' }).waitFor()
  await shot('workflow')
  await page.locator('[data-studio="focus"]').click()
  await page.locator('#decision-card:visible').waitFor()
  checked(current().state === 'waiting_tool_approval', 'APPROVAL_BOUNDARY')
  result.reviewNavigation = true
  result.runState = current().state
  checked(!errors.length, 'PAGE_ERROR')
  result.webControls = true
  result.completed = true
} catch (e) {
  result.error = safe(e.message)
  console.error(e.name, e.message?.slice(0, 115).replace(/[0-9a-f]{32,}/gi, '***'))
  if (page) await shot('live-error').catch(() => {})
  if (id) capture(await live())
  process.exitCode = 1
} finally {
  clearTimeout(expiry)
  await browser?.close()
  await engine.stop()
  await app.close()
  result.unchanged =
    (await readFile(join(dir, file), 'utf8')) === before &&
    (await readFile(join(dir, suite), 'utf8')) === original
  result.noToolDecision = true
  result.elapsedMs = Date.now() - start
  engine.close()
  store.close()
  await rm(root, { recursive: true, force: true })
  await mkdir(join(import.meta.dirname, '../evidence'), { recursive: true })
  await writeFile(
    join(import.meta.dirname, '../evidence/11-live-web.json'),
    JSON.stringify(result, null, 2) + '\n',
  )
  console.log(JSON.stringify(result))
}

// Explicitly opt in to real CLI calls using a disposable project. No arbitrary
// file, prompt, URL, credential or executable is accepted from the browser.
import { subscribe } from 'node:diagnostics_channel'
import { createRequire } from 'node:module'
import { mkdtemp, writeFile, mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { Engine } from '../daemon/engine.ts'
import { gitPlumbing } from '../daemon/workspace.ts'
import { sha } from '../shared/local.ts'
import { version } from '../shared/contracts.ts'
import { template, analyze, defaultOllamaModel } from '../web/graph.js'

const mode = process.env.AC_CANVAS_PROOF
if (!['mixed', 'local', 'three', 'four', 'four-check', 'five', 'preflight'].includes(mode))
  throw Error('Explicitly choose a diagnostic or live proof using AC_CANVAS_PROOF')
const diagnoseOnly = ['preflight', 'four-check'].includes(mode)
const studio = process.env.AC_STUDIO_MODEL
if (mode === 'five' && !studio) throw Error('AC_STUDIO_MODEL is required')
const chromium = diagnoseOnly ? undefined : createRequire(import.meta.url)('playwright-core').chromium
const started = Date.now()
const root = await mkdtemp(join(import.meta.dirname, 'canvas-proof-'))
const [dir, home, registry] = ['project', 'profile', 'owners'].map((n) => join(root, n))
for (const folder of [dir, home, registry]) await mkdir(folder)
const files = ['total.mjs'],
  tests = ['total.test.mjs']
const original = 'export const total = (price, count, delivery) => (price + delivery) * count\n'
const fixed = 'export const total = (price, count, delivery) => price * count + delivery\n'
const suite =
  "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { total } from './total.mjs'\ntest('one', () => assert.equal(total(7, 1, 3), 10))\n"
const addition = "test('many', () => assert.equal(total(20, 4, 5), 85))"
const git = (...args) => gitPlumbing(dir, args)
const read = async () => Promise.all([...files, ...tests].map((f) => readFile(join(dir, f), 'utf8')))
const store = new Store(home),
  engine = new Engine(store, home, undefined, registry)
const token = randomUUID()
const pc = createServer(engine, token, () => {})
const result = {
  version,
  mode,
  at: new Date().toISOString(),
  adapter: 'live',
  browserErrors: [],
  permissions: [],
}
const observed = []
subscribe('agent-canvas.cli-event', (event) => {
  if (observed.length < 60) observed.push(event)
})
const api = async (path, payload) => {
  const res = await pc.inject({
    url: '/api/' + path,
    method: payload ? 'POST' : 'GET',
    headers: { host: '127.0.0.1:8765', 'x-canvas': token, 'idempotency-key': randomUUID() },
    payload,
  })
  if (res.statusCode !== 200) throw Error(path.split('/')[0] + ': ' + (res.json().error ?? res.statusCode))
  return res.json()
}
let browser
const preset =
  mode === 'three'
    ? 'three-providers'
    : ['four', 'four-check'].includes(mode)
      ? 'four-providers'
      : ['mixed', 'local'].includes(mode)
        ? 'codex-ollama'
        : 'five-providers'
const graph = template(preset, {
  dir,
  files,
  tests,
  goal: 'For integer price, count and delivery, total must equal price * count + delivery. Add a regression test for total(20, 4, 5) = 85. Preserve existing tests and exports. No new files.',
})
const node = (id) => graph.nodes.find((n) => n.id === id).config
const model = process.env.AC_OLLAMA_MODEL || defaultOllamaModel
graph.name = '배송비 회귀 검사 · ' + graph.name
graph.timeoutSec = 480
if (!graph.edges.some((e) => e.to === 'spec.reference'))
  graph.edges.push({ from: 'fix.patch', to: 'spec.reference' })
Object.assign(node('check'), {
  redGreen: true,
  testId: 'many',
  assertion: 'assert.equal(total(20, 4, 5), 85)',
  expected: '85',
})
node('plan').model = model
node('plan').instruction =
  'One-sentence plan. Delivery is charged once, not multiplied. Preserve all tests and append one test for total(20, 4, 5).'
node('fix').instruction =
  'Preserve the file layout. Change only the arithmetic expression in total.mjs to implement the requirement. No other changes.'
node('spec').instruction =
  'Return only the full total.test.mjs file as an edit. Keep all existing lines exactly. Append exactly this JavaScript test on its own line: ' +
  addition
node('review').instruction =
  'Review both final files against the request. Check the test math and confirm the regression is covered. Report actual issues only.'
node('apply').postTest = true
if (mode === 'local') {
  graph.name = '배송비 회귀 검사 · 로컬 전용'
  graph.localOnly = true
  for (const n of graph.nodes.filter((n) => n.kind === 'Agent')) {
    n.config.provider = 'ollama'
    n.config.model = model
  }
  node('fix').instruction += ' Use exactly this line: ' + fixed.trim()
} else if (mode === 'mixed') {
  node('spec').model = model
  assert.equal(node('review').provider, 'codex')
  assert.equal(node('fix').provider, 'codex')
  assert.equal(node('spec').provider, 'ollama')
} else {
  if ((studio && mode === 'five') || (studio && mode === 'preflight')) node('coverage').model = studio
}
// The browser may accept tests and apply changes only for these exact operations.
// Formatting and quote changes do not change these closed, fixed expressions.
function verifyDraft(run) {
  const contents = ['fix', 'spec'].map((id, i) => {
    const role = run.team.roles[id]
    const { edits } = store.read('agent-patch', role.attemptId)
    assert.equal(edits.length, 1)
    assert.equal(edits[0].path, [files[0], tests[0]][i])
    return edits[0].content
  })
  const simple = (s) => s.replace(/\s+|;/g, '').replaceAll('"', "'")
  if (simple(contents[0]) !== simple(fixed) || simple(contents[1]) !== simple(suite + addition)) {
    throw Error('UNEXPECTED_GENERATED_CONTENT')
  }
  return contents
}
async function main() {
  await writeFile(join(dir, files[0]), original)
  await writeFile(join(dir, tests[0]), suite)
  await git('init', '-q', '--template=')
  await git('add', '--', files[0], tests[0])
  await git(
    '-c',
    'user.name=Canvas',
    '-c',
    'user.email=fixture@localhost.invalid',
    'commit',
    '-q',
    '-m',
    'Order example',
  )
  const index = () => readFile(join(dir, '.git', 'index'))
  const before = await index(),
    head = await git('rev-parse', 'HEAD')
  const agents = graph.nodes.filter((n) => n.kind === 'Agent')
  const selected = [...new Set(agents.map((n) => n.config.provider))]
  const profiles = (
    await Promise.all(
      selected.map((provider) => api('providers/probe', { provider, localOnly: graph.localOnly })),
    )
  ).flatMap((p) => p.profiles)
  assert.deepEqual(
    profiles.map((p) => p.provider),
    selected,
  )
  if (mode === 'three') assert.deepEqual(selected.sort(), ['claude', 'codex', 'ollama'])
  if (preset === 'four-providers') assert.deepEqual(selected.sort(), ['claude', 'codex', 'gemini', 'ollama'])
  result.profiles = profiles.map(({ provider, version, available, auth, reasons, localOnlyVerified }) => ({
    provider,
    version,
    available,
    auth,
    reasons,
    localOnlyVerified,
  }))
  result.routing = agents.map((n) => ({
    node: n.id,
    role: n.config.role,
    provider: n.config.provider,
    model: n.config.model,
  }))
  result.blocked = result.routing
    .filter(({ provider, model }) => {
      const p = profiles.find((p) => p.provider === provider)
      return (
        !p?.available ||
        (p.local &&
          (!p.localOnlyVerified || !model || !p.models.some((m) => (m.id ?? m.name ?? m) === model)))
      )
    })
    .map((r) => r.node)
  const a = analyze(graph)
  result.errors = a.errors.map((e) => e.code)
  if (diagnoseOnly) {
    try {
      await api('flows/plan', { graph })
      result.plan = 'ready'
    } catch (e) {
      result.plan = e.message
    }
    result.rolePlans = {}
    for (const { node: id, provider, model } of result.routing.filter((r) =>
      result.blocked.includes(r.node),
    )) {
      const probe = template('plan-and-code', { dir, files, tests, goal: 'Check delivery once.' })
      const target = probe.nodes.find((n) => n.id === 'plan').config
      target.provider = provider
      target.model = model || (provider === 'lmstudio' ? 'not-loaded' : undefined)
      try {
        await api('flows/plan', { graph: probe })
        result.rolePlans[id] = 'ready'
      } catch (e) {
        result.rolePlans[id] = e.message
      }
      assert.notEqual(result.rolePlans[id], 'ready')
    }
    assert.equal(store.list().length, 0)
    result.runs = 0
    result.receipts = store.keys('receipt').length
    assert.equal(result.receipts, 0)
    assert.deepEqual(await read(), [original, suite])
    assert.deepEqual(await index(), before)
    result.originalIntact = true
    if (result.blocked.length) assert.notEqual(result.plan, 'ready')
    return
  }
  if (result.blocked.length || !a.allowed) throw Error('PROVIDER_OR_GRAPH_UNAVAILABLE')
  const saved = await api('flows', { graph })
  await pc.listen({ host: '127.0.0.1', port: 8765 })
  browser = await chromium.launch({
    executablePath: join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-first-run'],
  })
  const page = await browser.newPage({
    viewport: { width: 1680, height: 1020 },
    locale: 'ko-KR',
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(45000)
  page.on('pageerror', (e) => result.browserErrors.push(e.name))
  page.on('response', (r) => {
    if (r.status() >= 400) result.browserErrors.push([r.status(), new URL(r.url()).pathname.split('/')[2]])
  })
  await page.route('**/*', (r) =>
    new URL(r.request().url()).origin === 'http://127.0.0.1:8765' ? r.continue() : r.abort(),
  )
  const loc = (q) => page.locator(q + ':visible').first()
  const act = (n) => loc('[data-act="' + n + '"]')
  const cv = (n) => loc('[data-cv="' + n + '"]')
  const click = async (el) => {
    await el.click()
    await page.waitForFunction(() => !document.body.hasAttribute('aria-busy'))
    const msg = await page
      .locator('#failure')
      .textContent({ timeout: 100 })
      .catch(() => '')
    if (msg) throw Error('UI_REJECTED: ' + msg.slice(0, 90))
  }
  const submit = () => click(act('submit'))
  await page.goto((await api('ui', {})).url)
  await click(act('canvas'))
  await click(cv('library'))
  await click(loc('[data-cv="load"][data-id="' + saved.id + '"]'))
  assert.equal(await loc('[data-cvf="name"]').inputValue(), graph.name)
  await click(cv('preview'))
  await page.getByText('워크플로우 실행 검토', { exact: true }).first().waitFor()
  if (mode === 'three' || mode === 'four') {
    const review = await page.locator('#modal').innerText()
    assert.ok(!review.includes('LM Studio'))
    assert.ok(
      review.includes('Claude Code') &&
        review.includes('연결별 사용 조건') &&
        review.includes('이전 모델의 결과'),
    )
    if (model === 'qwen2.5:3b') assert.ok(review.includes('Qwen Research License'))
    result.providerNotice = true
  }
  await submit()
  await click(cv('exit'))
  assert.equal(store.list().length, 1)
  const id = store.list()[0].id
  let last, accepted
  const end = Date.now() + 510000
  while (Date.now() < end) {
    const run = store.get(id)
    const roles = Object.values(run.team?.roles ?? {})
    result.roles = roles.map((r) => ({
      id: r.id,
      state: r.state,
      provider: r.provider,
      model: r.actualModel ?? r.model,
      usage: r.usage,
      verdict: r.verdict,
      reason: r.reason,
      patchHash: r.patchHash,
    }))
    const stage = [run.state, run.phase, run.reason, ...roles.map((r) => r.id + ':' + r.state)].join(' ')
    if (stage !== last) {
      console.log(stage)
      last = stage
    }
    if (run.state === 'waiting_tool_approval') {
      if (result.permissions.length > 3) throw Error('UNEXPECTED_PERMISSION')
      accepted = verifyDraft(run)
      result.permissions.push({ stage: run.tool.stage, sensitive: run.tool.sensitive })
      assert.deepEqual(await read(), [original, suite])
      await click(act('decide'))
      if (await loc('#sensitive').isVisible()) await loc('#sensitive').check()
      await submit()
    } else if (run.state === 'waiting_approval') {
      accepted = verifyDraft(run)
      assert.equal(run.input.flowId, saved.id)
      assert.equal(run.review.check.status, 'passed')
      result.redGreen = run.check.redGreen?.map(({ step, status }) => ({ step, status }))
      assert.deepEqual(
        result.redGreen?.map((s) => s.step),
        ['base', 'red', 'green', 'regression'],
      )
      assert.ok(result.redGreen.every((s) => s.status === 'passed'))
      result.checks = run.review.check.candidate.map((c) => ({ id: c.id, status: c.status }))
      assert.equal(result.checks.length, 2)
      assert.ok(result.checks.every((c) => c.status === 'passed'))
      assert.ok(
        agents
          .filter((n) => n.config.role === 'review')
          .every((n) => run.team.roles[n.id].verdict === 'approved'),
      )
      assert.deepEqual(await read(), [original, suite])
      assert.deepEqual(await index(), before)
      result.beforeApprovalIntact = true
      assert.ok(
        result.routing.every((route) =>
          result.roles.some(
            (r) =>
              r.id === route.node &&
              r.provider === route.provider &&
              r.state === 'completed' &&
              r.usage?.output_tokens > 0,
          ),
        ),
      )
      result.executionCount = store.list().length
      await click(act('approve'))
      await loc('#apply').check()
      await loc('#post-test').check()
      await submit()
      assert.deepEqual(await read(), accepted)
      const applied = store.get(id)
      assert.equal(applied.state, 'applied')
      assert.equal(applied.postTest, 'passed')
      assert.equal(store.keys('receipt').length, 1)
      result.applied = {
        state: applied.state,
        postTest: applied.postTest,
        receipts: 1,
        files: [...files, ...tests],
        hashes: accepted.map(sha),
      }
      await click(act('undo'))
      await submit()
      assert.equal(store.get(id).state, 'undone')
      assert.deepEqual(await read(), [original, suite])
      assert.deepEqual(await index(), before)
      assert.deepEqual(await git('rev-parse', 'HEAD'), head)
      assert.deepEqual(await api('ui/outbox'), [])
      assert.equal(store.list().length, 1)
      assert.deepEqual(result.browserErrors, [])
      result.undo = { state: 'undone', originalIntact: true, indexIntact: true, headIntact: true }
      return
    } else if (!['queued', 'running', 'preparing'].includes(run.state))
      throw Error('RUN_' + run.state + ' ' + (run.reason ?? ''))
    await sleep(350)
  }
  throw Error('RUN_TIMEOUT')
}
try {
  await main()
  if (observed.length) result.events = observed
  result.durationMs = Date.now() - started
  console.log(JSON.stringify(result))
} catch (e) {
  console.error(String(e.message).split('\n')[0].slice(0, 150))
  console.error(JSON.stringify({ ...result, events: observed }))
  process.exitCode = 1
} finally {
  await browser?.close()
  await engine.stop()
  await pc.close()
  engine.close()
  store.close()
  await rm(root, { recursive: true, force: true })
}

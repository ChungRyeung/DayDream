// Only the local Gemma plan may submit a prompt. Official cloud TUIs are opened only.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

assert.equal(process.env.AC_PAIR_PROOF, 'start-only')
const { chromium } = createRequire(import.meta.url)('playwright-core')
const root = await mkdtemp(join(tmpdir(), 'daydream-picker-'))
const home = join(root, 'home')
const registry = join(root, 'registry')
const dir = join(root, '주문 예제')
// Local state and network constants are resolved when the daemon modules load.
process.env.AC_HOME = home
process.env.AC_STUDIO_PREVIEW = '1'
delete process.env.AC_REMOTE_ORIGIN
delete process.env.AC_BOT_WEBHOOK
let store, engine, pc, browser
const result = {
  at: new Date().toISOString(),
  adapter: 'isolated PC, real CLI',
  realProviders: true,
  cloudPrompts: 0,
  errors: [],
}
const marker = 'x-canvas-interactive'
const expected = '["fix","spec"]'
const origin = 'http://127.0.0.1:8768'
const key = randomUUID()
const source = 'export const total = (price,count,delivery) => (price+delivery)*count\n'
const testSource =
  "import {total} from './total.mjs'\nimport test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('delivery',()=>assert.equal(total(100,3,20),320))\n"

async function api(path, payload) {
  const res = await pc.inject({
    url: '/api/' + path,
    method: payload ? 'POST' : 'GET',
    payload,
    headers: { host: new URL(origin).host, 'x-canvas': key, 'idempotency-key': randomUUID() },
  })
  if (res.statusCode !== 200) throw Error('FIXTURE_API_' + res.statusCode + '_' + res.json().error)
  return res.json()
}

try {
  const { host, port, version } = await import('../shared/contracts.ts')
  assert.equal(port, 8768)
  assert.equal('http://' + host + ':' + port, origin)
  const { createServer } = await import('../daemon/server.ts')
  const { Engine } = await import('../daemon/engine.ts')
  const { Store } = await import('../daemon/store.ts')
  const { template } = await import('../web/graph.js')
  const { home: resolved } = await import('../shared/local.ts')
  assert.equal(resolved, home)
  for (const path of [home, dir, registry]) await mkdir(path)
  await writeFile(join(dir, 'total.mjs'), source, { flag: 'wx' })
  await writeFile(join(dir, 'total.test.mjs'), testSource, { flag: 'wx' })
  result.version = version
  result.port = port
  store = new Store(home)
  engine = new Engine(store, home, undefined, registry)
  pc = createServer(engine, key, () => assert.fail('NO_DAEMON_CONTROL'))
  const observed = []
  pc.server.prependListener('request', (req) => {
    const value = req.headers[marker]
    if (value || req.url === '/api/flows/run')
      observed.push({ path: req.url, value, recorded: req.headers['x-canvas-recorded'] })
  })
  const graph = template('gemma-team', {
    dir,
    files: ['total.mjs'],
    tests: ['total.test.mjs'],
    goal: '주문 합계에서 배송비는 한 번만 더하도록 수정하고 단가 100, 수량 3, 배송비 20이면 320을 기대하는 회귀 검사를 추가하세요.',
  })
  graph.name = '참여 CLI · 배송비 계산'
  graph.edges = graph.edges.filter((e) => e.to !== 'spec.reference')
  for (const n of graph.nodes.filter((n) => n.kind === 'Agent')) {
    if (n.id === 'fix' || n.id === 'spec') {
      n.config.provider = n.id === 'fix' ? 'codex' : 'claude'
      delete n.config.model
    } else {
      n.config.provider = 'ollama'
      n.config.model = 'gemma4:12b'
    }
  }

  pc.addHook('preHandler', async (req) => {
    if (req.url === '/api/flows/run' && req.headers[marker] !== expected) throw Error('REQUIRED_PARTICIPANTS')
  })
  const [p] = (await api('providers/probe', { provider: 'ollama', localOnly: true })).profiles
  assert.ok(p.localOnlyVerified && p.verifiedModels.includes('gemma4:12b'))
  const saved = await api('flows', { graph })
  await pc.listen({ host, port })
  browser = await chromium.launch({
    executablePath: join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-first-run'],
  })
  const context = await browser.newContext({
    viewport: { width: 1560, height: 940 },
    locale: 'ko-KR',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  })
  context.setDefaultTimeout(30000)
  const page = await context.newPage()
  page.on('pageerror', (e) => result.errors.push(e.name))
  page.on('response', (r) => {
    if (r.status() >= 400) result.errors.push(r.status() + ' ' + new URL(r.url()).pathname)
  })
  await context.route('**/*', (route) => {
    const u = new URL(route.request().url())
    if (u.origin !== origin) {
      // Desktop filters can try injecting a script. Never let the proof
      // load those URLs or send the page or its credentials off loopback.
      result.externalRequestsBlocked = (result.externalRequestsBlocked || 0) + 1
      if (u.hostname !== 'local.adguard.org' || route.request().resourceType() !== 'script')
        result.errors.push('UNEXPECTED_EXTERNAL_REQUEST')
      return route.abort()
    }
    if (/^\/api\/(?:studio\/(place|adopt|start))(?:\/|$)/.test(u.pathname)) {
      result.errors.push('BLOCKED_UNEXPECTED_REQUEST ' + u.pathname)
      return route.abort()
    }
    return route.continue()
  })
  const act = (name) => page.locator(`[data-act="${name}"]:visible`).first()
  const cv = (name) => page.locator(`[data-cv="${name}"]:visible`).first()
  const click = async (el) => {
    await el.click()
    await page.waitForFunction(() => !document.body.hasAttribute('aria-busy'))
    if (await page.locator('#failure').count()) assert.equal(await page.locator('#failure').textContent(), '')
  }
  await page.goto((await api('ui', {})).url)
  await click(act('canvas'))
  await click(cv('library'))
  await click(page.locator(`[data-cv="load"][data-id="${saved.id}"]`))
  assert.equal(await page.locator('[data-cvf="name"]:visible').inputValue(), graph.name)
  await click(cv('preview'))
  const panel = page.locator('#modal .tty-picker')
  await panel.waitFor()
  const roles = await panel
    .locator('[data-tty-role]')
    .evaluateAll((elements) => elements.map((el) => el.dataset.ttyRole))
  assert.deepEqual(roles.slice().sort(), ['fix', 'plan', 'review', 'spec'])
  result.roles = roles
  const opt = panel.locator('[data-tty-role="fix"]')
  assert.equal(await panel.locator(':checked').count(), 0)
  await opt.check()
  await page.keyboard.press('Escape')
  await page.locator('#modal').waitFor({ state: 'hidden' })
  await click(cv('preview'))
  await panel.waitFor()
  assert.equal(await panel.locator(':checked').count(), 0)
  result.resetOnReopen = true
  await opt.check()
  await panel.locator('[data-tty-role="spec"]').check()
  const sent = page.waitForRequest((r) => r.url() === origin + '/api/flows/run' && r.method() === 'POST')
  await click(act('submit'))
  const request = await sent
  assert.equal(request.headers()[marker], expected)
  assert.deepEqual(Object.keys(request.postDataJSON()).sort(), [
    'allowSend',
    'flowId',
    'graph',
    'planHash',
    'version',
  ])
  assert.deepEqual(observed, [{ path: '/api/flows/run', value: expected, recorded: '1' }])
  result.header = JSON.parse(expected)
  result.recordedBodyUnchanged = true
  assert.equal(store.list().length, 1)
  const id = store.list()[0].id
  const pane = (role) => page.locator('[data-part-role="' + role + '"]')
  for (const role of ['fix', 'spec']) await pane(role).locator('[data-part-action=attach]').click()
  for (const role of ['fix', 'spec']) {
    await pane(role)
      .locator('.xterm-rows')
      .filter({ hasText: role === 'fix' ? /codex/i : /claude|trust/i })
      .waitFor()
    await pane(role).locator('[data-part-action=place]').waitFor()
  }
  const live = await api('runs/' + id + '/live')
  result.active = live.console.turns.map((t) => ({
    role: t.role,
    provider: t.provider,
    attached: t.attached,
    taskSent: t.placed,
    interactive: t.interactive,
    attemptMatched: t.attempt === store.get(id).team.roles[t.role].attemptId,
  }))
  assert.equal(result.active.length, 2)
  assert.ok(result.active.every((t) => t.interactive && t.attached && !t.taskSent && t.attemptMatched))
  assert.equal(await page.locator('body.dd-split #canvas:not([inert])').count(),1)
  for(const turn of live.console.turns){
    const tile=page.locator('.cv-node[data-node="'+turn.role+'"]')
    await click(tile.locator('.cv-node-head'))
    assert.equal(await pane(turn.role).getAttribute('aria-current'),'true')
    assert.equal(await pane(turn.role).getAttribute('data-call'),turn.call)
    assert.equal(await pane(turn.role).getAttribute('data-attempt'),turn.attempt)
    const other=turn.role==='fix'?'spec':'fix'
    await click(pane(other).locator('.part-heading'))
    assert.equal(await page.locator('.cv-node.selected').getAttribute('data-node'),other)
  }
  result.sameCanvas=true
  assert.equal(store.get(id).team.roles.plan.actualModel, 'gemma4:12b')
  result.plan = 'gemma4:12b'
  await page.locator('[data-studio="workflow"]').click()
  await page.locator('[data-studio="participate"]').click()
  await page.locator('[data-studio="back"]').click()
  await click(act('studio'))
  assert.equal(await page.locator('.st-participants .xterm-rows:visible').count(), 2)
  result.keptSessions = true
  assert.deepEqual(await api('ui/outbox'), [])
  assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), source)
  assert.equal(await readFile(join(dir, 'total.test.mjs'), 'utf8'), testSource)
  result.sourceIntact = true
  assert.deepEqual(result.errors, [])
} catch (e) {
  console.error(
    'Picker proof failed',
    e.name,
    e.message.slice(0, 240).replace(/[0-9a-f]{32,}/gi, '…'),
    result.errors.slice(0, 4),
  )
  process.exitCode = 1
} finally {
  await browser?.close()
  await engine?.stop()
  await pc?.close()
  engine?.close()
  store?.close()
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
if (!process.exitCode) {
  await mkdir(join(import.meta.dirname, '../evidence'), { recursive: true })
  await writeFile(
    join(import.meta.dirname, '../evidence/12-pair.json'),
    JSON.stringify(result, null, 2) + '\n',
  )
  console.log(JSON.stringify(result))
}

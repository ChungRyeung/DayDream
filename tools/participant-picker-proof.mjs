// Isolated browser proof for the PC launch path. No real provider or PTY is started.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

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
const result = { at: new Date().toISOString(), adapter: 'isolated fixture', realProviders: false, errors: [] }
const marker = 'x-canvas-interactive'
const expected = '["fix"]'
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
  const simulated = []
  engine = new Engine(
    store,
    home,
    async (req) => {
      simulated.push(req.task)
      assert.equal(req.task, 'plan', 'The chosen implementation role must wait for PC participation')
      return { summary: '수량에 관계없이 배송비를 한 번 더합니다.', edits: [] }
    },
    registry,
  )
  pc = createServer(engine, key, () => assert.fail('NO_DAEMON_CONTROL'))
  const observed = []
  pc.server.prependListener('request', (req) => {
    const value = req.headers[marker]
    if (value || req.url === '/api/flows/run')
      observed.push({ path: req.url, value, recorded: req.headers['x-canvas-recorded'] })
  })
  const graph = template('three-providers', {
    dir,
    files: ['total.mjs'],
    tests: ['total.test.mjs'],
    goal: '배송비를 한 번만 더하세요.',
  })
  graph.name = '참여 CLI 테스트'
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
  context.setDefaultTimeout(11000)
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
    if (/^\/api\/(?:studio|providers|diagnostics)(?:\/|$)/.test(u.pathname)) {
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
  await page.locator('#dir').fill(dir)
  await page.locator('[data-field=files]').fill('total.mjs')
  await page.locator('[data-field=tests]').fill('total.test.mjs')
  await page.locator('#goal').fill('집중 화면에서 시작한 초안')
  await click(act('canvas'))
  await click(page.locator('.cv-node[data-node=workspace] .cv-node-head'))
  assert.equal(await page.locator('[data-cvf=dir]').inputValue(),dir)
  assert.equal(await page.locator('[data-cvf=files]').inputValue(),'total.mjs')
  assert.equal(await page.locator('[data-cvf=tests]').inputValue(),'total.test.mjs')
  await click(page.locator('.cv-node[data-node=input] .cv-node-head'))
  assert.equal(await page.locator('[data-cvf=goal]').inputValue(),'집중 화면에서 시작한 초안')
  result.focusDraft=true
  await click(cv('library'))
  await click(page.locator(`[data-cv="load"][data-id="${saved.id}"]`))
  if(await page.locator('#modal-heading:visible').count()){
    assert.equal(await page.locator('#modal-heading').innerText(),'현재 초안 닫기')
    await click(act('submit'))
  }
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
  let turn
  for (let i = 0; i < 110 && !turn; i++) {
    const live = await api('runs/' + id + '/live')
    turn = live.console?.turns.find((t) => t.role === 'fix')
    if (!turn) await wait(60)
  }
  assert.ok(turn, 'MISSING_WORKFLOW_TURN')
  assert.equal(turn.interactive, true)
  assert.equal(turn.provider, 'codex')
  assert.equal(turn.attached, false)
  const run = store.get(id)
  assert.equal(run.team.roles.fix.attemptId, turn.attempt)
  assert.equal(run.team.roles.plan.state, 'completed')
  assert.deepEqual(simulated, ['plan'])
  result.turn = {
    role: turn.role,
    provider: turn.provider,
    interactive: turn.interactive,
    attemptMatched: true,
    attached: turn.attached,
  }
  await page.locator('#studio [data-studio="participate"][aria-pressed="true"]:visible').waitFor()
  await page.locator('#studio [data-part-role="fix"] [data-part-action="attach"]:visible').waitFor()
  result.studioOpened = true
  result.readyToAttach = true
  const node=id=>page.locator('.cv-node[data-node="'+id+'"] .cv-node-head')
  const card=id=>page.locator('[data-part-role="'+id+'"]')
  const st=k=>page.locator('#studio [data-studio="'+k+'"]:visible')
  const menu=page.locator('#studio .st-pick select')
  const focused=async (rid,role)=>{
    await page.locator('body.dd-split #canvas:not([inert]) .cv-node.selected[data-node="'+role+'"]').waitFor()
    await page.locator('.part-card.dd-current[data-part-role="'+role+'"]').waitFor()
    assert.equal(await menu.inputValue(),rid)
    assert.equal(await page.locator('#canvas .cv-version').innerText(),rid.slice(0,8))
    await page.waitForFunction(([role,attempt])=>document.querySelector('[data-part-role="'+role+'"]')?.dataset.attempt===attempt,
      [role,store.get(rid).team.roles[role].attemptId])
  }
  await focused(id,'fix')
  await click(node('spec'))
  await focused(id,'spec')
  await click(card('plan').locator('.part-heading'))
  await focused(id,'plan')
  await click(st('side'))
  await click(page.locator('[data-orch-filter="spec"]'))
  await focused(id,'spec')
  await click(st('side'))
  await click(act('split-log'))
  assert.equal(await page.locator('#canvas #role').inputValue(),'spec')
  await page.locator('#canvas #role').selectOption('fix')
  await focused(id,'fix')
  await click(page.locator('#canvas [data-act=hide-pane]'))
  await click(node('spec'))
  await click(st('cli'))
  assert.equal(await page.locator('body.dd-split').count(),0)
  assert.equal(await page.locator('[data-orch-channel=cli]').getAttribute('aria-pressed'),'true')
  await click(st('participate'))
  await focused(id,'spec')
  const secondGraph=structuredClone(graph)
  secondGraph.name='두 번째 실행'
  const plan=await api('flows/plan',{graph:secondGraph})
  const reply=await pc.inject({url:'/api/flows/run',method:'POST',payload:{graph:secondGraph,planHash:plan.planHash,allowSend:true},
    headers:{host:new URL(origin).host,'x-canvas':key,'idempotency-key':randomUUID(),origin,'sec-fetch-site':'same-origin',[marker]:expected}})
  assert.equal(reply.statusCode,200)
  const second=reply.json().id
  await menu.selectOption(second)
  await card('fix').locator('[data-part-action=attach]').waitFor()
  await click(card('fix').locator('.part-heading'))
  await focused(second,'fix')
  assert.notEqual(await card('fix').getAttribute('data-call'),turn.call)
  await click(st('canvas'))
  assert.equal(await page.locator('#canvas .cv-title b').innerText(),secondGraph.name)
  await click(page.locator('#canvas [data-act=studio]'))
  await focused(second,'fix')
  await menu.selectOption(id)
  await focused(id,'spec')
  await page.reload()
  await focused(id,'spec')
  await card('fix').locator('[data-part-action=attach]').waitFor()
  assert.equal(await card('fix').getAttribute('data-call'),turn.call)
  await page.screenshot({path:join(import.meta.dirname,'../.tmp/12-split.png')})
  for(const width of [920,720,390]){
    await page.setViewportSize({width,height:860})
    const graphArea=await page.locator('#canvas').boundingBox()
    const studioArea=await page.locator('#studio').boundingBox()
    assert.ok(width>840 ? graphArea.x+graphArea.width<=studioArea.x+1 : graphArea.y+graphArea.height<=studioArea.y+1)
    await focused(id,'spec')
  }
  result.smallScreen=true
  result.nodeConsoleRoundTrip=result.selectionAfterReload=true
  assert.deepEqual(await api('ui/outbox'), [])
  assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), source)
  assert.equal(await readFile(join(dir, 'total.test.mjs'), 'utf8'), testSource)
  result.sourceIntact = true
  assert.deepEqual(result.errors, [])
} catch (e) {
  await browser?.contexts()[0]?.pages()[0]?.screenshot({path:join(import.meta.dirname,'../.tmp/12-picker-error.png')}).catch(()=>{})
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
    join(import.meta.dirname, '../evidence/12-picker.json'),
    JSON.stringify(result, null, 2) + '\n',
  )
  console.log(JSON.stringify(result))
}

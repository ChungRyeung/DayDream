import { createRequire } from 'node:module'
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { Engine } from '../daemon/engine.ts'
import { active, version, port } from '../shared/contracts.ts'
import { template } from '../web/graph.js'
import { checkCommand } from '../daemon/checks.ts'

const model = 'gemma4:12b'
const provider = 'ollama'
const switching = process.env.AC_TAKEOVER_PROOF === '1'
const checked = (ok, code) => {
  if (!ok) throw Error(code)
}
checked(port === 8768 && process.env.AC_LOCAL_LIVE_PROOF === model, 'LOCAL_OPT_IN_REQUIRED')
await mkdir(join(import.meta.dirname, '../.tmp'), { recursive: true })
const start = Date.now(),
  deadline = start + 152000
const parent=join(import.meta.dirname,'..','.tmp')
checked((await lstat(parent)).isDirectory() && (await realpath(parent)).toLowerCase()===parent.toLowerCase(),'UNSAFE_TEST_DIR')
const root = await mkdtemp(join(parent, 'gemma-live-'))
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
    headers: {
      ...(!switching && path === 'flows/run'
        ? {
            origin: 'http://127.0.0.1:8768',
            'sec-fetch-site': 'same-origin',
            'x-canvas-interactive': '["fix"]',
          }
        : {}),
      host: '127.0.0.1:8768',
      'x-canvas': key,
      'idempotency-key': randomUUID(),
    },
    payload: body,
  })
  if (r.statusCode !== 200) throw Error(safe(r.json().error))
  return r.json()
}
let id, browser, page
const errors = []
const { chromium } = createRequire(import.meta.url)('playwright-core')
const shot = (name) => page.screenshot({ path: join(import.meta.dirname, '../.tmp/12-' + name + '.png') })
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
  result.roles = ['plan', 'fix','review'].map((id) => {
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
        'Use exactly this line: export const double = x => x * 2. Only JSON. Keep summary under 4 words.'
  }
  await app.listen({ host: '127.0.0.1', port: 8768 })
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
  const first = await until((v) => v.console?.turns.some((t) => t.role === 'plan'))
  checked(first.console.armed.includes('fix') !== switching, 'MISSING_CLI_SELECTION')
  await page.locator('[data-act=studio]:visible').first().click()
  await page.locator('[data-studio=participate]').click()
  await shot('start')
  await page.locator('body.dd-split #canvas:not([inert]) .cv-node[data-node=fix]').waitFor()
  const card = page.locator('[data-part-role=fix]')
  const part = (name) => card.locator('[data-part-action=' + name + ']')
  const click = async (name) => part(name).click({ timeout: 20000 })
  const confirm = () => page.locator('[data-part-action=confirm]').click()
  if (switching) {
    const previous = await until(
      (v) =>
        v.console?.turns.some((t) => t.role === 'fix' && !t.interactive) &&
        v.events.some((e) => e.kind === 'send' && e.role === 'fix'),
    )
    const old = previous.console.turns.find((t) => t.role === 'fix')
    await click('takeover')
    await page.locator('.part-dialog textarea').fill('Keep the same public function.')
    await confirm()
    await page.locator('.part-dialog').waitFor({ state: 'hidden' })
    const now = await until((v) => v.console?.turns.some((t) => t.role === 'fix' && t.interactive))
    const fresh = now.console.turns.find((t) => t.role === 'fix')
    checked(fresh.call !== old.call && fresh.attempt !== old.attempt, 'OLD_ATTEMPT')
    result.interruptedAutomaticTurn = true
  }
  await click('attach')
  const task = await until((v) => v.console.turns.some((t) => t.role === 'fix' && t.attached))
  const bound = task.console.turns.find((t) => t.role === 'fix')
  checked(
    bound.interactive && bound.attempt === current().team.roles.fix.attemptId && bound.provider === 'ollama',
    'WRONG_BINDING',
  )
  await card
    .locator('.xterm-rows')
    .filter({ hasText: /message/i })
    .waitFor({ timeout: 16000 })
  await click('zoom')
  await click('place')
  await page.locator('.part-dialog:visible').waitFor()
  const value = await page.locator('.part-dialog textarea').inputValue()
  if (switching) checked(value.includes('Keep the same public function.'), 'MISSING_STEERING')
  checked(
    value.includes('double.mjs') &&
      value.includes('export const double') &&
      value.includes('double.test.mjs') &&
      value.includes('Connected plan') &&
      value.includes(JSON.stringify(current().team.roles.plan.summary).slice(1, -1).slice(0, 12)),
    'MISSING_CONTEXT',
  )
  result.boundToActiveAttempt = true
  result.receivedPlanAndFiles = true
  await confirm()
  await page.locator('.part-dialog').waitFor({ state: 'hidden' })
  const screen = card.locator('.xterm-rows')
  await page.waitForFunction(() =>
    document
      .querySelector('[data-part-role=fix] .xterm-rows')
      .textContent.replace(/\s|\.\.\./g, '')
      .includes('readOnly'),
  )
  await page.waitForTimeout(250)
  await card.locator('.xterm-screen').click()
  // Only the local model in this test sandbox gets a short manual addendum.
  await page.keyboard.type(' Use a short summary in English.')
  await page.waitForFunction(() =>
    document
      .querySelector('[data-part-role=fix] .xterm-rows')
      .textContent.replace(/\s|\.\.\./g, '')
      .includes('summaryinEnglish.'),
  )
  const staged=await live()
  checked(!staged.events.some(x=>x.kind==='send' && x.attempt===bound.attempt), 'PREMATURE_DELIVERY')
  await shot('placed')
  await page.keyboard.press('Enter')
  const submitted=await until(v=>v.events.some(x=>x.kind==='send'&&x.attempt===bound.attempt))
  checked(submitted.events.filter(x=>x.kind==='send'&&x.attempt===bound.attempt).length===1,'DUPLICATE_SUBMIT')
  result.submissionTracked=true
  await page.waitForFunction(
    () => {
      const t = document
        .querySelector('[data-part-role=fix] .xterm-rows')
        .textContent.replace(/\s|\.\.\./g, '')
      return t.split('summaryinEnglish.').at(-1).includes('>>>')
    },
    undefined,
    { timeout: 38000 },
  )
  await page.waitForTimeout(400)
  await shot('cli')
  if(switching){
    page.once('dialog',dialog=>dialog.accept())
    await click('keepRole')
    await part('rejoin').waitFor()
    await page.reload()
    await click('rejoin')
    await card.locator('[data-part-action=adopt]:enabled').waitFor()
    checked(await card.getAttribute('data-call')===bound.call,'REATTACHED_WRONG_TURN')
    checked(await part('place').count()===0,'REATTACHED_LOST_SUBMISSION')
    await page.waitForFunction(()=>document.querySelector('[data-part-role=fix] .xterm-rows')
      ?.textContent.replace(/\s|\.\.\./g,'').split('summaryinEnglish.')[1]?.includes('>>>'))
    result.resumedAfterRefresh=true
    await shot('rejoined')
  }
  // Only in this local-only disposable test, mimic selecting the visible Gemma answer.
  const displayed = (await screen.textContent()).replace(/\u00a0/g, ' ')
  const raw = displayed.replaceAll('... ', '').split('summary in English.').at(-1).split('>>>')[0].trim()
  const proposal = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)
  checked(proposal.includes('edits'), 'NO_GEMMA_JSON')
  await click('adopt')
  await page.locator('.part-dialog textarea').fill(proposal)
  await confirm()
  await page.locator('.part-dialog').waitFor({ state: 'hidden', timeout: 5000 })
  const done = await until(
    (v) => v.events.some((e) => e.role === 'fix' && e.kind === 'reply') && current().team.roles.fix.patchHash,
  )
  await page.locator('[data-studio="focus"]').filter({ hasText: '검사 허용 검토' }).waitFor()
  capture(done)
  const asset = store.read('agent-patch', current().team.roles.fix.attemptId)
  result.manualInput = true
  result.roleResultSelected =
    asset.edits.length === 1 &&
    asset.edits[0].path === file &&
    asset.edits[0].content.replace(/[\s;]/g, '') === after.replace(/[\s;]/g, '')
  checked(result.roleResultSelected, 'PROPOSAL_DIFFERENT')
  checked(
    current().state === 'waiting_tool_approval' &&
      current().team.calls === (switching ? 3 : 2) &&
      current().team.roles.fix.summary.startsWith('직접 채택'),
    'MISSED_APPROVAL_GATE',
  )
  checked(!errors.length, 'PAGE_ERROR')
  // Disposable, fixed arithmetic fixture only. Do not accept arbitrary commands,
  // paths, provider changes or any model-written test, even in this opt-in mode.
  if(process.argv[2]==='--complete-local-fixture'){
    const proposed=asset.edits[0].content
    checked(/^export +const +double *= *x *=> *x *\* *2 *;?\r?\n?$/.test(proposed),'UNEXPECTED_CODE')
    const allowed=new Set()
    while(Date.now()<deadline){
      const r=current()
      if(r.state==='waiting_approval')break
      checked(active.includes(r.state),r.reason||'CHECK_OR_REVIEW_FAILED')
      if(r.state==='waiting_tool_approval' && !allowed.has(r.tool.id)){
        const command=r.tool.stage==='review'?['Send final files for review','ollama']:checkCommand([suite])
        checked(r.input.dir===dir && r.input.localOnly && r.tool.binding && allowed.size<5 &&
          Object.values(r.team.roles).every(x=>x.provider===provider && x.model===model) &&
          JSON.stringify(command)===JSON.stringify(r.tool.command) &&
          await readFile(join(dir,suite),'utf8')===original && await readFile(join(dir,file),'utf8')===before,
          'UNEXPECTED_TOOL')
        allowed.add(r.tool.id)
        await api('tool-requests/'+r.tool.id+'/decision',{
          decision:'allow_once',stateVersion:r.stateVersion,fingerprint:r.tool.fingerprint,acceptedChanges:r.tool.binding
        })
        result.fixtureDecisions=allowed.size
      }
      await wait(200)
    }
    const r=current()
    checked(r.state==='waiting_approval'&&r.team.roles.review.verdict==='approved','REVIEW_NOT_APPROVED')
    capture(await live())
    await page.locator('[data-studio=focus]').filter({hasText:'변경 검토'}).waitFor()
    await shot('approval')
    const action=key=>page.locator('[data-act="'+key+'"]:visible').first()
    const submit=async()=>{
      await action('submit').click()
      await page.locator('#modal').waitFor({state:'hidden',timeout:25000})
      await page.waitForFunction(()=>!document.body.hasAttribute('aria-busy'))
    }
    await page.locator('[data-studio=focus]').click()
    await action('approve').click()
    await page.locator('#apply').check()
    await page.locator('#post-test').check()
    await submit()
    const receipt=current()
    checked(receipt.state==='applied','APPLY_FAILED')
    checked(receipt.postTest==='passed','POST_TEST_FAILED')
    // The merge preserves the original file's trailing newline.
    checked(await readFile(join(dir,file),'utf8')===proposed.trimEnd()+'\n','CONTENT_CHANGED')
    result.appliedAndTested=true
    await shot('applied')
    await action('undo').click()
    await submit()
    checked(current().state==='undone' && await readFile(join(dir,file),'utf8')===before &&
      await readFile(join(dir,suite),'utf8')===original,'UNDO_FAILED')
    result.undone=true
    result.runState=current().state
    await shot('undone')
  }
  result.completed = true
} catch (e) {
  if (page)
    console.error(
      'error',
      await page.locator('.part-card .part-detail,.part-dialog [role=alert],#notice').allTextContents(),
      errors,
    )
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
  result.noToolDecision = !result.fixtureDecisions
  result.elapsedMs = Date.now() - start
  engine.close()
  store.close()
  await rm(root, { recursive: true, force: true })
  await mkdir(join(import.meta.dirname, '../evidence'), { recursive: true })
  await writeFile(
    join(import.meta.dirname, switching ? '../evidence/12-switch.json' : '../evidence/12-participant.json'),
    JSON.stringify(result, null, 2) + '\n',
  )
  console.log(JSON.stringify(result))
}

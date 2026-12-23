// Personal Windows opt-in proof. Native TUIs run in scratch folders. Only Gemma receives a prompt.
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createServer } from '../daemon/server.ts'
import { Engine } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'
import { version } from '../shared/contracts.ts'
assert.equal(process.env.AC_STUDIO_PROOF, 'interactive-local')
const { chromium } = createRequire(import.meta.url)('playwright-core')
const home = await mkdtemp(join(tmpdir(), 'ac-proof-'))
const registry = join(home, 'registry')
await mkdir(registry)
const key = randomUUID()
const store = new Store(home)
const engine = new Engine(store, home, undefined, registry)
const pc = createServer(engine, key, () => {})
const errors = []
let browser, page
const result = { version, at: new Date().toISOString(), adapter: 'Windows ConPTY', cloudPrompts: 0 }
try {
  await pc.listen({ host: '127.0.0.1', port: 8765 })
  browser = await chromium.launch({
    executablePath: join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-first-run'],
  })
  page = await browser.newPage({
    viewport: { width: 1580, height: 970 },
    locale: 'ko-KR',
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(12000)
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 120)))
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push([r.status(), new URL(r.url()).pathname])
  })
  page.on('console', (m) => {
    if (m.type() === 'error' && m.text().includes('Content Security Policy') && errors.length < 6)
      errors.push(m.text().slice(0, 100))
  })
  const exchange = await pc.inject({
    url: '/api/ui',
    method: 'POST',
    headers: { host: '127.0.0.1:8765', 'x-canvas': key, 'idempotency-key': randomUUID() },
    payload: {},
  })
  await page.goto(exchange.json().url)
  const choose = (k) => page.locator(`[data-studio="${k}"]:visible`).first()
  const slot = (k) => page.locator(`[data-slot="${k}"]`)
  const open = () => page.locator('[data-act="studio"]:visible').first().click()
  await open()
  await choose('all').click()
  await page.waitForFunction(
    () => document.querySelectorAll('.st-card[data-state="running"]').length === 4,
    null,
    { timeout: 25000 },
  )
  const terminal = (k) => slot(k).locator('.xterm-rows')
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.st-card .xterm-rows')].filter((x) => x.textContent.trim().length > 5)
        .length === 4,
    null,
    { timeout: 24000 },
  )
  result.pty = await page
    .locator('.st-card')
    .evaluateAll((cards) =>
      cards.map((c) => ({
        role: c.dataset.slot,
        screen: !!c.querySelector('.xterm-rows')?.textContent.trim(),
        width: c.clientWidth,
        height: c.clientHeight,
      })),
    )
  const text = (k) =>
    terminal(k)
      .textContent()
      .then((x) => x.replace(/[\s\u200b]/g, ''))
  assert.ok(/message|메시지/i.test(await text('plan')))
  for (const k of ['code', 'review']) assert.match((await text(k)).match(/codex/i)?.[0] || '', /codex/i)
  assert.ok(/claude|trust|폴더/i.test(await text('test')))
  await slot('plan').locator('[data-studio="zoom"]').click()
  await page.waitForTimeout(450)
  await slot('plan').locator('.xterm-screen').click()
  await page.keyboard.type('Calculate 21 times 3. Answer with just the number.')
  await page.keyboard.press('Enter')
  await page.waitForFunction(
    () =>
      document.querySelector('[data-slot="plan"] .xterm-rows').textContent.replace(/\s/g, '').includes('63'),
    null,
    { timeout: 50000 },
  )
  result.ollamaAnswer = 63
  await slot('plan').locator('[data-studio="zoom"]').click()
  await page.waitForTimeout(400)
  // A benign draft goes only into the local CLI, with no submit.
  await slot('code').locator('[data-studio="transfer"]').click()
  await page.locator('.st-dialog select').selectOption('plan')
  await page.locator('.st-dialog textarea').fill('Draft only\nno submission')
  await choose('paste').click()
  await page.waitForFunction(() =>
    document
      .querySelector('[data-slot="plan"] .xterm-rows')
      .textContent.replace(/\s/g, '')
      .includes('Draftonlynosubmission'),
  )
  await page
    .locator('.orch-pane')
    .getByText(/입력 초안/)
    .first()
    .waitFor()
  result.localDraft = true
  if (process.env.AC_STUDIO_DEBUG === '1') await page.screenshot({ path: '.tmp/11-split.png' })
  await choose('workflow').click()
  await page.locator('.st-none').waitFor()
  await choose('cli').click()
  await choose('back').click()
  await open()
  await page.setViewportSize({ width: 1000, height: 700 })
  await page.waitForTimeout(350)
  result.responsive = await page.locator('#studio').evaluate((el) => el.scrollWidth <= el.clientWidth)
  assert.ok(result.responsive)
  await choose('end').click()
  await page.waitForFunction(() => document.querySelectorAll('.st-card[data-state="idle"]').length === 4)
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ ...result, closed: 4, errors }))
} catch (err) {
  console.error(err.name, err.message.slice(0, 210).replace(/[0-9a-f]{32,}/gi, '***'), errors.slice(0, 5))
  if (page && !page.isClosed()) {
    console.error(
      await page
        .locator('.st-card')
        .evaluateAll((cards) =>
          cards.map((c) => [
            c.dataset.state,
            c.querySelector('.st-info')?.textContent,
            c.querySelector('.xterm-rows')?.textContent?.trim().length,
          ]),
        ),
    )
    console.error(
      await page
        .locator('#notice')
        .textContent({ timeout: 750 })
        .catch(() => null),
    )
    if (process.env.AC_STUDIO_DEBUG === '1') await page.screenshot({ path: '.tmp/11-screen.png' })
  }
  process.exitCode = 1
} finally {
  await browser?.close()
  await engine.stop()
  await pc.close()
  engine.close()
  store.close()
  await rm(home, { recursive: true, force: true, maxRetries: 3 })
}

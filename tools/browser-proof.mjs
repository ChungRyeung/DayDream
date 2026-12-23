import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { mobileFixture, model, original, fixed } from '../test/fixtures/mobile.ts'
import { version } from '../shared/contracts.ts'
// Optional test dependency. Use NODE_PATH for an existing playwright-core installation.
const { chromium } = createRequire(import.meta.url)('playwright-core')
const { pc, dir, api, store, close } = await mobileFixture()
const errors = []
const result = { version, at: new Date().toISOString(), adapter: 'fixture', viewports: [] }
let browser
try {
  const bot = await api('bots', {
    name: 'Review',
    slug: 'proof',
    provider: 'ollama',
    model,
    dir,
    role: 'Confirm before proceeding',
  })
  await api('bots/' + bot.id + '/items', {
    title: 'Question',
    text: 'Confirm choice',
    criteria: 'Confirmed',
    question: '계속 진행할까요?',
  })
  await pc.listen({ host: '127.0.0.1', port: 8765 })
  browser = await chromium.launch({
    executablePath: join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-first-run'],
  })
  const context = await browser.newContext({
    viewport: { width: 1440, height: 940 },
    locale: 'ko-KR',
    reducedMotion: 'reduce',
  })
  let page = await context.newPage()
  context.setDefaultTimeout(10000)
  const idle = () => page.waitForFunction(() => !document.body.hasAttribute('aria-busy'))
  const act = (name) => page.locator('[data-act="' + name + '"]:visible').first()
  const click = async (el) => {
    await el.click()
    await idle()
  }
  const key = async (el, k) => {
    await el.focus()
    await page.keyboard.press(k)
    await idle()
  }
  const submit = async () => {
    await click(act('submit'))
    assert.equal(
      (await page.locator('#failure').count()) ? await page.locator('#failure').innerText() : '',
      '',
    )
  }
  const track = (page) => {
    page.on('pageerror', (e) => errors.push(e.message.slice(0, 130)))
    page.on('response', (r) => {
      if (r.status() >= 400) errors.push([r.status(), new URL(r.url()).pathname])
    })
  }
  track(page)
  await context.route('**/*', (r) =>
    new URL(r.request().url()).origin === 'http://127.0.0.1:8765' ? r.continue() : r.abort(),
  )
  await page.goto((await api('ui', {})).url)
  await page.locator('#dir:visible').waitFor()
  const defaults = { plan: 'ollama', code: 'codex', test: 'claude', review: 'codex' }
  for (const [role, provider] of Object.entries(defaults)) {
    assert.equal(await page.locator(`[data-field="provider"][data-role="${role}"]`).inputValue(), provider)
  }
  assert.equal(await page.locator('[data-field="model"][data-role="plan"]').inputValue(), 'gemma4:12b')
  result.focusDefaults = defaults
  await key(act('inbox'), 'Enter')
  await click(page.locator('[data-bot-id="' + bot.id + '"]'))
  assert.ok((await page.locator('#modal').textContent()).includes('계속 진행할까요?'))
  await page.keyboard.press('Escape')
  await click(act('list'))
  await click(page.locator('[data-act="recipe"][data-key="single"]'))
  for (const [field, value] of Object.entries({
    dir,
    files: 'total.mjs',
    tests: 'total.test.mjs',
    goal: '배송비를 한 번 더하세요.',
  })) {
    await page.locator('[data-field="' + field + '"]').fill(value)
  }
  await page.locator('[data-field="scope"]').selectOption('applicable')
  await key(act('preview'), 'Enter')
  // Lose the HTTP response only after the daemon has created the run.
  // Close the original tab while the successful reply is still in flight.
  const sent = Promise.withResolvers()
  let stalled
  const drop = (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/runs') return
    pc.server.off('request', drop)
    res.end = function () {
      stalled = this
      sent.resolve(this.statusCode)
      return this
    }
  }
  pc.server.prependListener('request', drop)
  await act('submit').click()
  const timer = setTimeout(() => sent.reject(Error('response not intercepted')), 5000)
  const status = await sent.promise
  clearTimeout(timer)
  await page.close()
  stalled.destroy()
  assert.equal(status, 200)
  const [receipt] = await api('ui/outbox')
  assert.ok(
    receipt,
    JSON.stringify({
      errors,
      records: store.list().length,
      listener: pc.server.listeners('request').includes(drop),
    }),
  )
  assert.equal(store.list().length, 1)
  assert.equal(receipt.runId, store.list()[0].id)
  page = await context.newPage()
  track(page)
  await page.goto((await api('ui', {})).url)
  await click(act('outbox'))
  assert.ok((await page.locator('#modal').textContent()).includes(receipt.key))
  await click(act('open-request'))
  await click(act('outbox'))
  await click(act('ack-request'))
  await submit()
  assert.equal(store.list().length, 1)
  assert.deepEqual(await api('ui/outbox'), [])
  result.recoveredAfterLostResponse = true
  result.botInbox = true
  for (let n = 0; n < 2; n++) {
    await page.locator('[data-act="decide"]:visible,[data-act="approve"]:visible').first().waitFor()
    if (await act('approve').isVisible()) break
    await click(act('decide'))
    await submit()
  }
  await act('approve').waitFor()
  const id = store.list()[0].id
  assert.equal(store.get(id).state, 'waiting_approval')
  assert.deepEqual(await api('ui/outbox'), [])
  assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), original)
  const tab = (n) => page.locator('#tab-' + n)
  await key(tab(0), 'End')
  await page.waitForFunction(() => document.activeElement.id === 'tab-5')
  await key(tab(5), 'Home')
  await page.waitForFunction(() => document.activeElement.id === 'tab-0')
  await click(act('gray'))
  assert.ok(await page.locator('html.gray .delta.removed .mark').count())
  assert.ok(await page.locator('html.gray .delta.added .mark').count())
  result.grayscale = true
  const themes = []
  for (const theme of ['dark', 'light']) {
    if (theme === 'light') await key(act('theme'), 'Space')
    await key(act('approve'), 'Enter')
    const consent = page.getByRole('checkbox', { name: /원본 반영/ })
    await consent.waitFor()
    await consent.focus()
    const tree = await page.getByRole('dialog', { name: '최종본 검토 및 승인' }).ariaSnapshot()
    assert.match(tree, /checkbox ".*원본 반영/)
    assert.match(tree, /button "백업 후 .*개 파일에 적용"/)
    assert.match(tree, /button "취소"/)
    result.accessibleDialog = true
    themes.push(
      await page.evaluate(() => {
        const rgb = (s) =>
          s
            .match(/[\d.]+/g)
            .slice(0, 3)
            .map((v) => Number(v) / 255)
            .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        const lum = (s) => rgb(s).reduce((n, c, i) => n + c * [0.2126, 0.7152, 0.0722][i], 0)
        const style = getComputedStyle(document.querySelector('#modal [data-act=submit]'))
        const x = lum(style.color),
          y = lum(style.backgroundColor)
        return {
          theme: document.documentElement.classList.contains('light') ? 'light' : 'dark',
          contrast: Number(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)).toFixed(2)),
        }
      }),
    )
    for (const [width, height] of [
      [1440, 940],
      [720, 470],
      [360, 235],
    ]) {
      await page.setViewportSize({ width, height })
      await key(consent, 'Tab')
      const info = await page.evaluate(() => {
        const a = document.activeElement.getBoundingClientRect(),
          m = document.querySelector('#modal')
        return {
          width: innerWidth,
          height: innerHeight,
          dialogOverflow: m.scrollWidth - m.clientWidth,
          visible: a.top >= 0 && a.bottom <= innerHeight && a.left >= 0 && a.right <= innerWidth,
        }
      })
      result.viewports.push(info)
      assert.ok(info.dialogOverflow <= 1 && info.visible, JSON.stringify(info))
    }
    await page.setViewportSize({ width: 1440, height: 940 })
    await page.keyboard.press('Escape')
    await page.locator('dialog').waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => document.activeElement.dataset.act), 'approve')
  }
  assert.ok(themes.every((t) => t.contrast >= 4.5))
  result.themes = themes
  await click(act('approve'))
  await page.locator('#apply').check()
  await submit()
  assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), fixed)
  await click(act('undo'))
  await submit()
  assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), original)
  assert.equal(store.get(id).state, 'undone')
  assert.deepEqual(await api('ui/outbox'), [])
  await click(act('canvas'))
  const cv = (name) => page.locator('[data-cv="' + name + '"]:visible').first()
  const verifyDefaultNodes = async () => {
    assert.equal(await page.locator('[data-cvf="name"]:visible').inputValue(), '세 AI 협업')
    for (const [node, provider] of Object.entries({
      plan: 'Ollama · gemma4:12b',
      fix: 'Codex',
      spec: 'Claude Code',
      review: 'Codex',
    })) {
      assert.equal(
        await page.locator(`[data-node="${node}"] .cv-node-head > span:last-child`).textContent(),
        provider,
      )
    }
    assert.equal(await page.locator('.cv-node.invalid').count(), 0)
  }
  await verifyDefaultNodes()
  result.defaultCanvas = 'three-providers'
  result.templates = []
  for (const [key, title] of [
    ['three-providers', '세 AI 협업'],
    ['gemma-team', 'Gemma 로컬 협업'],
    ['four-providers', '네 AI 협업'],
    ['five-providers', '다섯 AI 협업'],
    ['codex-ollama', 'Codex + Ollama 협업'],
  ]) {
    await click(cv('templates'))
    await click(page.locator('[data-cv="template"][data-key="' + key + '"]'))
    assert.equal(await page.locator('[data-cvf="name"]:visible').inputValue(), title)
    if (key === 'three-providers') await verifyDefaultNodes()
    if (key === 'gemma-team') {
      assert.equal(
        await page
          .locator('.cv-node-head > span:last-child')
          .filter({ hasText: 'Ollama · gemma4:12b' })
          .count(),
        4,
      )
      assert.equal(await page.locator('.cv-node.invalid').count(), 0)
    }
    if (key === 'four-providers' || key === 'five-providers') {
      await click(cv('preview'))
      assert.equal(store.list().length, 1)
      assert.ok((await page.locator('#canvas').textContent()).includes('모델 ID'))
    }
    result.templates.push(key)
  }
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ ...result, applied: true, undo: true, errors }))
} finally {
  await browser?.close()
  await close()
}

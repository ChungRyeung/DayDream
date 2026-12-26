import test from 'node:test'
import assert from 'node:assert/strict'
import { cleanLayout, presets, filterTools } from '../desktop-tools.js'
import { goalState, ruleHistory, roadmap } from '../bot-roadmap.js'
import { translateLabel } from '../locale.js'
import { errorText } from '../ui.js'
import { showUpdates } from '../updates.js'
test('updates disclose the check in English and recheck local-only before a request', async (t) => {
  const before = globalThis.document
  globalThis.document = { documentElement: { lang: 'en' } }
  t.after(() => {
    if (before === undefined) delete globalThis.document
    else globalThis.document = before
  })
  let blocked = true,
    calls = 0,
    page
  const ui = {
    get: async () => ({ version: '0.24.0' }),
    localOnly: () => blocked,
    modal: { open: true, querySelector: () => ({ isConnected: true }) },
    dialog: (...values) => {
      page = values
    },
    toast: () => {},
    post: async (path, body) => {
      assert.equal(path, '/updates/check')
      assert.deepEqual(body, { consent: 'github-latest-once', localOnly: false })
      calls++
      return { status: 'available', latest: '0.24.1', at: Date.now() }
    },
  }
  await showUpdates(ui)
  assert.equal(page.length, 2)
  assert.match(page[1], /disabled for local-only/)
  blocked = false
  await showUpdates(ui)
  assert.match(page[1], /GitHub/)
  assert.equal(page[2], 'Check GitHub once')
  blocked = true
  await assert.rejects(page[3](), /disabled for local-only/)
  assert.equal(calls, 0)
  blocked = false
  await page[3]()
  assert.equal(calls, 1)
  assert.equal(page[0], 'Update available')
  assert.match(page[1], /0\.24\.1/)
  assert.ok(page[1].includes('href="https://github.com/ChungRyeung/DayDream/releases/tag/v0.24.1"'))
  await showUpdates({ ...ui, post: async () => ({ status: 'available', latest: '1.2.3/other' }) })
  await page[3]()
  assert.doesNotMatch(page[1], /href=/)
})
test('layout snapshots preserve only geometry and known views', () => {
  const stored = JSON.stringify([
    {
      name: ' Example ',
      tab: 'custom',
      mode: 'columns',
      width: 990,
      ratio: 26,
      token: 'private',
      text: 'user text',
    },
  ])
  const [p] = presets(stored)
  assert.equal(p.name, 'Example')
  assert.equal(p.ratio, 30)
  assert.equal(p.tab, '')
  assert.equal(p.width, 660)
  assert.equal(p.mode, 'columns')
  assert.ok(!('text' in p) && !('token' in p))
  assert.equal(cleanLayout({ ratio: Infinity }).ratio, 48)
  assert.equal(cleanLayout({ split: true, reversed: true }).reversed, true)
  assert.equal(cleanLayout({ split: 'yes' }).split, false)
  assert.equal(presets(JSON.stringify([{ name: 'Saved', split: true }]))[0].split, true)
  assert.deepEqual(presets('no'), [])
  assert.deepEqual(
    filterTools([{ name: '실행', text: 'Workflow canvas', shortcut: 'Alt+2' }], 'work 실행').length,
    1,
  )
})
test('roadmap counts confirmed outcomes, marks missing attempts and escapes user-supplied text', () => {
  const g = { steps: [{ sent: 'a' }, { sent: 'b' }, { title: 'x' }], title: '<img src=x>', criteria: 'y' }
  const out = goalState(g, [{ id: 'a', status: 'done' }])
  assert.deepEqual([out.complete, out.pending, out.next.title], [1, 1, 'x'])
  assert.equal(ruleHistory([{ logs: [{ status: 'failed' }, { status: 'launched' }] }], 'attention').length, 1)
  assert.doesNotMatch(roadmap({ items: [], rules: [], roadmap: { goals: [g] } }), /<img/)
})
test('English translates known actions without changing arbitrary labels', () => {
  assert.equal(translateLabel('  실행 검토 '), '  Run review ')
  assert.equal(translateLabel('백업 후 3개 파일에 적용'), 'Back up and apply to 3 files')
  assert.equal(translateLabel('프로젝트에 대한 질문'), '프로젝트에 대한 질문')
  assert.equal(translateLabel('스킬 2 · 훅 3'), '2 skills · 3 hooks')
  assert.equal(translateLabel('Git 버전 비교'), 'Compare Git versions')
})
test('workspace, usage and live controls translate without rewriting free text', () => {
  assert.equal(translateLabel('기억한 폴더 · 24'), 'Saved folders · 24')
  assert.equal(translateLabel('수정 전 · 4행부터'), 'Before · From line 4')
  assert.equal(translateLabel('한도 소진 전망'), 'Quota forecast')
  assert.equal(translateLabel('월요일부터 2026-03-02'), 'Since Monday 2026-03-02')
  assert.equal(translateLabel('중단하고 CLI로 전환'), 'Interrupt and switch to CLI')
  for (const text of [
    '기억한 폴더 · 작업',
    '한도 소진 전망.md',
    'CLI: 중단하고 CLI로 전환',
    '제목  ·  OFFLINE',
  ]) {
    assert.equal(translateLabel(text), text)
  }
})
test('only registered errors receive English descriptions and retain their code', () => {
  const ko = errorText('OFFLINE', 'ko')
  const en = errorText('OFFLINE', 'en')
  assert.match(ko, /데몬/)
  assert.match(en, /Daemon disconnected.*  ·  OFFLINE$/)
  assert.equal(translateLabel(ko), en)
  assert.match(errorText('BOT_SLUG_TAKEN', 'en'), /bot slug taken  ·  BOT_SLUG_TAKEN$/)
  for (const raw of ['unknown', '__proto__', 'constructor', '지역 이름  ·  OFFLINE']) {
    assert.equal(errorText(raw, 'en'), raw)
  }
  assert.equal(errorText(undefined, 'en'), 'Request failed')
})

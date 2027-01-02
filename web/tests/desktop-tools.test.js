import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanLayout, presets, filterTools, layoutName, commandKey, moveCommand, surfaceControl, desktopTools,
} from '../desktop-tools.js'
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
test('new layout names use the native limit without storing paths or credentials', () => {
  assert.equal(layoutName('  실험_A-12  '), '실험_A-12')
  assert.equal(layoutName('팀'.repeat(32)), '팀'.repeat(32))
  assert.equal(layoutName('팀'.repeat(33)), '')
  assert.equal(layoutName('Old (1)', true), 'Old (1)')
  for (const name of ['../dev', 'x\\folder', 'Bearer sample', 'ghp_demo', null, '   ']) {
    assert.equal(layoutName(name), '')
    assert.deepEqual(presets(JSON.stringify([{ name }])), [])
  }
  const many = Array.from({length: 12}, (_, i) => ({name: 'item ' + i}))
  assert.equal(presets(JSON.stringify(many)).length, 9)
})
test('live shortcuts leave text editing, terminal input, IME and Shift+F10 alone', () => {
  const event = { target: { closest: () => null } }
  const menu = { ...event, ctrlKey: true, code: 'KeyK' }
  assert.equal(commandKey(menu, false), 'menu')
  for (const digit of '1234567') assert.equal(commandKey({ ...event, altKey: true, key: digit }), 'Alt+' + digit)
  for (const key of ['F7', 'F9', 'F10', 'F11']) {
    assert.equal(commandKey({ ...event, key }), key)
    for (const modifier of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey', 'isComposing', 'defaultPrevented'])
      assert.equal(commandKey({ ...event, key, [modifier]: true }), undefined)
    assert.equal(commandKey({ ...event, key }, true), undefined)
  }
  for (const field of ['.xterm', 'input', 'select', 'textarea', '[contenteditable]']) {
    const target = { closest: (selector) => selector.split(',').includes(field) }
    assert.equal(commandKey({ ...menu, target }), undefined)
    assert.equal(commandKey({ target, key: 'F11' }), undefined)
    assert.equal(commandKey({ target, key: '3', altKey: true }), undefined)
  }
  assert.equal(commandKey({ ...menu, target: { closest: () => null, isContentEditable: true } }), undefined)
})
test('command pages clamp to available tools and arrows still wrap', () => {
  assert.equal(moveCommand('PageDown', 1, 21, 9), 10)
  assert.equal(moveCommand('PageDown', 19, 21, 9), 20)
  assert.equal(moveCommand('PageUp', 2, 21, 9), 0)
  assert.equal(moveCommand('ArrowUp', 0, 21, 9), 20)
  assert.equal(moveCommand('ArrowDown', 20, 21, 9), 0)
  assert.equal(moveCommand('PageDown', 0, 0, 9), undefined)
})
test('surface actions never route to hidden, disconnected or unavailable panes', () => {
  const visible = { closest: () => null, getClientRects: () => [{}] }
  const first = [
    { ...visible, disabled: true }, { ...visible, closest: () => ({ inert:true }) },
    { ...visible, getClientRects: () => [] },
  ]
  const doc = { querySelectorAll: (key) => key === 'first' ? first : [visible] }
  assert.equal(surfaceControl(doc, ['first']), undefined)
  assert.equal(surfaceControl(doc, ['first', 'second']), visible)
  const updated = { ...visible }
  first.push(updated)
  assert.equal(surfaceControl(doc, ['first', 'second']), updated)
})
test('live hotkeys drive visible view buttons and reopening the studio keeps the role', (t) => {
  const calls = [], noop = () => {}
  let keydown, available = true, live = true
  const buttons = new Map([
    ['#studio [data-part-action="zoom"][aria-keyshortcuts="F7"]', 'zoom'],
    ['[data-swarm-toggle]', 'swarm'],
    ['#studio [data-studio="side"]', 'panel'],
    ['#studio [data-live-tile="float"]', 'float'],
  ])
  const fakes = {
    localStorage: { getItem: () => null, setItem: noop },
    window: { addEventListener: (name, fn) => { if (name === 'keydown') keydown = fn } },
    document: {
      body: { classList: { toggle: noop }, style: { setProperty: noop }, append: noop },
      documentElement: { lang: 'en' },
      createElement: () => ({ setAttribute: noop }),
      addEventListener: noop, querySelector: () => null,
      querySelectorAll(selector) {
        const name = buttons.get(selector)
        return name && live
          ? [{ closest: () => null, getClientRects: () => [{}], click: () => calls.push(name) }]
          : []
      },
    },
  }
  for (const [name, value] of Object.entries(fakes)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => {
      if (before) Object.defineProperty(globalThis, name, before)
      else delete globalThis[name]
    })
  }
  desktopTools({ addEventListener: noop, close: noop }, {
    available: () => available, features: new Set(['canvas']), visibleRun: () => ({ team: {} }),
    visibleRole: () => 'review', studio: { isOpen: () => true, showRole: (role) => calls.push(role) },
  })
  const press = (key, extra) => {
    let taken = false
    keydown({ key, target: {}, stopPropagation: noop, preventDefault: () => { taken = true }, ...extra })
    return taken
  }
  for (const key of ['F7', 'F9', 'F10', 'F11']) assert.ok(press(key))
  assert.ok(press('3', { altKey: true }))
  assert.ok(press('F11', { repeat: true }))
  available = false
  assert.equal(press('F10'), false)
  available = true
  live = false
  assert.equal(press('F11'), false)
  assert.deepEqual(calls, ['zoom', 'swarm', 'panel', 'float', 'review'])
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

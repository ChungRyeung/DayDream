import test from 'node:test'
import assert from 'node:assert/strict'
import { nativeViewBridge, nativeLiveEligible } from '../studio.js'
import { savedGraphScope } from '../canvas.js'

const open = '/studio/native/open'
const sync = '/studio/native/sync'
const close = '/studio/native/close'
const flush = () => new Promise(resolve => setImmediate(resolve))

function fixture(editor) {
  const sent = [], picks = [], alerts = [], timers = new Map()
  const ctx = {
    owner: 'tab',
    run: {
      id: 'one',
      team: { roles: { code: {}, review: {} } },
      input: { graph: { nodes: [{ id: 'approval' }] }, goal: 'private text' },
    },
    selected: 'code',
  }
  let phase, visible = true, index = 0
  const source = editor ? savedGraphScope(editor, ctx.owner) : () => ctx
  const bridge = nativeViewBridge({
    scope: () => visible ? source() : null,
    select(runId, id) {
      if (ctx.busy) return false
      picks.push([runId, id])
      if (editor) editor.selected = id
      else ctx.selected = id
      bridge.refresh()
    },
    render(state) { phase = state },
    toast: text => alerts.push(text),
    post(path, body) {
      const req = Promise.withResolvers()
      sent.push({ path, body, ...req })
      return path === close ? Promise.resolve({}) : req.promise
    },
    later(fn, delay) {
      timers.set(++index, { fn, delay })
      return index
    },
    clear(key) { timers.delete(key) },
  })
  function advance(delay) {
    assert.equal(timers.size, 1)
    const [key, timer] = timers.entries().next().value
    assert.equal(timer.delay, delay)
    timers.delete(key)
    timer.fn()
  }
  async function start() {
    bridge.toggle()
    assert.equal(phase, 'opening')
    sent.at(-1).resolve({ view: 'window', protocol: 2 })
    await flush()
    assert.equal(phase, 'active')
  }
  return { ctx, bridge, start, advance, phase: () => phase, sent, picks, alerts, timers,
    hide() { visible = false; bridge.refresh() } }
}

test('native Studio is opt-in, sends identifiers only and never echoes a native pick', async () => {
  const { ctx, bridge, phase, start, advance, sent, picks, timers } = fixture()
  bridge.refresh()
  assert.equal(phase(), 'idle')
  assert.deepEqual(sent, [])
  await start()
  const body = { owner: 'tab', runId: 'one', selected: 'code', protocol: 2 }
  assert.deepEqual(sent[0].body, body)
  advance(350)
  assert.deepEqual(sent.at(-1).body, { ...body, view: 'window', change: false })
  bridge.refresh()
  bridge.refresh()
  assert.equal(sent.length, 2)
  sent.at(-1).resolve({ selected: 'review', revision: 1 })
  await flush()
  assert.deepEqual(picks, [['one', 'review']])
  advance(350)
  assert.deepEqual(sent.at(-1).body, { ...body, selected: 'review', view: 'window', change: false })
  sent.at(-1).resolve({ selected: 'code', revision: 0 })
  await flush()
  assert.equal(ctx.selected, 'review')
  ctx.selected = 'approval'
  bridge.refresh()
  advance(350)
  assert.deepEqual(sent.at(-1).body, { ...body, selected: 'approval', view: 'window', change: true })
  sent.at(-1).resolve({ selected: 'approval', revision: 2 })
  await flush()
  bridge.toggle()
  assert.equal(phase(), 'idle')
  assert.deepEqual(sent.map(r => r.path), [open, sync, sync, sync, close])
  assert.deepEqual(sent.at(-1).body, { owner: 'tab', view: 'window' })
  assert.equal(timers.size, 0)
})

test('an open editor retries the pending native selection after a dialog closes', async () => {
  const { ctx, start, advance, sent, picks, bridge } = fixture()
  await start()
  ctx.busy = true
  for (const busy of [true,false]) {
    ctx.busy = busy
    advance(350)
    assert.equal(sent.at(-1).body.change,false)
    sent.at(-1).resolve({selected:'review', revision:2})
    await flush()
    assert.equal(ctx.selected,busy ? 'code' : 'review')
  }
  assert.deepEqual(picks,[['one','review']])
  bridge.stop()
})

test('selection changed during open or sync wins over the response without overlapping polls', async () => {
  const { ctx, bridge, sent, advance, picks, hide } = fixture()
  bridge.toggle()
  ctx.selected = 'review'
  bridge.refresh()
  sent[0].resolve({ view: 'window', protocol: 2 })
  await flush()
  advance(350)
  assert.equal(sent[1].body.change, true)
  assert.equal(sent[1].body.selected, 'review')
  ctx.selected = 'code'
  bridge.refresh()
  sent[1].resolve({ selected: 'approval', revision: 1 })
  await flush()
  assert.deepEqual(picks, [])
  advance(350)
  assert.equal(sent[2].body.change, true)
  assert.equal(sent[2].body.selected, 'code')
  hide()
  sent[2].resolve({ selected: 'review', revision: 2 })
  await flush()
  assert.deepEqual(picks, [])
  assert.deepEqual(sent.map(r => r.path), [open, sync, sync, close])
})

test('history cannot open or follow a live native view and returning to live is opt-in', async () => {
  const { ctx, bridge, start, phase, sent, timers } = fixture()
  delete ctx.run.input.graph // A team without a canvas can still follow role IDs.
  ctx.history = true
  bridge.toggle()
  assert.equal(phase(), 'history')
  assert.equal(sent.length, 0)
  ctx.history = false
  await start()
  ctx.history = true
  bridge.refresh()
  ctx.history = false
  bridge.refresh()
  assert.equal(phase(), 'idle')
  assert.equal(timers.size, 0)
  assert.deepEqual(sent.map(r => r.path), [open, close])
})

test('run/owner switch cannot adopt a late launch, or close the next tab view', async () => {
  const { ctx, bridge, start, phase, sent } = fixture()
  bridge.toggle()
  ctx.run = { ...ctx.run, id: 'two' }
  bridge.refresh()
  ctx.owner = 'new'
  await start()
  sent[0].resolve({ view: 'orphan', protocol: 2 })
  await flush()
  assert.deepEqual(sent.at(-1).body, { owner: 'tab', view: 'orphan' })
  assert.equal(phase(), 'active')
  bridge.stop()
  assert.deepEqual(sent.at(-1).body, { owner: 'new', view: 'window' })
})

test('a close click racing a run switch cannot open a window on the next run', async () => {
  const { ctx, bridge, start, sent, timers, phase } = fixture()
  await start()
  ctx.run = { ...ctx.run, id: 'two' }
  bridge.toggle()
  assert.equal(phase(), 'idle')
  assert.deepEqual(sent.map(r => r.path), [open, close])
  assert.equal(timers.size, 0)
})

test('a native launch requires a team and is suppressed outside Studio', () => {
  const { ctx, bridge, phase, hide, sent } = fixture()
  ctx.run = { id: 'single', input: {} }
  bridge.toggle()
  assert.equal(phase(), 'hidden')
  hide()
  ctx.run.team = { roles: { review: {} } }
  bridge.toggle()
  assert.equal(phase(), 'hidden')
  assert.equal(sent.length, 0)
})

test('launch failure, unsupported protocol and expired view stop polling without automatic retry', async () => {
  for (const reason of ['NATIVE_VIEW_UNAVAILABLE', 'NATIVE_VIEW_DENIED', 'NATIVE_VIEW_PROTOCOL', 'NATIVE_VIEW_EXPIRED']) {
    const { bridge, start, advance, phase, sent, alerts, timers } = fixture()
    if (reason === 'NATIVE_VIEW_EXPIRED') {
      await start()
      advance(350)
      sent.at(-1).reject(Error(reason))
    } else {
      bridge.toggle()
      if (reason === 'NATIVE_VIEW_PROTOCOL') sent[0].resolve({ view: 'window', protocol: 1 })
      else sent[0].reject(Error(reason))
    }
    await flush()
    assert.equal(phase(), 'idle')
    assert.equal(timers.size, 0)
    assert.equal(alerts.length, 1)
    assert.match(alerts[0], /네이티브/)
    assert.equal(sent.filter(r => r.path === open).length, 1)
  }
})

test('a timed out native request closes once and any late reply cannot mutate Studio', async () => {
  for (const during of [open, sync]) {
    const { bridge, start, advance, sent, picks, timers, alerts } = fixture()
    if (during === open) bridge.toggle()
    else { await start(); advance(350) }
    const outstanding = sent.at(-1)
    advance(8000)
    assert.equal(timers.size, 0)
    outstanding.resolve({ view: 'window', protocol: 2, selected: 'review', revision: 2 })
    await flush()
    assert.equal(sent.filter(r => r.path === close).length, 1)
    assert.match(alerts[0], /응답하지/)
    assert.deepEqual(picks, [])
    assert.equal(timers.size, 0)
  }
})

test('only current graph nodes and team role IDs can be selected', async () => {
  const { ctx, start, advance, sent, picks, alerts, timers } = fixture()
  ctx.selected = 'unlisted'
  await start()
  assert.equal(sent[0].body.selected, '')
  advance(350)
  sent[1].resolve({ selected: '__proto__', revision: 1 })
  await flush()
  assert.deepEqual(picks, [])
  assert.match(alerts[0], /연결 형식/)
  assert.equal(timers.size, 0)
})

function editorState() {
  const graph = {
    name: 'private workspace',
    nodes: [{ id: 'input', config: { prompt: 'private prompt' } }, { id: 'writer' }, { id: 'review' }],
  }
  return {
    graph, record: { id: 'saved', version: 8, graph: structuredClone(graph) },
    selected: 'input', run: null, dirty: false,
  }
}

test('saved canvas uses the actual stored version with no graph, provider or run data on the wire', async () => {
  const editor = editorState()
  const { bridge, start, advance, sent, picks, hide } = fixture(editor)
  bridge.refresh()
  assert.deepEqual(sent, [])
  await start()
  const source = { owner: 'tab', flowId: 'saved', version: 8, protocol: 2 }
  assert.deepEqual(sent[0].body, { ...source, selected: 'input' })
  editor.selected = 'writer'
  bridge.refresh()
  advance(350)
  assert.deepEqual(sent[1].body, { ...source, view: 'window', selected: 'writer', change: true })
  sent[1].resolve({ selected: 'writer', revision: 1 })
  await flush()
  advance(350)
  assert.equal(sent[2].body.change, false)
  sent[2].resolve({ selected: 'review', revision: 2 })
  await flush()
  assert.deepEqual(picks, [['saved', 'review']])
  assert.equal(editor.selected, 'review')
  advance(350)
  assert.deepEqual(sent[3].body, { ...source, view: 'window', selected: 'review', change: false })
  hide()
  assert.deepEqual(sent.map(r => r.path), [open, sync, sync, sync, close])
  assert.deepEqual(sent.at(-1).body, { owner: 'tab', view: 'window' })
})

test('dirty drafts, runs, empty graphs and materialized forks cannot become saved native graphs', () => {
  for (const patch of [
    { dirty: true }, { run: { id: 'live' } }, { graph: { nodes: [] } },
    { graph: { nodes: [{ id: 'other' }] } }, { record: null },
    { record: { ...editorState().record, version: 0 } },
  ]) {
    const { bridge, phase, sent } = fixture({ ...editorState(), ...patch })
    bridge.toggle()
    assert.equal(phase(), 'hidden')
    assert.deepEqual(sent, [])
  }
})

test('changing version, record, graph identity, dirty state or run releases a saved view and discards late replies', async () => {
  for (const switchEditor of [
    s => { s.record = { ...s.record, version: 9 } },
    s => { s.record = { ...s.record, id: 'other' } },
    s => { s.graph = { ...s.graph, name: 'changed' } },
    s => { s.dirty = true },
    s => { s.run = { id: 'live' } },
  ]) {
    const editor = editorState()
    const { start, advance, sent, timers, picks, bridge } = fixture(editor)
    await start()
    advance(350)
    switchEditor(editor)
    bridge.refresh()
    sent[1].resolve({ selected: 'writer', revision: 3 })
    await flush()
    assert.equal(timers.size, 0)
    assert.deepEqual(picks, [])
    assert.deepEqual(sent.map(r => r.path), [open, sync, close])
  }
})

test('ambiguous live and saved identities never open a native view', () => {
  const { ctx, bridge, sent, phase } = fixture()
  Object.assign(ctx, { flowId: 'saved', version: 8 })
  bridge.toggle()
  assert.equal(phase(), 'hidden')
  assert.deepEqual(sent, [])
})

test('a completed run, automation or edit lease cannot advertise the live native control', () => {
  const run = { id: 'live', attemptId: 'one', state: 'running', team: { roles: { writer: {} } }, input: {} }
  assert.equal(nativeLiveEligible(run), true)
  for (const patch of [
    { collected: true }, { supersededBy: 'next' }, { state: 'applied' }, { state: 'cancelling' },
    { editLease: { status: 'editing' } }, { sessionState: 'closed' },
    { input: { localInference: true } }, { input: { automation: {} } },
  ]) assert.equal(nativeLiveEligible({ ...run, ...patch }), false)
})

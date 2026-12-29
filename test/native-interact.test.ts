// Exercise the native action menu against an actual canvas and its operator gate.
// Only the provider boundary is simulated. No credentials, browser or TTY are used.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { Engine } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'
import { preview } from '../daemon/workspace.ts'
import { launchCanvas, planCanvas } from '../daemon/flow-plan.ts'
import { capture, control } from '../daemon/native-interact.ts'
import { formFrame } from '../daemon/native-panel.ts'
import type { NativeTerminal } from '../daemon/native-terminal.ts'
import type { ProviderRequest } from '../daemon/provider-types.ts'
import { flowInput } from '../shared/flow.ts'
import { template } from '../web/graph.js'

const original = 'export const double = x => x\n'
const updated = 'export const double = x => 2 * x\n'
const note = 'Operator instruction for the writer only.'

async function fixture(t: TestContext, mode: 'automatic' | 'question' | 'handoff' | 'single' = 'automatic') {
  const root = await mkdtemp(join(import.meta.dirname, 'm3-interact-'))
  const [home, dir, registry] = ['state', 'work', 'locks'].map(key => join(root, key))
  for (const folder of [home, dir, registry]) await mkdir(folder)
  const file = join(dir, 'double.mjs')
  await writeFile(file, original)
  await writeFile(join(dir, 'double.test.mjs'), [
    "import {double} from './double.mjs'",
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "test('double',()=>assert.equal(double(3),6))",
    '',
  ].join('\n'))
  const store = new Store(home)
  const hold = Promise.withResolvers<void>()
  const calls: ProviderRequest[] = []
  const engine = new Engine(store, home, async req => {
    calls.push(req)
    if (mode === 'single') await hold.promise
    if (req.task === 'plan') {
      await hold.promise
      return { edits: [], summary: 'Multiply by two.' }
    }
    if (req.task === 'review') return {
      edits: [], summary: 'Implementation and test checked.', verdict: 'approved', findings: [],
      targetHash: req.targetHash, reviewedPaths: req.files.map(f => f.path),
    }
    if (mode === 'handoff' && calls.length === 2) {
      req.signal.throwIfAborted()
      await new Promise<void>(resolve => req.signal.addEventListener('abort', () => resolve(), { once: true }))
      req.signal.throwIfAborted()
    }
    if (mode === 'question' && calls.length === 2)
      return { edits: [], summary: 'Clarification', question: 'Which operation?' }
    return { summary: 'Double', edits: [{ path: 'double.mjs', content: updated }] }
  }, registry)
  t.after(async () => {
    hold.resolve()
    await engine.stop()
    engine.close()
    store.close()
    assert.equal(dirname(root), import.meta.dirname)
    await rm(root, { recursive: true, force: true })
  })
  async function start() {
    const files = ['double.mjs'], tests = ['double.test.mjs'], goal = 'Double each input.'
    if (mode === 'single') {
      const { baseHash } = await preview({ dir, files: [...files, ...tests], base: 'current' })
      const r = store.create(randomUUID(), {
        dir, files, tests, goal, base: 'current', recipe: 'single', scope: 'applicable',
        allowSend: true, expectedHash: baseHash,
      })
      engine.start(r)
      return r.id
    }
    const graph = template('plan-and-code', { dir, files, tests, goal })
    const body = flowInput.parse({ graph })
    const plan = await planCanvas(engine, body)
    return launchCanvas(engine, randomUUID(), { ...body, allowSend: true, planHash: plan.summary.planHash }, plan).id
  }
  const id = await start()
  const current = () => store.get(id)
  const terminal = { sessions: () => [] } as unknown as NativeTerminal
  const snapshot = (role = 'fix') => capture(engine, current(), role, terminal)
  const click = (action: string, text = '', target = snapshot()) => control(engine, target, action, { text })
  async function menu(action: string, required: string, role = 'fix') {
    const p = await click(action, '', snapshot(role))
    assert.ok(p)
    assert.ok(formFrame(1, p).startsWith('FORM\t'))
    assert.ok(p.actions.some(a => a.id === required), required + ' missing in ' + p.actions.map(a => a.id))
    return p
  }
  const wait = (predicate: () => unknown) => t.waitFor(() => {
    const r = current()
    assert.ok(predicate(), r.phase + ' ' + r.reason + ' ' + JSON.stringify(r.team?.roles))
  }, { timeout: 12000, interval: 25 })
  await wait(() => calls.length === 1)
  return { root, calls, hold, menu, snapshot, click, wait, current, disk: () => readFile(file, 'utf8') }
}

test('M3 single job offers resume only after the running request reaches the pause gate', async t => {
  const f = await fixture(t, 'single')
  await f.menu('control', 'op.pause')
  await f.click('op.pause')
  const pending = await f.menu('control', 'op.stop')
  assert.equal(f.current().phase, 'pausing')
  assert.ok(!pending.actions.some(a => a.id === 'op.pause' || a.id === 'op.resume'))
  f.hold.resolve()
  await f.wait(() => f.current().state === 'paused')
  await f.menu('control', 'op.resume')
  await f.click('op.resume')
  await f.wait(() => f.current().state === 'waiting_tool_approval')
  assert.equal(await f.disk(), original)
})

test('M3 control pauses real canvas dispatch, scopes a note and gates local checks before code approval', async t => {
  const f = await fixture(t)
  await f.menu('control', 'op.pause')
  const stale = f.snapshot()
  await f.click('op.pause')
  await assert.rejects(f.click('op.resume', '', stale), /STALE_LIVE_CONTROL/)
  await f.menu('op.role', 'op.arm')
  await f.click('op.arm')
  assert.ok(f.snapshot().live?.console.armed.includes('fix'))
  await f.click('op.arm')
  assert.ok(!f.snapshot().live?.console.armed.includes('fix'))
  await f.menu('op.role', 'op.note')
  await f.click('op.note', 'Discard this message.')
  await f.menu('op.role', 'op.clear')
  await f.click('op.clear')
  await f.click('op.note', note)
  f.hold.resolve()
  await f.wait(() => f.snapshot().live?.waiting.includes('fix'))
  assert.equal(f.calls.length, 1)
  await f.menu('control', 'op.resume')
  await f.click('op.resume')
  await f.wait(() => f.current().state === 'waiting_tool_approval')
  await f.menu('control', 'op.permission')
  const permission = await f.menu('op.permission', 'op.allow')
  assert.ok(permission.actions.find(a => a.id === 'op.allow')?.confirm)
  const long = f.snapshot()
  long.r.tool!.reviewPatch = '검토😀'.repeat(36_000) + '\u202Eend'
  let page = await f.click('op.permission', '', long)
  assert.ok(page && !page.actions.some(b => b.id === 'op.allow'))
  await assert.rejects(f.click('op.allow', '', long), /NATIVE_FORM_EXPIRED/)
  for(let i=0;i<12 && page?.actions.some(b=>b.id==='op.next');i++){
    assert.ok(formFrame(i+1,page))
    page=await f.click('op.next','',long)
  }
  assert.ok(page && page.actions.some(b=>b.id==='op.allow'))
  assert.match(page.text,/\\u202eend$/)
  const request = f.snapshot()
  await f.click('op.allow')
  await assert.rejects(f.click('op.allow', '', request), /STALE_DECISION/)
  await f.wait(() => f.current().state === 'waiting_approval')
  assert.ok(f.calls.find(c => !c.task)?.instruction.includes(note))
  assert.ok(!f.calls.some(c => c.instruction.includes('Discard this message.')))
  assert.ok(!f.calls.find(c => c.task === 'review')?.instruction.includes(note))
  assert.equal(await f.disk(), original)
})

test('M3 operator cancellation releases paused canvas without a queued model call', async t => {
  const f = await fixture(t)
  await f.click('op.pause')
  f.hold.resolve()
  await f.wait(() => f.snapshot().live?.waiting.includes('fix'))
  const p = await f.menu('control', 'op.stop')
  assert.ok(p.actions.find(a => a.id === 'op.stop')?.confirm)
  await f.click('op.stop')
  await f.wait(() => !f.snapshot().live)
  assert.equal(f.current().state, 'cancelled')
  assert.equal(f.calls.length, 1)
  assert.equal(await f.disk(), original)
})

test('M3 question targets the selected role and cannot be answered twice', async t => {
  const f = await fixture(t, 'question')
  f.hold.resolve()
  await f.wait(() => f.snapshot().live?.questions.some(q => q.role === 'fix'))
  await f.menu('control', 'op.question')
  const question = await f.menu('op.question', 'op.answer')
  assert.match(question.text, /Which operation/)
  const stale = f.snapshot()
  await f.click('op.answer', 'Multiplication by two.')
  await assert.rejects(f.click('op.answer', 'Duplicate', stale))
  await f.wait(() => f.calls.length >= 3)
  assert.ok(f.calls[2].instruction.includes('Multiplication by two.'))
  assert.equal(await f.disk(), original)
})

test('M3 manual handoff cancels one call and collects only the isolated edit for checking', async t => {
  const f = await fixture(t, 'handoff')
  f.hold.resolve()
  await f.wait(() => f.calls.length === 2)
  await f.menu('op.role', 'op.edit')
  const prior = f.snapshot()
  await f.click('op.edit')
  await f.wait(() => f.snapshot().turn?.editPath)
  const folder = f.snapshot().turn!.editPath!
  assert.ok(folder.startsWith(f.root + sep))
  assert.ok(f.calls[1].signal.aborted)
  assert.notEqual(prior.turn?.call, f.snapshot().turn?.call)
  await assert.rejects(f.click('op.edit', '', prior))
  const view = await f.menu('op.role', 'op.collect')
  assert.ok(view.text.includes(folder))
  await assert.rejects(f.click('op.collect'), /NO_CHANGES/)
  await writeFile(join(folder, 'double.mjs'), updated)
  await f.click('op.collect')
  await f.wait(() => f.current().state === 'waiting_tool_approval')
  assert.equal(f.calls.length, 2)
  assert.equal(await f.disk(), original)
})

test('M3 reissue replaces just the active call and waits for a workflow CLI attachment', async t => {
  const f = await fixture(t, 'handoff')
  f.hold.resolve()
  await f.wait(() => f.calls.length === 2)
  const before = f.snapshot()
  const role = await f.menu('op.role', 'op.restart')
  assert.ok(role.actions.find(a => a.id === 'op.restart')?.confirm)
  await f.click('op.restart', 'Include the zero case.')
  await f.wait(() => f.snapshot().turn?.interactive)
  assert.notEqual(before.turn?.call, f.snapshot().turn?.call)
  assert.ok(f.calls[1].signal.aborted)
  await assert.rejects(f.click('op.restart', 'Outdated', before))
  await f.click('op.stop')
  await f.wait(() => !f.snapshot().live)
  assert.equal(f.calls.length, 2)
  assert.equal(await f.disk(), original)
})

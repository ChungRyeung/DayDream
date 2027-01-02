import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { matches, permitted, pairingToken, payload, notificationChanges, notificationView, notices } from '../mobile/state.js'
import * as ui from '../mobile/view.js'

const asset = (file) => readFileSync(new URL('../mobile/' + file, import.meta.url), 'utf8')
const origin = 'https://phone.test'
test('combined inbox deduplicates linked runs while bot totals stay intact', () => {
  const s={runs:[r],bots:[{id:'agent',name:'Crew',pending:1,inboxPending:0,active:0}]}
  assert.doesNotMatch(ui.home(s),/data-bot="agent"/)
  assert.match(ui.bots(s),/1건 응답 필요/)
  assert.equal(notificationView(s).bots[0].pending,0)
  s.bots[0].pending=2
  s.bots[0].inboxPending=1
  assert.match(ui.home(s),/1건 응답 필요/)
  assert.match(ui.bots(s),/2건 응답 필요/)
})
const attack = '<script>alert("private")</script>'
const patch = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -5,1 +7,1 @@\n-old\n+' + attack + '\n'
const r = {
  id: 'run',
  state: 'waiting_approval',
  cursor: 'current',
  stateVersion: 7,
  generation: 3,
  review: { reviewHash: 'exact', generation: 3, expiresAt: new Date(Date.now() + 60000).toISOString() },
  title: attack,
  project: attack,
  needsResponse: true,
  patch,
  check: { status: 'passed' },
  roles: [
    {
      id: 'code',
      attemptId: 'a1',
      patchHash: 'binding',
      provider: 'ollama',
      model: 'm',
      question: attack,
      questionId: 'q1',
      patch,
    },
  ],
  candidates: [
    {
      id: 'A',
      state: 'ready',
      patch,
      check: {
        status: 'passed',
        base: [{ status: 'passed', id: attack }],
        candidate: [{ status: 'failed', id: 'f', cause: attack }],
      },
    },
  ],
  profiles: [{ id: 'local', provider: 'ollama', model: 'm' }],
  allowedActions: ['approve', 'reject', 'retry', 'comment'],
}
const flow = {
  id: 'workflow',
  name: attack,
  version: 4,
  models: ['Ollama'],
  questions: [{ id: 'Q', question: attack, choices: [attack] }],
}
const current = { runs: [r], flows: [flow], cursor: 'global' }
const session = { device: { id: 'device', expiresAt: new Date(Date.now() + 60000).toISOString() } }
const state = { snapshot: current, session, online: true, runId: r.id, detail: r, flow }
test('required hook decisions stay on PC even if stale tool permissions were supplied',()=>{
  const hook={...r,state:'waiting_hook_approval',tool:{sensitive:false},
    canDisable:false,canTrust:false,allowedActions:['cancel','hook_decision','decide','approve']}
  const s={...state,detail:hook,snapshot:{...current,runs:[hook]}}
  assert.match(ui.detail(hook),/필수 훅/)
  assert.match(ui.actions(hook),/data-act="cancel"/)
  assert.doesNotMatch(ui.actions(hook),/hook_decision|decide|approve|allow_once|disable|trust/)
  assert.ok(permitted(s,'cancel'))
  for(const action of ['hook_decision','decide','approve'])assert.equal(permitted(s,action),false)
})

test('mobile QR is scoped to the paired origin and removed before JavaScript modules load', () => {
  const token = '4'.repeat(43),
    hash = '#pair=' + token
  assert.equal(pairingToken(origin + '/' + hash, origin), token)
  assert.equal(pairingToken('https://elsewhere.test/' + hash, origin), undefined)
  assert.equal(pairingToken(origin + '/?pair=' + token, origin), undefined)
  const events = []
  runInNewContext(asset('boot.js'), {
    URLSearchParams,
    location: { hash },
    history: { replaceState: (_s, _t, url) => events.push(url) },
    document: { addEventListener: (event) => events.push(event) },
  })
  assert.deepEqual(events, ['/', 'DOMContentLoaded'])
  assert.doesNotMatch(ui.welcome('', true, { code: '031234', claimToken: token }), new RegExp(token))
})

test('mobile actions remain locked offline, during writes and when either authority cursor changes', () => {
  assert.equal(permitted(state, 'approve'), true)
  for (const change of [
    { session: undefined },
    { online: false },
    { pending: 'key' },
    { snapshot: { ...current, cursor: '' } },
    { snapshot: { ...current, runs: [] } },
    { snapshot: { ...current, runs: [{ ...r, allowedActions: [] }] } },
    { detail: { ...r, cursor: 'before' } },
    { detail: { ...r, generation: 2 } },
    { detail: { ...r, stateVersion: 6 } },
    { detail: { ...r, state: 'applied' } },
  ])
    assert.equal(permitted({ ...state, ...change }, 'approve'), false)
  assert.equal(matches({ ...r, cursor: undefined }, { ...r, cursor: undefined }), false)
  assert.equal(permitted(state, 'run'), true)
  assert.equal(permitted({ ...state, flow: { ...flow, version: 5 } }, 'run'), false)
  assert.equal(permitted(state, 'handoff'), false)
  assert.doesNotMatch(ui.offline(Date.now()), /data-act|data-run|<form/)
})

test('phone decisions expire without a new snapshot and reject missing authority', () => {
  const past = new Date(0).toISOString()
  const future = session.device.expiresAt
  for (const expiresAt of [past, undefined, 'invalid']) {
    assert.equal(permitted({ ...state, session: { device: { expiresAt } } }, 'run'), false)
    assert.equal(permitted({ ...state, detail: { ...r, review: { ...r.review, expiresAt } } }, 'approve'), false)
  }
  for (const [end, active] of [[past, false], [future, true]]) {
    const detail = {
      ...r, tool: { expiresAt: end }, rejection: { deadline: end }, questionExpiresAt: end,
      roles: [{ questionId: 'q1', questionExpiresAt: end }], human: [{ expiresAt: end }],
      allowedActions: ['decide', 'withdraw', 'answer', 'retry', 'human', 'cancel'],
    }
    const s = { ...state, detail, snapshot: { ...current, runs: [detail] } }
    for (const action of ['decide', 'withdraw', 'answer']) assert.equal(permitted(s, action), active)
    assert.equal(permitted(s, 'retry', detail.roles[0]), active)
    assert.equal(permitted(s, 'human', detail.human[0]), active)
    assert.equal(permitted(s, 'cancel'), true)
  }
})

test('mobile execution, retries and bot actions describe their local model boundary', () => {
  for (const html of [ui.flows(current), ui.bots({ bots: [] }), ui.sheet('retry', r, r.roles[0])]) {
    assert.match(html, /로컬 모델/)
  }
  const restricted = {
    ...r,
    allowedActions: ['cancel'],
    tool: { sensitive: false },
    pcOnly: ['PC에서만 진행하세요.'],
  }
  assert.doesNotMatch(ui.actions(restricted), /allow_once|data-act="retry"/)
  assert.match(ui.actions(restricted), /data-act="cancel"/)
  assert.match(ui.detail(restricted), /PC에서만 진행하세요./)
})

test('mobile command envelopes bind the selected review, published version and answer identifiers', () => {
  const form = new URLSearchParams(
    'postTest=on&acceptExisting=X&q0=response&profile=local&memo=reply&extra=drop',
  )
  assert.deepEqual(payload('run', null, form, flow), {
    id: flow.id,
    version: 4,
    allowSend: true,
    answers: { Q: 'response' },
  })
  assert.deepEqual(payload('approve', r, form), {
    cursor: r.cursor,
    stateVersion: 7,
    generation: 3,
    reviewHash: 'exact',
    postTest: true,
  })
  // Retry starts with a preview. Form fields must not grant permission or supply the plan ticket.
  form.set('allowSend', 'true')
  form.set('ticket', 'forged')
  const draft = payload('retry', r, form, r.roles[0])
  assert.deepEqual(draft, {
    cursor: r.cursor,
    stateVersion: 7,
    role: 'code',
    profile: 'local',
    memo: 'reply',
    answerId: 'q1',
  })
  const plan = {
    ticket: 'private-ticket', expires: Date.now() + 60_000, role: 'code',
    roles: [{ id: 'code', provider: 'ollama', model: 'm', files: ['a.js'], skills: 0, hooks: 0, memories: 0 }],
    calls: 1, maxCalls: 3, timeoutSec: 60, approval: true, comments: [],
  }
  const preview = ui.sheet('retry', r, r.roles[0], { draft, plan })
  assert.match(preview, /a\.js/)
  assert.match(preview, /reply/)
  assert.match(preview, /type="checkbox" name="consent" required/)
  assert.doesNotMatch(preview, /checked|private-ticket|forged/)
  assert.throws(() => payload('retry', r, new URLSearchParams('profile=local'), r.roles[0]))
  assert.throws(() => payload('handoff', r, form))
  const line = { role: r.roles[0], path: 'a.js', side: 'new', line: 7 }
  assert.deepEqual(payload('comment', r, new URLSearchParams('text=note'), line), {
    cursor: r.cursor,
    stateVersion: 7,
    role: 'code',
    attemptId: 'a1',
    patchHash: 'binding',
    text: 'note',
    path: 'a.js',
    side: 'new',
    line: 7,
  })
})

test('all remote text is escaped, and code review displays failure counts and line references', () => {
  for (const html of [
    ui.home(current),
    ui.flows(current),
    ui.detail(r),
    ui.sheet('run', r, flow),
    ui.sheet('approve', r),
    ui.sheet('retry', r, r.roles[0]),
    ui.sheet('prepare', r, r.candidates[0]),
  ]) {
    assert.doesNotMatch(html, /<script|undefined|NaN/)
    assert.match(html, /&lt;script&gt;/)
  }
  const detail = ui.detail(r)
  assert.match(detail, /1\/1 통과/)
  assert.match(detail, /0\/1 통과/)
  assert.match(detail, /data-side="old" data-line="5" data-path="a.js"/)
  assert.match(detail, /data-side="new" data-line="7" data-path="a.js"/)
  assert.match(ui.sheet('retry', r, r.roles[0]), /value="local" selected>Ollama · m/)
  assert.match(ui.actions(r), /data-act="approve"/)
  assert.doesNotMatch(ui.actions({ ...r, patch: undefined }), /data-act="approve"/)
  assert.doesNotMatch(ui.actions({ ...r, generation: 4 }), /data-act="approve"/)
  const tool = ui.actions({ ...r, allowedActions: ['decide'], tool: { sensitive: true } })
  assert.match(tool, /data-index="deny"/)
  assert.doesNotMatch(tool, /allow_once/)
})

test('recovery displays confirmed files and manually changed conflicts but cannot clear a lock', () => {
  const safe = { matches: true, restorable: true, current: '교체 확인' }
  const receipt = {
    id: 'r',
    version: 9,
    observation: 'observed',
    locked: true,
    actual: [
      { ...safe, path: 'index.ts' },
      { ...safe, path: 'test.ts' },
      { path: 'rss.ts', matches: false, restorable: false, current: '직접 변경 또는 확인 불가' },
    ],
  }
  const run = { ...r, allowedActions: ['recover'], receipt }
  const html = ui.sheet('recover', run)
  assert.match(html, /복원 가능 2개/)
  assert.match(html, /rss.ts.*보존.*잠금을 유지/)
  assert.match(html, /직접 변경 또는 확인 불가/)
  assert.doesNotMatch(html, /confirm-kept|잠금 해제/)
  assert.deepEqual(payload('recover', run, new URLSearchParams('confirm-kept=yes')), {
    cursor: r.cursor,
    stateVersion: 7,
    version: 9,
    observation: 'observed',
  })
  assert.equal(ui.actions({ ...run, receipt: { ...receipt, actual: [receipt.actual.at(-1)] } }), '')
})

test('notifications are opt-in generic categories, deduplicated on reconnect and permission change', () => {
  const empty = { runs: [] }
  assert.deepEqual(notificationChanges(undefined, current), [])
  assert.deepEqual(notificationChanges(current, current), [])
  assert.deepEqual(notificationChanges(current, empty), [])
  assert.deepEqual(notificationChanges(empty, { runs: [r, { ...r, id: 'another' }] }), ['waiting'])
  assert.deepEqual(notificationChanges(current, { runs: [{ ...r, generation: 4 }] }), ['waiting'])
  assert.deepEqual(
    notificationChanges(current, { runs: [{ ...r, state: 'applied', needsResponse: false }] }),
    ['complete'],
  )
  assert.doesNotMatch(JSON.stringify(notices), /private|script|run|a\.js/)
})

test('V31 · same count replacement questions notify once, with a separate mobile preference', () => {
  const current = { runs: [], bots: [{ id: 'a', pending: 1, questions: ['first'] }] }
  const next = { runs: [], bots: [{ id: 'a', pending: 1, questions: ['second'] }] }
  assert.deepEqual(notificationChanges(current, next), ['question'])
  assert.deepEqual(notificationChanges(next, next), [])
  assert.deepEqual(notificationChanges(next, { runs: [], bots: [] }), [])
  const sheet = ui.settings(
    { name: 'Test', expiresAt: '2026-12-31T00:00:00Z' },
    Date.now(),
    ['question'],
    false,
  )
  assert.match(sheet, /name="question"[^>]*checked/)
  assert.doesNotMatch(sheet, /name="waiting"[^>]*checked/)
})

test('service worker precaches a fixed credential-free shell and leaves all API traffic alone', async () => {
  const handlers = {},
    files = []
  const cache = { addAll: (requests) => files.push(...requests), match: async (path) => path }
  runInNewContext(asset('sw.js'), {
    self: {
      location: { origin },
      skipWaiting: async () => {},
      addEventListener: (id, fn) => (handlers[id] = fn),
    },
    caches: { open: async () => cache },
    URL,
    Request: class {
      constructor(path, options) {
        Object.assign(this, { path }, options)
      }
    },
  })
  let installed
  handlers.install({ waitUntil: (promise) => (installed = promise) })
  await installed
  assert.ok(files.some((r) => r.path === '/'))
  for (const req of files) {
    assert.equal(req.credentials, 'omit')
    assert.equal(req.redirect, 'error')
    assert.match(
      req.path,
      /^\/(?:(boot|app|state|view|language)\.js|style\.css|manifest\.webmanifest|icon-(192|512)\.png)?$/,
    )
    asset(req.path.slice(1) || 'index.html')
  }
  const handles = (method, url) => {
    let intercepted = false
    handlers.fetch({
      request: { method, url },
      respondWith() {
        intercepted = true
      },
    })
    return intercepted
  }
  for (const path of [
    '/api/session',
    '/api/events',
    '/api/runs/r',
    '/api/pairing/claim',
    '/api/snapshot',
    '/?token=secret',
  ])
    assert.equal(handles('GET', origin + path), false)
  assert.equal(handles('GET', 'https://other.test/app.js'), false)
  assert.equal(handles('POST', origin + '/'), false)
  assert.equal(handles('GET', origin + '/app.js'), true)
})

test('V90 · completion waits for the actual post-test; interrupted and failed receipts need attention', () => {
  const snap = (postTest) => notificationView({ runs: [{ ...r, id: 'r-1', state: 'applied', needsResponse: false, postTest }] })
  const checking = snap('running')
  assert.doesNotMatch(JSON.stringify(checking), /private|patch|title|project/)
  assert.deepEqual(notificationChanges({ runs: [] }, checking), [])
  for (const state of ['failed', 'unverified', 'interrupted']) {
    const current = snap(state)
    assert.deepEqual(notificationChanges(checking, current), ['failed'])
    assert.deepEqual(notificationChanges(current, current), [])
  }
  assert.deepEqual(notificationChanges(checking, snap('passed')), ['complete'])
  const html = ui.detail({
    ...r,
    state: 'applied',
    receipt: { id: 'r', state: 'applied', actual: [], postTest: 'interrupted', postInput: 'changed' },
  })
  assert.match(html, /적용 후 검사 중단/)
  assert.match(html, /변경 감지/)
})

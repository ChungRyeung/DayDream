import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { Engine } from '../daemon/engine.ts'
import { compareChecks, readTap } from '../daemon/checks.ts'
import type { Run, Case } from '../shared/contracts.ts'

async function fixture(t: TestContext, mode: 'patch' | 'question' | 'wait' = 'patch') {
  const dir = await mkdtemp(join(tmpdir(), 'ac-flow-'))
  const home = join(dir, 'private')
  const project = join(dir, '작은 상점')
  await mkdir(home)
  await mkdir(project)
  const original = 'export function twice(n) { return n }\n'
  await writeFile(join(project, 'fn.mjs'), original)
  await writeFile(
    join(project, 'fn.test.mjs'),
    [
      "import { test } from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import {twice} from './fn.mjs'",
      "test('기본',()=>assert.equal(twice(0),0))",
      "test('두 배',()=>assert.equal(twice(3),6))",
    ].join('\n'),
  )
  let calls = 0
  const store = new Store(home)
  const engine = new Engine(store, home, async ({ files, signal, onSession }) => {
    calls++
    assert.deepEqual(files, [{ path: 'fn.mjs', content: original }])
    onSession('fake-session')
    if (mode === 'wait') await pause(30000, undefined, { signal })
    if (mode === 'question') return { edits: [], question: '어느 단위를 쓸까요?', summary: '' }
    return {
      edits: [{ path: 'fn.mjs', content: original.replace('return n', 'return n * 2') }],
      summary: '두 배로 변경',
    }
  })
  const app = createServer(engine, 'test-token', () => assert.fail('unexpected shutdown'))
  t.after(async () => {
    await engine.stop()
    await app.close()
    store.close()
    await rm(dir, { recursive: true, force: true })
  })
  const headers = { host: '127.0.0.1:8765', 'x-canvas': 'test-token' }
  const post = (url: string, payload: object, requestKey = randomUUID() as string) =>
    app.inject({
      url: '/api' + url,
      method: 'POST',
      headers: { ...headers, 'idempotency-key': requestKey },
      payload,
    })
  const get = (url: string) => app.inject({ method: 'GET', url: '/api' + url, headers })
  const input = { dir: project, files: ['fn.mjs'], tests: ['fn.test.mjs'], base: 'current' }
  const info = await post('/preview', input)
  assert.equal(info.statusCode, 200, info.body)
  const body = {
    ...input,
    recipe: 'single',
    goal: '두 배로 고쳐줘',
    scope: 'proposal_only',
    allowSend: true,
    expectedHash: info.json().baseHash,
  }
  const wait = async (id: string, phase: string) => {
    for (let i = 0; i < 300; i++) {
      const run = store.get(id)
      if (run.phase === phase) return run
      if (['failed', 'unknown'].includes(run.state)) assert.fail(String(run.reason))
      await pause(30)
    }
    assert.fail(JSON.stringify(store.get(id)))
  }
  return { app, get, post, body, wait, store, calls: () => calls, headers, dir, original }
}
test('P1-7, V42: boundary comes before token, no apply / GC / unknown fields', async (t) => {
  const { app, body, post, store, headers } = await fixture(t)
  for (const [status, extra] of [
    [403, { host: 'outside.invalid' }],
    [403, { origin: 'null' }],
    [403, { 'sec-fetch-site': 'cross-site' }],
    [403, { 'content-type': 'text/plain' }],
    [401, { 'x-canvas': 'expired' }],
  ] as const) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/runs',
      headers: { ...headers, 'content-type': 'application/json', ...extra },
      payload: JSON.stringify(body),
    })
    assert.equal(res.statusCode, status, res.body)
  }
  const noToken = await app.inject({ method: 'GET', url: '/api/health', headers: { host: headers.host } })
  assert.equal(noToken.statusCode, 401)
  assert.equal((await post('/runs', { ...body, scope: 'applicable', tests: [] })).statusCode, 400)
  assert.equal((await post('/runs', { ...body, apply: true })).statusCode, 400)
  for (const action of ['undo', 'recover', 'approve', 'gc']) {
    assert.equal((await post('/runs/' + randomUUID() + '/' + action, {})).statusCode, 403)
  }
  assert.equal(store.list().length, 0)
})
test('V89: replay after lost response, immutable decision, two real node:test slots and export', async (t) => {
  const { post, body, get, calls, wait, dir, original } = await fixture(t)
  const key = randomUUID()
  await post('/runs', body, key)
  const first = (await get('/requests/' + key)).json().run as Run
  assert.equal((await post('/runs', body, key)).json().id, first.id)
  assert.equal((await post('/runs', { ...body, goal: '다른 지시' }, key)).statusCode, 409)
  const r = await wait(first.id, 'check_permission')
  const diff = (await get('/runs/' + r.id + '/diff')).json().patch
  assert.match(diff, /^\+.*return n \* 2/m)
  assert.equal(calls(), 1)
  const url = '/tool-requests/' + r.tool!.id + '/decision'
  const permit = { stateVersion: r.stateVersion, fingerprint: r.tool!.fingerprint, decision: 'allow_once' }
  assert.equal((await post(url, { ...permit, fingerprint: '0'.repeat(64) })).statusCode, 409)
  assert.equal((await post(url, permit)).statusCode, 200)
  assert.equal((await post(url, permit)).statusCode, 409)
  const ready = await wait(r.id, 'complete')
  assert.equal(ready.state, 'proposal_ready')
  assert.equal(
    (await post('/runs/' + r.id + '/prepare', { stateVersion: ready.stateVersion, full: false })).statusCode,
    403,
  )
  assert.equal(
    (
      await post('/runs/' + r.id + '/apply', {
        stateVersion: ready.stateVersion,
        reviewHash: 'a'.repeat(64),
        generation: 1,
        postTest: false,
      })
    ).statusCode,
    403,
  )
  assert.equal(ready.check.status, 'passed', JSON.stringify(ready.check))
  assert.deepEqual(ready.check.fixed, ['두 배'])
  assert.equal(ready.original, 'unchanged')
  assert.equal(await readFile(join(body.dir, 'fn.mjs'), 'utf8'), original)
  const out = {
    kind: 'patch',
    destination: join(dir, 'fix.patch'),
    patchHash: ready.patchHash,
    stateVersion: ready.stateVersion,
  }
  const exportId = randomUUID()
  for (let i = 0; i < 2; i++)
    assert.equal((await post('/runs/' + r.id + '/exports', out, exportId)).json().status, 'completed')
  assert.equal((await readFile(out.destination, 'utf8')).endsWith(diff), true)
  const events = (await get('/runs/' + r.id + '/events?after=1')).json()
  assert.deepEqual(
    events.map((e: { seq: number }) => e.seq),
    Array.from({ length: ready.stateVersion - 1 }, (_, i) => i + 2),
  )
  assert.equal(calls(), 1)
})
test('V84: required question ends with no patch and no repeated submission', async (t) => {
  const { post, body, wait, get, calls } = await fixture(t, 'question')
  const { id } = (await post('/runs', body)).json()
  const r = await wait(id, 'needs_clarification')
  assert.equal(r.state, 'stopped')
  assert.equal((await get('/runs/' + id + '/diff')).statusCode, 404)
  assert.equal(calls(), 1)
})
test('refusing the checker retains a review-only unverified patch', async (t) => {
  const { post, body, wait, get } = await fixture(t)
  const { id } = (await post('/runs', body)).json()
  const r = await wait(id, 'check_permission')
  const result = await post('/tool-requests/' + r.tool!.id + '/decision', {
    stateVersion: r.stateVersion,
    fingerprint: r.tool!.fingerprint,
    decision: 'deny',
  })
  assert.equal(result.statusCode, 200)
  const ready = await wait(id, 'complete')
  assert.equal(ready.check.reason, 'CHECK_DENIED')
  assert.equal((await get('/runs/' + id + '/diff')).statusCode, 200)
})
test('cancellation wins over a pending model call', async (t) => {
  const { post, body, wait } = await fixture(t, 'wait')
  const { id } = (await post('/runs', body)).json()
  const r = await wait(id, 'session_observed')
  assert.equal((await post('/runs/' + id + '/cancel', { stateVersion: r.stateVersion })).statusCode, 200)
  assert.equal((await wait(id, 'cancelled')).state, 'cancelled')
})
test('V02, V06, P1-9: missing, skipped, truncated and changed failures cannot turn green', () => {
  const before: Case[] = Array.from({ length: 143 }, (_, i) => ({
    id: String(i),
    status: i < 141 ? 'passed' : 'failed',
    cause: 'original',
  }))
  const after: Case[] = [...before, { id: 'new-1', status: 'passed' }, { id: 'new-2', status: 'passed' }]
  after[141] = { id: '141', status: 'passed' }
  const check = compareChecks(before, after)
  assert.deepEqual(check.fixed, ['141'])
  assert.deepEqual(check.regressions, [])
  assert.equal(after.filter((x) => x.status === 'passed').length, 144)
  assert.equal(check.reason, 'REMAINING_FAILURE')
  assert.equal(compareChecks(before, after.slice(1)).reason, 'MISSING_TEST')
  assert.equal(compareChecks(before, [...after, { id: 'extra', status: 'skipped' }]).reason, 'SKIPPED_TEST')
  after[142] = { id: '142', status: 'failed', cause: 'new failure' }
  assert.deepEqual(compareChecks(before, after).regressions, ['142'])
  assert.equal(readTap('TAP version 13\nok 1 - test\n', 0), undefined)
  assert.equal(compareChecks([], []).status, 'unverified')
})

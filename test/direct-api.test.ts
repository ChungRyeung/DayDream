import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mobileFixture, original, fixed } from './fixtures/mobile.ts'
import { directProfile, requestDirect } from '../daemon/direct-api.ts'
import { diagnostics, recipient } from '../daemon/providers.ts'
import { textFile } from '../daemon/workspace.ts'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const env = ['AC_DIRECT_API', 'AC_OPENAI_API_KEY', 'AC_OPENAI_API_MODEL']
const key = 'isolated-test-key-000000000000'
function setup(t: TestContext) {
  const saved = env.map((k) => process.env[k])
  t.after(() =>
    env.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k]
      else process.env[k] = saved[i]
    }),
  )
  Object.assign(process.env, {
    AC_DIRECT_API: '1',
    AC_OPENAI_API_MODEL: 'fixture-model',
    AC_OPENAI_API_KEY: key,
  })
}
const reply = () =>
  new Response(
    JSON.stringify({
      status: 'completed',
      model: 'fixture-model',
      usage: { input_tokens: 20, output_tokens: 30 },
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'output_text',
              text: JSON.stringify({
                summary: '배송비 수정',
                question: '',
                edits: [{ path: 'total.mjs', content: fixed }],
              }),
            },
          ],
        },
      ],
    }),
  )
const request = () => ({
  model: 'fixture-model',
  instruction: '주문 합계 계산을 수정하세요.',
  cwd: '.',
  signal: AbortSignal.timeout(12000),
  files: [textFile('total.mjs', original)],
  onSession: () => {},
})
test('V37 · dedicated opt-in profile, no provider fallback, credentials filtered and consent pinned', async (t) => {
  setup(t)
  assert.equal(recipient({}), 'codex')
  assert.throws(() => recipient({ provider: 'openai-api', localOnly: true }), /LOCAL_ONLY_REQUIRED/)
  assert.throws(
    () => recipient({ provider: 'codex', profile: directProfile().profileId }),
    /PROFILE_MISMATCH/,
  )
  assert.ok(!JSON.stringify(await diagnostics('openai-api')).includes(key))
  let count = 0
  const denied = async () => {
    count++
    return new Response('no', { status: 401 })
  }
  const profile = directProfile()
  await assert.rejects(requestDirect(profile, request(), denied), /DIRECT_AUTH_REJECTED/)
  assert.equal(count, 1)
  await assert.rejects(
    requestDirect(
      profile,
      {
        ...request(),
        beforeSend: async () => {
          process.env.AC_OPENAI_API_KEY = key + 'X'
        },
      },
      denied,
    ),
    /PROFILE_CHANGED/,
  )
  assert.equal(count, 1)
  delete process.env.AC_OPENAI_API_KEY
  assert.deepEqual(directProfile().reasons, ['DIRECT_KEY_REQUIRED'])
  process.env.AC_DIRECT_API = '0'
  assert.equal(directProfile().available, false)
})
test('V37 · explicit PC single plan uses isolated HTTP transport, records usage, cannot continue or spend twice', async (t) => {
  setup(t)
  const { api, dir, engine, store, pc, close } = await mobileFixture()
  t.after(close)
  engine.model = undefined
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    calls++
    assert.equal(url, 'https://api.openai.com/v1/responses')
    assert.equal(opts.redirect, 'error')
    assert.equal(new Headers(opts.headers).get('authorization'), 'Bearer ' + key)
    const body = JSON.parse(String(opts.body))
    assert.equal(body.store, false)
    assert.equal(body.max_output_tokens, 4096)
    assert.ok(!JSON.stringify(body).includes(key))
    return reply()
  })
  const files = { dir, base: 'current', files: ['total.mjs'], tests: [] }
  const { baseHash } = await api('preview', files)
  const input = {
    ...files,
    recipe: 'single',
    scope: 'proposal_only',
    goal: '배송비 계산 수정',
    expectedHash: baseHash,
    provider: 'openai-api',
    model: 'fixture-model',
    allowSend: true,
  }
  const { context } = await api('plan', input)
  await api('runs', { ...input, planHash: context.planHash }, 403)
  await api('runs', { ...input, allowPaid: true }, 403)
  await api('runs', { ...input, allowPaid: true, planHash: '0'.repeat(64) }, 409)
  assert.equal(calls, 0)
  const send = () =>
    pc.inject({
      url: '/api/runs',
      method: 'POST',
      headers: {
        host: '127.0.0.1:8765',
        'x-canvas': 'local-test',
        'idempotency-key': '21111111-1111-4111-8111-111111111111',
      },
      payload: { ...input, planHash: context.planHash, allowPaid: true },
    })
  const r = await send()
  assert.equal(r.statusCode, 200, r.body)
  const run = r.json()
  await engine.slots.get(run.id)?.done
  const done = store.get(run.id)
  assert.equal(done.state, 'proposal_ready', done.reason)
  assert.equal((done.usage as { output_tokens: number }).output_tokens, 30)
  assert.ok(!JSON.stringify(done).includes(key))
  assert.equal((await send()).json().id, run.id)
  await api(
    'sessions/' + done.hostSessionId + '/preview',
    { parentId: run.id, stateVersion: done.stateVersion, goal: '이어서', allowSend: true },
    403,
  )
  assert.equal(calls, 1)
  assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), original)
})

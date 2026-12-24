import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mobileFixture, original, fixed } from './fixtures/mobile.ts'
import { directProfile, requestDirect } from '../daemon/direct-api.ts'
import { diagnostics, recipient } from '../daemon/providers.ts'
import { textFile } from '../daemon/workspace.ts'
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import childProcess, { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { secureHome } from '../daemon/profile.ts'
import { join } from 'node:path'
import { paidProviders, paidProfiles, type PaidProvider, looksSecret } from '../shared/contracts.ts'

const prefix = (p: PaidProvider) => 'AC_' + p.replace('-', '_').toUpperCase()
const env = [
  'DAYDREAM_GEMINI_PROFESSIONAL',
  'AC_DIRECT_API',
  'AC_DIRECT_KEYS_DIR',
  ...paidProviders.flatMap((p) => ['_KEY', '_KEYREFS', '_MODEL', '_MODELS'].map((s) => prefix(p) + s)),
]
const key = 'isolated-test-key-000000000000'
function setup(t: TestContext) {
  const saved = env.map((k) => process.env[k])
  for (const k of env) delete process.env[k]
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
test('V37 · reference mode never accepts key text or paths over HTTP and never falls back to environment keys', async (t) => {
  setup(t)
  const { api, close, dir } = await mobileFixture()
  t.after(close)
  const route = 'providers/key-reference'
  assert.deepEqual(await api(route), [])
  process.env.AC_DIRECT_KEYS_DIR = dir
  process.env.AC_OPENAI_API_KEYREFS = '../invalid'
  assert.deepEqual((await api(route))[0].aliases, [])
  process.env.AC_OPENAI_API_KEYREFS = 'work,spare'
  assert.deepEqual(directProfile().reasons, ['DIRECT_KEY_REFERENCE_REQUIRED'])
  const [view] = await api(route)
  assert.deepEqual(view.aliases, ['work', 'spare'])
  assert.ok(!JSON.stringify(view).includes(dir) && !JSON.stringify(view).includes(key))
  const body = { provider: 'openai-api', index: 0, revision: view.revision }
  await api(route, { ...body, key }, 400)
  await api(route, { ...body, index: '../x' }, 400)
  await api(route, body, 409)
  await api(route, { ...body, index: null })
  assert.equal((await api(route, body, 409)).error, 'DIRECT_KEY_REFERENCE_STALE')
  assert.equal(directProfile().available, false)
})
for(const native of [false,true]) test(
  'V37 · '+(native?'Windows':'simulated')+' DPAPI alias activation, file rotation and release invalidate an earlier plan',
  { skip: process.platform !== 'win32'||(native&&process.env.DAYDREAM_TEST_DPAPI!=='1') },
  async (t) => {
    setup(t)
    const { api, close } = await mobileFixture()
    t.after(close)
    const folder = await mkdtemp(join(tmpdir(), 'daydream-key-fixture-'))
    t.after(() => rm(folder, { recursive: true, force: true }))
    const file = join(folder, 'openai-api.work.dpapi')
    const system = process.env.SystemRoot ?? 'C:\\Windows'
    if(native)secureHome(folder)
    else {
      // Simulate only the OS boundary. Path checks, reference selection,
      // digest verification and stale consent still use the real code.
      const mock = t.mock.method(childProcess,'execFileSync',(
        exe:string,args:string[],options:{env:Record<string,string>,windowsHide:boolean}
      )=>{
        assert.equal(exe,join(system,'System32','WindowsPowerShell','v1.0','powershell.exe'))
        assert.deepEqual(options.env,{SystemRoot:system,WINDIR:system,AC_REFERENCE_FILE:file})
        assert.equal(options.windowsHide,true)
        assert.ok(args.includes('-NonInteractive')&&args.includes('-NoProfile'))
        if(readFileSync(file,'utf8')!=='0000')throw Error('synthetic ACL or DPAPI rejection')
        return 'only-test-synthetic-credential-12345'
      })
      syncBuiltinESMExports()
      t.after(()=>{mock.mock.restore();syncBuiltinESMExports()})
    }
    const sealed = native ? execFileSync(
      join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "ConvertTo-SecureString -AsPlainText -Force 'only-test-synthetic-credential-12345' | ConvertFrom-SecureString",
      ],
      { windowsHide: true, encoding: 'utf8', cwd: system, env: { SystemRoot: system, WINDIR: system } },
    ) : '0000'
    await writeFile(file, sealed)
    process.env.AC_DIRECT_KEYS_DIR = folder
    process.env.AC_OPENAI_API_KEYREFS = 'work'
    const select = async (index: number | null) => {
      const route = 'providers/key-reference'
      const [{ revision }] = await api(route)
      await api(route, { provider: 'openai-api', index, revision })
    }
    await select(0)
    const profile = directProfile()
    assert.ok(profile.available)
    assert.ok(!JSON.stringify(profile).includes('only-test'))
    await assert.rejects(
      requestDirect(profile, { ...request(), beforeSend: async () => select(0) }, async () =>
        assert.fail('stale key sent'),
      ),
      /PROFILE_CHANGED/,
    )
    assert.notEqual(directProfile().fingerprint, profile.fingerprint)
    await writeFile(file, 'not DPAPI')
    assert.deepEqual(directProfile().reasons, ['DIRECT_KEY_REFERENCE_INVALID'])
    await select(null)
    assert.deepEqual(directProfile().reasons, ['DIRECT_KEY_REFERENCE_REQUIRED'])
  },
)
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
  await assert.rejects(
    requestDirect(
      profile,
      {
        ...request(),
        instruction: 'fixture ' + key,
        beforeSend: async () => assert.fail('blocked input was marked as sent'),
      },
      denied,
    ),
    /DIRECT_INPUT_BLOCKED/,
  )
  assert.equal(count, 0)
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

const services = {
  'openai-api': ['https://api.openai.com/v1/responses', 'authorization', 'gpt-6.3-astra'],
  'anthropic-api': ['https://api.anthropic.com/v1/messages', 'x-api-key', 'claude-opus-5-6'],
  'gemini-api': [
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:generateContent',
    'x-goog-api-key',
    'gemini-4-carbon',
  ],
  'xai-api': ['https://api.x.ai/v1/responses', 'authorization', 'grok-4.7'],
} as const
async function responseFor(p: PaidProvider, model: string) {
  const base = await reply().json()
  const text = base.output[0].content[0].text
  if (p === 'anthropic-api')
    return {
      model,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      usage: base.usage,
    }
  if (p === 'gemini-api')
    return {
      modelVersion: model,
      candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 27, thoughtsTokenCount: 3 },
    }
  return { ...base, model }
}
test('V37 · Gemini professional eligibility is required even with a valid synthetic key and model',async t=>{
  setup(t)
  process.env.AC_GEMINI_API_KEY=key
  process.env.AC_GEMINI_API_MODEL='fixture-model'
  const denySend=async()=>assert.fail('unconfirmed Gemini usage reached transport')
  const denied=directProfile('gemini-api')
  assert.deepEqual(denied.reasons,['GEMINI_PROFESSIONAL_USE_REQUIRED'])
  assert.equal(denied.available,false)
  await assert.rejects(requestDirect(denied,request(),denySend),/PROFILE_CHANGED/)
  process.env.DAYDREAM_GEMINI_PROFESSIONAL='1'
  const allowed=directProfile('gemini-api')
  assert.equal(allowed.available,true)
  await assert.rejects(requestDirect(allowed,{...request(),beforeSend:async()=>{
    delete process.env.DAYDREAM_GEMINI_PROFESSIONAL
  }},denySend),/PROFILE_CHANGED/)
})
test('V37 · provider settings are independent, explicit and reject unsafe lists', (t) => {
  setup(t)
  process.env.DAYDREAM_GEMINI_PROFESSIONAL='1'
  for (const provider of paidProviders) {
    const name = prefix(provider)
    const k = name + '_KEY',
      m = name + '_MODELS'
    delete process.env[k]
    assert.equal(directProfile(provider).available, false)
    process.env[k] = key
    for (const value of [
      '',
      'a,,b',
      'https://localhost',
      '--bad',
      key,
      'a,'.repeat(2) + '../model',
      Array.from({ length: 33 }, (_, i) => 'm' + i).join(','),
    ]) {
      process.env[m] = value
      assert.deepEqual(directProfile(provider).reasons, ['DIRECT_MODEL_REQUIRED'])
      assert.deepEqual(directProfile(provider).models, [])
    }
    process.env[m] = 'm1, m2,m1'
    assert.deepEqual(directProfile(provider).models, ['m1', 'm2'])
  }
  for (const prefix of ['xai-', 'AIza', 'sk-ant-']) assert.ok(looksSecret(prefix + 'Z'.repeat(32)))
})

for (const provider of paidProviders)
  test('V37 · ' + provider + ' fixed host, scoped consent, structure and model binding', async (t) => {
    setup(t)
    if(provider==='gemini-api')process.env.DAYDREAM_GEMINI_PROFESSIONAL='1'
    const name = prefix(provider)
    const [host, header, model] = services[provider]
    process.env[name + '_MODELS'] = 'my-model,frontier,' + model
    process.env[name + '_KEY'] = key + provider
    const profile = directProfile(provider)
    assert.equal(profile.available, true)
    assert.equal(profile.profileId, paidProfiles[provider])
    assert.equal(profile.models[1], model)
    assert.equal(profile.models.filter((v) => v === model).length, 1)
    assert.equal(recipient({ profile: profile.profileId }), provider)
    assert.throws(() => recipient({ provider, localOnly: true }), /LOCAL_ONLY_REQUIRED/)
    assert.ok(!JSON.stringify(await diagnostics(provider)).includes(key))
    const { api, dir, engine, store, close } = await mobileFixture()
    t.after(close)
    engine.model = undefined
    const fixture = await responseFor(provider, model)
    let count = 0
    t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
      count++
      assert.equal(url, host)
      assert.equal(opts.redirect, 'error')
      const headers = new Headers(opts.headers)
      assert.equal(headers.get(header), (header === 'authorization' ? 'Bearer ' : '') + key + provider)
      const body = JSON.parse(String(opts.body))
      assert.ok(!JSON.stringify(body).includes(key))
      assert.equal(body.tools, undefined)
      if (provider === 'gemini-api') {
        assert.equal(body.generationConfig.responseJsonSchema.type, 'object')
        assert.equal(body.generationConfig.maxOutputTokens, 4096)
        assert.equal(body.generationConfig.responseMimeType, 'application/json')
      } else if (provider === 'anthropic-api') {
        assert.equal(headers.get('anthropic-version'), '2023-06-01')
        assert.equal(body.output_config.format.type, 'json_schema')
        assert.equal(body.max_tokens, 4096)
        assert.equal(body.model, model)
      } else {
        assert.equal(body.store, false)
        assert.equal(body.model, model)
        assert.equal(body.text.format.type, 'json_schema')
        assert.equal(body.max_output_tokens, 4096)
      }
      return Response.json(fixture)
    })
    const files = { dir, base: 'current', files: ['total.mjs'], tests: [] }
    const { baseHash } = await api('preview', files)
    const input = {
      ...files,
      recipe: 'single',
      scope: 'proposal_only',
      goal: '합계 계산 변경',
      expectedHash: baseHash,
      provider,
      model,
      allowSend: true,
    }
    const { context } = await api('plan', input)
    assert.equal(context.route.provider, provider)
    assert.equal(context.route.model, model)
    const planHash = context.planHash
    await api('runs', { ...input, planHash }, 403)
    await api('runs', { ...input, model: 'my-model', planHash, allowPaid: true }, 409)
    assert.equal(count, 0)
    const run = await api('runs', { ...input, planHash, allowPaid: true })
    await engine.slots.get(run.id)?.done
    const done = store.get(run.id)
    assert.equal(done.state, 'proposal_ready', done.reason)
    assert.equal((done.usage as { output_tokens: number }).output_tokens, 30)
    assert.ok(!JSON.stringify(done).includes(key))
    assert.equal(count, 1)
    await assert.rejects(
      requestDirect(profile, { ...request(), model }, async () =>
        Response.json(await responseFor(provider, model + '-different')),
      ),
      /DIRECT_MODEL_MISMATCH/,
    )
    await assert.rejects(
      requestDirect(profile, { ...request(), model, task: 'bot-chat' }),
      /DIRECT_SCOPE_DENIED/,
    )
    await assert.rejects(
      requestDirect(profile, {
        ...request(),
        model,
        beforeSend: async () => {
          process.env[name + '_MODELS'] = 'my-model'
        },
      }),
      /PROFILE_CHANGED/,
    )
    assert.equal(count, 1)
  })

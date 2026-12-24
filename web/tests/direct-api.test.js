import test from 'node:test'
import assert from 'node:assert/strict'
import { paidProviders } from '../../shared/contracts.ts'
import { paidHosts } from '../ui.js'
import { modelControls } from '../canvas-view.js'
import {
  pickProvider,
  catalogNote,
  fresh,
  normalize,
  detected,
  choices,
  buildInput,
  launchPreview,
} from '../launch.js'

test('persistent Codex threads require both host opt-in and explicit user selection',()=>{
  const d={...fresh(),recipe:'single',files:'total.mjs',goal:'sample'}
  normalize(d)
  const preview={baseHash:'0'.repeat(64),root:'C:\\fixture'}
  const r=d.roles.single
  Object.assign(r,{provider:'codex',model:'test-model'})
  assert.equal(buildInput(d,preview).nativeCodex,undefined)
  r.nativeCodex=true
  assert.throws(()=>buildInput(d,preview),/NATIVE_SCOPE_DENIED/)
  d.profiles=[{provider:'codex',nativeSession:true,available:true}]
  const body=buildInput(d,preview)
  assert.equal(body.nativeCodex,true)
  assert.match(launchPreview(body,{},preview),/Codex가 이 대화/)
  r.skills='not-allowed'
  assert.throws(()=>buildInput(d,preview),/NATIVE_SCOPE_DENIED/)
})
test('V37 paid provider stays opt-in even when every CLI is signed out', () => {
  const d = { ...fresh(), recipe: 'single', files: 'total.mjs', goal: 'test' }
  normalize(d)
  assert.ok(!choices(d, 'single').includes('openai-api'))
  detected(d, {
    profiles: [
      { provider: 'codex', available: false, reasons: ['CODEX_LOGIN_REQUIRED'] },
      { provider: 'openai-api', available: true, models: ['demo'] },
    ],
    resources: {},
  })
  assert.notEqual(d.roles.single.provider, 'openai-api')
  assert.ok(choices(d, 'single').includes('openai-api'))
  d.roles.single.provider = 'openai-api'
  const preview = { baseHash: '0'.repeat(64), root: 'C:\\fixture' }
  assert.throws(() => buildInput(d, preview), /MODEL_REQUIRED/)
  d.roles.single.model = 'demo'
  const input = buildInput(d, preview)
  assert.equal(input.allowPaid, undefined)
  const markup = launchPreview(input, { context: { files: [], skills: [], hooks: [] } }, preview)
  assert.match(markup, /<input id="paid-consent" type="checkbox">/)
  d.localOnly = true
  assert.ok(!choices(d, 'single').includes('openai-api'))
  d.localOnly = false
  d.recipe = 'fix-and-test'
  assert.ok(!choices(d, 'code').includes('openai-api'))
})

test('every API has an explicit price warning, matching destination and no fallback after losing a profile', () => {
  assert.deepEqual(Object.keys(paidHosts).sort(), [...paidProviders].sort())
  for (const provider of paidProviders) {
    const draft = { ...fresh(), recipe: 'single', files: 'a.js', goal: 'test' }
    normalize(draft)
    assert.equal(draft.roles.single.provider, 'codex')
    detected(draft, {
      profiles: [{ provider, available: true, models: ['m1', 'm2'], modelSource: 'api-config' }],
    })
    assert.ok(choices(draft, 'single').includes(provider))
    assert.equal(draft.roles.single.provider, 'codex')
    Object.assign(draft.roles.single, { provider, model: 'm2' })
    const html = pickProvider(draft, 'single', draft.roles.single)
    assert.match(html, /별도 과금/)
    assert.match(html, /value="m2" selected/)
    const plan = { context: { files: [], skills: [], hooks: [] } }
    const preview = { root: 'C:\\work', baseHash: 'a'.repeat(64) }
    const body = buildInput(draft, preview)
    const markup = launchPreview(body, plan, preview)
    assert.ok(markup.includes(paidHosts[provider]))
    assert.match(markup, /id="paid-consent"/)
    for (const recipe of ['fix-and-test', 'best-of-n', 'plan-and-code'])
      assert.ok(!choices({ ...draft, recipe }, 'code').includes(provider))
    detected(draft, { profiles: [] })
    normalize(draft)
    assert.equal(draft.roles.single.provider, provider)
    assert.throws(() => buildInput(draft, preview), /DIRECT_SCOPE_DENIED/)
  }
})
test('canvas shows the source and model ID, including obsolete selections', () => {
  const profile = {
    provider: 'claude',
    available: true,
    models: ['opus', 'claude-opus-5'],
    modelSource: 'claude-candidates',
    modelLabels: { opus: 'Opus' },
  }
  const html = modelControls(
    { graph: { localOnly: false }, profiles: [profile] },
    { config: { provider: 'claude', model: 'old' } },
  )
  assert.match(html, /Opus · opus/)
  assert.match(html, /claude-opus-5/)
  assert.match(html, /old · 목록에 없음/)
  assert.match(html, /버전별 후보/)
  assert.match(catalogNote({ ...profile, modelSource: 'codex-bundled' }), /내장 목록/)
  const local = modelControls(
    {
      graph: { localOnly: true },
      profiles: [
        {
          provider: 'ollama',
          available: true,
          localOnlyVerified: true,
          models: ['ok', 'unverified'],
          verifiedModels: ['ok'],
          modelDetails: [{ name: 'ok', context: 8192, size: 2 * 1024 ** 3 }],
        },
      ],
    },
    { config: { provider: 'ollama', model: 'ok' } },
  )
  assert.match(local, /2.0 GiB · 문맥 8,192/)
  assert.doesNotMatch(local, /unverified/)
})

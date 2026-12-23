import test from 'node:test'
import assert from 'node:assert/strict'
import { fresh, normalize, detected, choices, buildInput, launchPreview } from '../launch.js'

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

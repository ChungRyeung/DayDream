import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectCodex, featureArgs } from '../daemon/codex.ts'
import { readCodexUsage } from '../daemon/usage-codex.ts'

const config = {
  forced_login_method: 'chatgpt', chatgpt_base_url: 'https://chatgpt.com/backend-api/',
  model_provider: 'openai', approval_policy: 'never', sandbox_mode: 'read-only', web_search: 'disabled',
  project_doc_max_bytes: 0, mcp_servers: {}, features: Object.fromEntries(
    featureArgs.filter((_, i) => i % 2).map(key => [key, false]),
  ),
  instructions: 'PRIVATE_PREFERENCES',
}
const account = { type: 'chatgpt', email: 'PRIVATE_EMAIL', planType: 'PRIVATE_PLAN' }
const reset = Math.floor(Date.now() / 1000) + 1200
const primary = { windowDurationMins: 300, usedPercent: 3.5, resetsAt: reset }
const limits = { rateLimits: { primary }, rateLimitsByLimitId: {
  codex: { limitId: 'codex', primary, secondary: { windowDurationMins: 10080, usedPercent: 0 } },
  other: { primary: { ...primary, usedPercent: 81 } },
} }
const usage = { summary: { lifetimeTokens: 48215, workspace: 'PRIVATE_NAME' }, dailyUsageBuckets: ['PRIVATE_DAYS'] }

async function fixture(overrides: Record<string, unknown> = {}) {
  const methods: string[] = []
  const replies: Record<string, unknown> = {
    initialize: {}, initialized: undefined, 'config/read': { config },
    'account/read': { account, requiresOpenaiAuth: true, userId: 'PRIVATE_USER' },
    'account/rateLimits/read': limits, 'account/usage/read': usage, ...overrides,
  }
  const result = await readCodexUsage(async (method, params) => {
    methods.push(method)
    if (method === 'config/read') assert.deepEqual(params, { cwd: 'EMPTY', includeLayers: false, excludeOrigins: true })
    if (method === 'account/read') assert.deepEqual(params, { refreshToken: false })
    const reply = replies[method]
    if (reply instanceof Error) throw reply
    return reply
  }, 'EMPTY')
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  return { methods, result }
}

test('account inspection verifies the existing login without requesting a model catalog', async () => {
  const commands: string[] = []
  const profile = await inspectCodex(async (_, args) => {
    commands.push(args.join(' '))
    const stdout = args[0] === '--version' ? 'codex-cli 0.180.0' :
      args[0] === 'exec' ? '--model --ignore-user-config --ignore-rules --json --ephemeral --sandbox ' +
        '--skip-git-repo-check --no-read-memories --no-subagents --web-search --strict-config --output-schema' :
      args[0] === 'features' ? featureArgs.filter((_, i) => i % 2).map(key => key + ' false').join('\n') :
      'Logged in using ChatGPT'
    return { code: 0, stdout, stderr: '' }
  }, 'codex.exe', 'EMPTY', {}, undefined, false)
  assert.equal(profile.available, true)
  assert.deepEqual(commands, ['--version', 'exec --help', ['features', 'list', ...featureArgs].join(' '), 'login status'])
  assert.deepEqual(profile.models, [])
})

test('account reads use only authenticated Codex snapshots and return no identity or raw usage payload', async () => {
  const { methods, result } = await fixture()
  assert.deepEqual(methods, ['initialize', 'initialized', 'config/read', 'account/read',
    'account/rateLimits/read', 'account/usage/read'])
  assert.deepEqual(result, { status: 'connected', at: result.at, lifetime: 48215,
    limits: [{ window: 300, percent: 3.5, reset: reset * 1000 }, { window: 10080, percent: 0 }] })
})

test('configuration and login checks fail before issuing either account usage request', async () => {
  for (const update of [
    { chatgpt_base_url: 'https://chatgpt.com.invalid/backend-api/' }, { openai_base_url: 'https://example.invalid' },
    { model_provider: 'other' }, { sandbox_mode: 'danger-full-access' }, { mcp_servers: { demo: {} } },
    { features: { ...config.features, hooks: true } }, { forced_login_method: 'api_key' },
    { mcp_servers: { 'unsafe.id': { enabled: false } } },
    { mcp_servers: { a: { enabled: false }, b: { enabled: true } } },
  ]) {
    const { result, methods } = await fixture({ 'config/read': { config: { ...config, ...update } } })
    assert.equal(result.status, 'unavailable')
    assert.equal(methods.at(-1), 'config/read')
  }
  for (const identity of [null, { type: 'apiKey' }, { type: 'chatgptAuthTokens' }]) {
    const { result, methods } = await fixture({ 'account/read': { account: identity, requiresOpenaiAuth: true } })
    assert.equal(result.status, 'login')
    assert.equal(methods.at(-1), 'account/read')
  }
})

test('disabled MCP settings and a weekly-only limit do not require a model or create a 5h window', async () => {
  const { result } = await fixture({
    'config/read': { config: { ...config, mcp_servers: { demo: { enabled: false, args: ['PRIVATE'] } } } },
    'account/rateLimits/read': { rateLimits: { primary: { ...primary, windowDurationMins: 10080 }, secondary: null } },
    'account/usage/read': { summary: { lifetimeTokens: 8_123_456_789 } },
  })
  assert.deepEqual(result.limits, [{ window: 10080, percent: 3.5, reset: reset * 1000 }])
  assert.equal(result.lifetime, 8_123_456_789)
})

test('individual unsupported reads keep the other metric without fabricating zeros or exposing errors', async () => {
  const failed = new Error('PRIVATE_ERROR')
  const partial = await fixture({ 'account/usage/read': failed, 'account/rateLimits/read': { rateLimits: { primary } } })
  assert.equal(partial.result.status, 'connected')
  assert.equal(partial.result.lifetime, undefined)
  assert.deepEqual(partial.result.limits, [{ window: 300, percent: 3.5, reset: reset * 1000 }])
  const zero = await fixture({ 'account/rateLimits/read': failed, 'account/usage/read': { summary: { lifetimeTokens: 0 } } })
  assert.deepEqual(zero.result, { status: 'connected', at: zero.result.at, lifetime: 0 })
  for (const rate of [failed, { rateLimits: { primary, limitId: 'other' } },
    { rateLimits: { primary: { ...primary, usedPercent: 102 } } }]) {
    const { result } = await fixture({ 'account/rateLimits/read': rate,
      'account/usage/read': { summary: { lifetimeTokens: -10 } } })
    assert.deepEqual(result, { status: 'offline', at: result.at })
  }
})

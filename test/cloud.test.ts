import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { executeCloud, inspectCloud, parseCloudTurn } from '../daemon/cloud.ts'
import type { ProviderRequest } from '../daemon/provider-types.ts'
import type { runManaged } from '../daemon/runner.ts'

type Managed = typeof runManaged
const help =
  '--output-format --model stream-json --safe-mode --setting-sources --settings --strict-mcp-config --tools --no-session-persistence --disable-slash-commands --print --permission-mode dontAsk --verbose --include-hook-events --admin-policy --list-models --extensions --allowed-mcp-server-names --approval-mode --prompt'
const account = {
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  subscriptionType: 'pro',
  email: 'private@example.test',
  orgId: 'private',
}
const usage = { input_tokens: 22, output_tokens: 14 }
const reply = JSON.stringify({
  summary: 'fixed',
  question: '',
  edits: [{ path: 'a.ts', content: 'return x+y\n' }],
})
const init = {
  type: 'system',
  subtype: 'init',
  session_id: 'test-123',
  tools: [],
  mcp_servers: [],
  permissionMode: 'dontAsk',
  apiKeySource: 'none',
  model: 'claude-sonnet-5',
}
const end = {
  type: 'result',
  subtype: 'success',
  num_turns: 1,
  stop_reason: 'end_turn',
  is_error: false,
  result: reply,
  usage,
}
const claude = [init, { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } }, end]
const stats = { ...usage, tool_calls: 0, models: { 'gemini-3.5-flash': {} } }
const gemini = [
  { type: 'init', session_id: 'test-123', model: 'gemini-3.5-flash' },
  { type: 'message', role: 'user', content: 'ignored' },
  { type: 'message', role: 'assistant', delta: true, content: reply.slice(0, 30) },
  { type: 'message', role: 'assistant', delta: true, content: reply.slice(30) },
  { type: 'result', status: 'success', stats },
]
const lines = (events: unknown[]) => events.map((x) => JSON.stringify(x)).join('\n')
const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' })
const request = (cwd: string): ProviderRequest => ({
  cwd,
  signal: new AbortController().signal,
  instruction: 'fix @../outside.txt',
  files: [{ path: 'a.ts', content: 'return x-y\n' }],
  onSession() {},
})

async function scratch(
  provider: 'claude' | 'gemini',
  fn: (cwd: string, file: string, env: NodeJS.ProcessEnv) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'ac-cloud-test-'))
  const cwd = join(root, 'scratch')
  await mkdir(cwd)
  const file = join(root, provider + '.exe')
  await writeFile(file, 'fixture')
  try {
    await fn(cwd, file, {
      ['AC_' + provider.toUpperCase() + '_EXE']: file,
      USERPROFILE: root,
      PRIVATE_KEY: 'donotpass',
      NODE_OPTIONS: '--inspect',
    })
    assert.deepEqual(await readdir(cwd), [])
  } finally {
    await unlink(file)
    await rmdir(cwd)
    await rmdir(root)
  }
}

function fake(provider: 'claude' | 'gemini', login = JSON.stringify(account)): Managed {
  return async (_exe, args, { input }) => {
    if (args.includes('--version')) return ok(provider === 'claude' ? '2.1.220 (Claude Code)' : '0.74.1')
    if (args.includes('--help')) return ok(help)
    if (args.includes('auth')) return ok(login)
    if (args.includes('--list-models')) return ok('[{"modelId":"auto"},{"modelId":"gemini-3.5-flash"}]')
    assert.ok(input)
    return ok(lines(provider === 'claude' ? claude : gemini))
  }
}

test('cloud diagnosis refuses API, proxy and alternate login routes before spawning a CLI', async () => {
  const fail: Managed = async () => assert.fail('must not launch')
  for (const provider of ['claude', 'gemini'] as const) {
    assert.equal((await inspectCloud(provider, null, '', {}, fail)).available, false)
    for (const variable of provider === 'claude'
      ? [
          'ANTHROPIC_API_KEY',
          'CLAUDE_CODE_OAUTH_TOKEN',
          'anthropic_base_url',
          'CLAUDE_CODE_USE_BEDROCK',
          'https_proxy',
        ]
      : [
          'GEMINI_API_KEY',
          'GOOGLE_API_KEY',
          'GOOGLE_APPLICATION_CREDENTIALS',
          'GOOGLE_GEMINI_BASE_URL',
          'HTTP_PROXY',
        ]) {
      const profile = await inspectCloud(provider, provider + '.exe', '', { [variable]: 'donotpass' }, fail)
      assert.equal(profile.available, false)
      assert.equal(profile.auth, 'conflict')
      assert.doesNotMatch(JSON.stringify(profile), /donotpass/)
    }
  }
})

test('Claude offers versioned candidates and preserves CLI aliases without claiming model access', async () => {
  await scratch('claude', async (cwd, file, env) => {
    const installed = await inspectCloud('claude', file, cwd, env, fake('claude'))
    assert.equal(installed.modelSource, 'claude-candidates')
    assert.deepEqual(installed.models.slice(0, 3), ['sonnet', 'opus', 'haiku'])
    assert.ok(installed.models.includes('claude-sonnet-5'))
    assert.ok(installed.models.includes('claude-opus-5'))
    assert.ok(installed.models.includes('claude-haiku-4-5-20251001'))
    const newest = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5']
    const modern: Managed = async (exe, args, opts) =>
      args.includes('--version') ? ok('2.1.354 (Claude Code)') : fake('claude')(exe, args, opts)
    const updated = await inspectCloud('claude', file, cwd, env, modern)
    for (const model of newest) {
      assert.ok(!installed.models.includes(model))
      assert.ok(updated.models.includes(model))
    }
    assert.ok(updated.models.every((model) => !model.includes('fable')))
    assert.equal((updated.modelLabels as Record<string, string>)['claude-opus-5-6'], 'Claude Opus 5.6')
  })
})

test('Claude accepts safe pinned overrides and rechecks the catalog before sending a request', async () => {
  await scratch('claude', async (cwd, file, env) => {
    for (const bad of ['--model', 'opus', 'claude-fable-5', 'claude-opus-5;donotpass', 'claude-sonnet-5,']) {
      const profile = await inspectCloud(
        'claude',
        file,
        cwd,
        { ...env, AC_CLAUDE_MODELS: bad },
        fake('claude'),
      )
      assert.equal(profile.available, false)
      assert.deepEqual(profile.reasons, ['CLAUDE_MODEL_CONFIG_INVALID'])
      assert.doesNotMatch(JSON.stringify(profile), /donotpass/)
    }
    const custom = 'claude-sonnet-5-20261001'
    const configured = { ...env, AC_CLAUDE_MODELS: [custom, ' ' + custom, 'claude-opus-5-6'].join(',') }
    const profile = await inspectCloud('claude', file, cwd, configured, fake('claude'))
    assert.equal(profile.models.filter((id) => id === custom).length, 1)
    assert.ok(!profile.models.includes('claude-opus-5-6'))
    const req = { ...request(cwd), model: custom }
    await assert.rejects(executeCloud(profile, req, env, fake('claude')), /CLOUD_PROFILE_CHANGED/)
    const response = await executeCloud(profile, req, configured, async (exe, args, opts) => {
      assert.equal(opts.env.AC_CLAUDE_MODELS, undefined)
      if (!opts.input) return fake('claude')(exe, args, opts)
      assert.equal(args[args.indexOf('--model') + 1], custom)
      return ok(lines([{ ...init, model: custom }, claude[1], { ...end, modelUsage: { [custom]: {} } }]))
    })
    assert.equal(response.actualModel, custom)
  })
})

test('Claude rejects fallback, spoofed aliases and inconsistent assistant or usage models', () => {
  const req = { ...request(''), model: 'sonnet' }
  const parse = (actual: string, model = req.model) =>
    parseCloudTurn('claude', lines([{ ...init, model: actual }, ...claude.slice(1)]), { ...req, model })
  assert.equal(parse('claude-sonnet-5-6').actualModel, 'claude-sonnet-5-6')
  assert.throws(() => parse('claude-sonnet-5-6', 'claude-sonnet-5'), /CLOUD_MODEL_CHANGED/)
  assert.throws(() => parse('claude-sonnet-5', 'claude-sonnet-5-6'), /CLOUD_MODEL_CHANGED/)
  assert.throws(() => parse('claude-sonnet-unknown'), /CLOUD_MODEL_CHANGED/)
  assert.throws(() => parse('claude-opus-5'), /CLOUD_MODEL_CHANGED/)
  for (const events of [
    [init, { type: 'assistant', message: { model: 'claude-haiku-5-5', content: [] } }, end],
    [init, claude[1], { ...end, modelUsage: { 'claude-opus-5': {} } }],
  ]) {
    assert.throws(() => parseCloudTurn('claude', lines(events), req), /CLOUD_MODEL_CHANGED/)
  }
})

test('Claude checks first-party login, controls and account again before sending stdin', async () => {
  await scratch('claude', async (cwd, file, env) => {
    const inspect = (data: unknown) =>
      inspectCloud('claude', file, cwd, env, fake('claude', JSON.stringify(data)))
    for (const bad of [
      { ...account, loggedIn: false },
      { ...account, apiProvider: 'bedrock' },
      { ...account, authMethod: 'api_key' },
      { ...account, subscriptionType: null },
    ]) {
      assert.equal((await inspect(bad)).available, false)
    }
    const p = await inspect(account)
    assert.equal(p.auth, 'claude.ai')
    assert.equal(p.available, true)
    assert.doesNotMatch(JSON.stringify(p), /private/)
    const req = { ...request(cwd), model: 'sonnet' }
    await assert.rejects(
      executeCloud(p, req, env, fake('claude', JSON.stringify({ ...account, orgId: 'different' }))),
      /CLOUD_PROFILE_CHANGED/,
    )
    await assert.rejects(
      executeCloud(p, { ...req, model: 'other' }, env, fake('claude')),
      /CLOUD_MODEL_UNAVAILABLE/,
    )
    let calls = 0
    const proposal = await executeCloud(p, req, env, async (file, args, opts) => {
      assert.equal(opts.env.PRIVATE_KEY, undefined)
      assert.equal(opts.env.NODE_OPTIONS, undefined)
      if (opts.input) {
        calls++
        assert.ok(args.includes('--safe-mode'))
        assert.ok(!args.includes('--bare'))
        assert.ok(args.includes('--strict-mcp-config'))
        assert.equal(args[args.indexOf('--tools') + 1], '')
        assert.ok(args.includes('sonnet'))
        assert.ok(!args.join(' ').includes('outside.txt'))
      }
      return fake('claude')(file, args, opts)
    })
    assert.equal(calls, 1)
    assert.equal(proposal.edits[0].content, 'return x+y\n')
    assert.equal(proposal.actualModel, 'claude-sonnet-5')
  })
})

test('Gemini private workspace enforces Google login, disables tools/hooks and escapes CLI file references', async () => {
  await scratch('gemini', async (cwd, file, env) => {
    const run: Managed = async (exe, args, opts) => {
      if (opts.input || args.includes('--list-models')) {
        const policy = await readFile(args[args.indexOf('--admin-policy') + 1], 'utf8')
        assert.match(policy, /decision = "deny"/)
        const cfg = JSON.parse(await readFile(join(opts.cwd, '.gemini', 'settings.json'), 'utf8'))
        assert.equal(cfg.security.auth.enforcedType, 'oauth-personal')
        assert.equal(cfg.security.auth.selectedType, undefined)
        assert.deepEqual(cfg.tools.core, [])
        assert.equal(cfg.hooksConfig.enabled, false)
        assert.equal(cfg.admin.mcp.enabled, false)
        assert.equal(opts.env.NO_BROWSER, '1')
        if (opts.input) {
          assert.ok(opts.input.includes('\\u0040../outside.txt'))
          assert.ok(!opts.input.includes('@'))
        }
      }
      return fake('gemini')(exe, args, opts)
    }
    const p = await inspectCloud('gemini', file, cwd, env, run)
    assert.equal(p.available, true)
    assert.equal(p.auth, 'google')
    assert.deepEqual(p.models, ['gemini-3.5-flash'])
    const res = await executeCloud(p, { ...request(cwd), model: p.models[0] }, env, run)
    assert.equal(res.actualModel, 'gemini-3.5-flash')
    assert.deepEqual(res.usage, usage)
    for (const [code, stderr, expected] of [
      [0, 'Security Warning: Skipping system settings file', 'GEMINI_CONTROLS_UNCONFIRMED'],
      [
        42,
        "The auth type 'oauth-personal' is enforced, but no authentication is configured.",
        'GEMINI_LOGIN_REQUIRED',
      ],
      [
        42,
        "The enforced authentication type is 'oauth-personal', but the current type is 'gemini-api-key'.",
        'GEMINI_AUTH_CONFLICT',
      ],
      [42, '403 account not eligible', 'GEMINI_INELIGIBLE'],
      [0, 'failed to authenticate: invalid_grant', 'GEMINI_LOGIN_REQUIRED'],
      [0, 'The current account is not eligible', 'GEMINI_INELIGIBLE'],
      [0, 'Gemini CLI no longer available for individuals or Google AI Pro', 'GEMINI_CONSUMER_SUNSET'],
      [0, 'Your account requires setting GOOGLE_CLOUD_PROJECT', 'GEMINI_PROJECT_REQUIRED'],
      [0, 'GOOGLE_CLOUD_PROJECT_ID is required', 'GEMINI_PROJECT_REQUIRED'],
      [1, 'Support ended for consumer accounts in Gemini CLI', 'GEMINI_CONSUMER_SUNSET'],
      [1, 'Loaded cached credentials. fetch failed: ECONNRESET', 'GEMINI_CONNECTION_FAILED'],
    ] as const) {
      const checked = await inspectCloud('gemini', file, cwd, env, async (...a) =>
        a[1].includes('--list-models')
          ? { code, stderr, stdout: '[{"modelId":"gemini-3.5-flash"}]' }
          : run(...a),
      )
      assert.equal(checked.available, false)
      assert.equal(checked.reasons[0], expected)
    }
  })
})

test('cloud rejects local-only, secrets, malformed controls, abort and billing failures', async () => {
  await scratch('claude', async (cwd, file, env) => {
    const p = await inspectCloud('claude', file, cwd, env, fake('claude'))
    const fail: Managed = async () => assert.fail('must not launch')
    const req = request(cwd)
    await assert.rejects(executeCloud(p, { ...req, localOnly: true }, env, fail), /LOCAL_ONLY/)
    await assert.rejects(
      executeCloud(p, { ...req, instruction: 'password=abcdefghijk' }, env, fail),
      /SECRET_DETECTED/,
    )
    await assert.rejects(executeCloud(p, { ...req, signal: AbortSignal.abort() }, env, fail), /CANCELLED/)
    const control = new AbortController()
    await assert.rejects(
      executeCloud(p, { ...req, signal: control.signal }, env, async (...a) => {
        if (a[2].input) control.abort()
        return fake('claude')(...a)
      }),
      /CANCELLED/,
    )
    await assert.rejects(
      executeCloud(p, req, env, async (...a) =>
        a[2].input
          ? {
              code: 1,
              stderr: '',
              stdout: lines([init, { ...end, is_error: true, result: 'Insufficient usage credits' }]),
            }
          : fake('claude')(...a),
      ),
      /CLAUDE_BILLING_RESTRICTED/,
    )
    const incomplete = await inspectCloud('claude', file, cwd, env, async (...a) =>
      a[1].includes('--help') ? ok(help.replace('--safe-mode', '--safe-mode-config')) : fake('claude')(...a),
    )
    assert.equal(incomplete.available, false)
  })
})

test('V78/V92 · a replaced Windows CLI cannot inherit an approved profile or dispatch a prompt', async () => {
  for (const id of ['claude', 'gemini'] as const)
    await scratch(id, async (cwd, file, env) => {
      const run = fake(id)
      const profile = await inspectCloud(id, file, cwd, env, run)
      assert.ok(profile.available)
      const pathEnv: NodeJS.ProcessEnv = { ...env, Path: dirname(file) }
      delete pathEnv['AC_' + id.toUpperCase() + '_EXE']
      let sent = 0
      const guarded: Managed = async (exe, args, opts) => {
        await opts.beforeStart?.()
        if (opts.input) sent++
        return run(exe, args, opts)
      }
      const result = await executeCloud(profile, request(cwd), pathEnv, guarded)
      assert.equal(result.summary, 'fixed')
      assert.equal(sent, 1)
      // Simulate an installer replacing the binary in the dispatch window.
      await assert.rejects(
        executeCloud(
          profile,
          {
            ...request(cwd),
            beforeSend: async () => {
              await writeFile(file, 'updated executable')
            },
          },
          pathEnv,
          guarded,
        ),
        /CLOUD_PROFILE_CHANGED/,
      )
      await assert.rejects(
        executeCloud(profile, request(cwd), pathEnv, async () => assert.fail('stale invocation')),
        /CLOUD_PROFILE_CHANGED/,
      )
      assert.equal(sent, 1)
      const replacement = await inspectCloud(id, file, cwd, env, run)
      assert.notEqual(replacement.fingerprint, profile.fingerprint)
    })
})

test('V16 · reordering a Gemini catalog preserves the selected model but a changed catalog invalidates it', async () => {
  await scratch('gemini', async (cwd, file, env) => {
    const selected = 'gemini-3.5-flash',
      alternate = 'gemini-3.5-pro'
    const catalog =
      (...names: string[]): Managed =>
      async (exe, args, opts) =>
        args.includes('--list-models')
          ? ok(JSON.stringify(names.map((modelId) => ({ modelId }))))
          : fake('gemini')(exe, args, opts)
    const profile = await inspectCloud('gemini', file, cwd, env, catalog(selected, alternate))
    const req = { ...request(cwd), model: selected }
    assert.equal((await executeCloud(profile, req, env, catalog(alternate, selected))).actualModel, selected)
    await assert.rejects(executeCloud(profile, req, env, catalog(alternate)), /CLOUD_PROFILE_CHANGED/)
  })
})

test('V16/V92 · both login adapters preserve review evidence and count used replies when an edit violates role scope', async () => {
  const targetHash = 'f'.repeat(64)
  const answer = JSON.stringify({
    summary: 'The expression x + y returns 3 for (1,2)',
    scope: ['a.ts'],
    verdict: 'approved',
    findings: [],
    targetHash,
  })
  for (const id of ['claude', 'gemini'] as const) {
    const model = id === 'claude' ? init.model : gemini[0].model!
    const turn = (content: string) =>
      lines(
        id === 'claude'
          ? [
              init,
              { type: 'assistant', message: { model, content: [{ type: 'text', text: content }] } },
              { ...end, result: content },
            ]
          : [
              gemini[0],
              gemini[1],
              { type: 'message', role: 'assistant', delta: true, content },
              gemini.at(-1),
            ],
      )
    const seen: unknown[] = []
    const req: ProviderRequest = {
      ...request(''),
      files: [{ path: 'a.ts', content: 'return x+y\n' }],
      task: 'review',
      targetHash,
      onReply: (tokens, actual) => seen.push([tokens, actual]),
    }
    const reviewed = parseCloudTurn(id, turn(answer), req)
    assert.equal(reviewed.targetHash, targetHash)
    assert.equal(reviewed.verdict, 'approved')
    assert.deepEqual(reviewed.reviewedPaths, ['a.ts'])
    assert.deepEqual(seen, [[usage, model]])
    assert.throws(
      () => parseCloudTurn(id, turn(answer.replace(targetHash, 'a'.repeat(64))), req),
      /REVIEW_TARGET_CHANGED/,
    )
    const testRole = {
      ...request(''),
      files: [...req.files, { path: 'a.test.ts', content: '// tests\n' }],
      readOnly: ['a.ts'],
      onReply: req.onReply,
    }
    assert.throws(() => parseCloudTurn(id, turn(reply), testRole), /CLOUD_OUT_OF_SCOPE/)
    const written = parseCloudTurn(id, turn(reply.replace('a.ts', 'a.test.ts')), testRole)
    assert.equal(written.edits[0].path, 'a.test.ts')
    assert.equal(seen.length, 4)
    assert.throws(() => parseCloudTurn(id, turn(reply), { ...testRole, model: 'other' }), /MODEL_CHANGED/)
    assert.equal(seen.length, 4)
  }
})

test('distinguish missing cache counters, explicit zero and populated fields', () => {
  const claudeUsage=(counts:object)=>parseCloudTurn('claude',lines([
    ...claude.slice(0,-1),{...end,usage:{...usage,...counts}},
  ]),request('')).usage
  assert.deepEqual(claudeUsage({}),usage)
  assert.deepEqual(claudeUsage({cache_read_input_tokens:0}),{...usage,cached_input_tokens:0})
  assert.deepEqual(claudeUsage({cache_read_input_tokens:15,cache_creation_input_tokens:4}),
    {...usage,cached_input_tokens:15,cache_write_tokens:4})
})

test('Claude usage observations exclude account information and unrelated CLI metadata', () => {
  const samples:unknown[]=[]
  parseCloudTurn('claude',lines([
    init,
    {type:'rate_limit_event',session_id:init.session_id,rate_limit_info:{rateLimitType:'five_hour',resetsAt:8000,
      utilization:0.36,account:'not-for-reports',status:'allowed'}},
    {...end,total_cost_usd:0.05,modelUsage:{[init.model]:{contextWindow:8192,config:'private'}}},
  ]),{...request(''),onMeter:row=>samples.push(row)})
  assert.deepEqual(samples,[{context:8192,reportedUSD:0.05,
    limits:[{window:300,reset:8000000,percent:36,reached:false}]}])
})

const rateEvent = (info: object) => ({
  type: 'rate_limit_event', session_id: init.session_id, rate_limit_info: info,
})
const limited = rateEvent({ status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: 8000 })
const failed = {
  ...end, session_id: init.session_id, subtype: 'error_during_execution', is_error: true,
  usage: { ...usage, cache_read_input_tokens: 5, cache_creation_input_tokens: 3, user: 'private' },
  modelUsage: { [init.model]: { contextWindow: 8192 } }, total_cost_usd: 0.07,
  result: 'failed', errors: ['private'],
}
const reportedFailure = {
  failedUsage: { ...usage, cached_input_tokens: 5, cache_write_tokens: 3 },
  cacheBasis: 'separate-field', context: 8192, reportedUSD: 0.07,
}
const rejectedLimit = { window: 300, reset: 8000000, percent: 100, reached: true }

test('Claude streams verified limits before exit, and rejected calls meter counters without marking delivery complete', async () => {
  await scratch('claude', async (cwd, file, env) => {
    const cli = fake('claude')
    const profile = await inspectCloud('claude', file, cwd, env, cli)
    const samples: unknown[] = []
    let sessions = 0, replies = 0
    const events = [
      init,
      rateEvent({ status: 'allowed_warning', rate_limit_type: 'seven_day', utilization: 0.75, resets_at: 9000 }),
      limited, failed,
    ]
    await assert.rejects(executeCloud(profile, {
      ...request(cwd), model: 'sonnet',
      onMeter: row => samples.push(row),
      onReply: () => { replies++ },
      onSession: () => { sessions++ },
    }, env, async (file, args, opts) => {
      if (!opts.input) return cli(file, args, opts)
      for (const event of events) opts.onJsonLine?.(event)
      assert.deepEqual(samples, [
        { limits: [{ window: 10080, percent: 75, reset: 9000000, reached: false }] },
        { limits: [rejectedLimit] },
      ])
      return { ...ok(lines(events)), code: 1 }
    }), /CLAUDE_RATE_LIMIT/)
    assert.equal(samples.length, 3)
    assert.deepEqual(samples.at(-1), reportedFailure)
    assert.equal(replies, 0)
    assert.equal(sessions, 0)
    assert.doesNotMatch(JSON.stringify(samples), /private|test-123|failedUsage.*result/)
  })
})

test('Claude retains verified buffered limits and error counters but never guesses an account window', () => {
  const samples: unknown[] = []
  const req = { ...request(''), onMeter: (row: unknown) => samples.push(row), onReply: () => assert.fail('no reply') }
  assert.throws(() => parseCloudTurn('claude', lines([init, limited, failed]), req), /CLAUDE_RATE_LIMIT/)
  assert.deepEqual(samples.pop(), { ...reportedFailure, limits: [rejectedLimit] })
  const truncated = { ...end, session_id: init.session_id, stop_reason: 'max_tokens' }
  assert.throws(() => parseCloudTurn('claude', lines([init, truncated]), req), /CLOUD_INCOMPLETE_TURN/)
  assert.deepEqual(samples.pop(), { failedUsage: usage })
  const credits = rateEvent({ status: 'rejected', errorCode: 'credits_required', rateLimitType: 'seven_day_opus' })
  assert.throws(() => parseCloudTurn('claude', lines([init, credits]), req), /CLAUDE_BILLING_RESTRICTED/)
  assert.deepEqual(samples.pop(), { limits: [{ window: undefined, percent: undefined, reset: undefined, reached: true }] })
  for (const change of [
    { session_id: undefined }, { session_id: 'another' }, { num_turns: 2 }, { permission_denials: ['Bash'] },
    { usage: { ...usage, output_tokens: -1 } }, { modelUsage: { 'claude-opus-5': {} } },
  ]) {
    assert.throws(() => parseCloudTurn('claude', lines([init, { ...failed, ...change }]), req))
  }
  assert.deepEqual(samples, [])
})

test('Claude live observations never replace the final proposal or break the console observer', async () => {
  await scratch('claude', async (cwd, file, env) => {
    const cli = fake('claude')
    const profile = await inspectCloud('claude', file, cwd, env, cli)
    const statuses: string[] = []
    let measurements = 0, replies = 0
    const events = [init,
      rateEvent({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0 }),
      rateEvent({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.1 }),
      { ...end, session_id: init.session_id },
    ]
    const result = await executeCloud(profile, {
      ...request(cwd),
      onMeter: () => { measurements++; throw Error('report unavailable') },
      onReply: () => { replies++ },
      onProgress: event => statuses.push(event.text),
    }, env, async (file, args, opts) => {
      if (!opts.input) return cli(file, args, opts)
      await opts.beforeStart?.()
      for (const event of events) opts.onJsonLine?.(event)
      return ok(lines(events))
    })
    assert.equal(measurements, 2)
    assert.equal(replies, 1)
    assert.equal(result.summary, 'fixed')
    assert.ok(statuses.includes('system.init'))
    assert.ok(statuses.includes('result'))
  })
})

test('Claude refuses unbound, cross-session and malformed telemetry in live and buffered paths', async () => {
  await scratch('claude', async (cwd, file, env) => {
    const cli = fake('claude')
    const profile = await inspectCloud('claude', file, cwd, env, cli)
    for (const events of [
      [limited, init, failed],
      [{ ...init, apiKeySource: 'environment' }, limited, failed],
      [{ ...init, tools: ['Bash'] }, limited, failed],
      [{ ...init, model: 'claude-opus-5' }, limited, failed],
      [init, { ...limited, session_id: 'another' }, limited, failed],
      [init, { ...limited, session_id: undefined }, { ...failed, session_id: undefined }],
      [init, rateEvent({ status: 'allowed', utilization: 2, resetsAt: -12 })],
      [init, rateEvent({ status: 'allowed', utilization: 0.1, rateLimitType: 'five_hour', rate_limit_type: 'seven_day' })],
      [init, { ...end, session_id: init.session_id }, limited],
      [init, { ...end, session_id: init.session_id }],
    ]) {
      const samples: unknown[] = []
      await assert.rejects(executeCloud(profile, {
        ...request(cwd), model: 'sonnet', onMeter: row => samples.push(row),
      }, env, async (file, args, opts) => {
        if (!opts.input) return cli(file, args, opts)
        for (const event of events) opts.onJsonLine?.(event)
        return { ...ok(lines(events)), code: 1 }
      }), /CLAUDE_EXEC_FAILED/)
      assert.deepEqual(samples, [])
    }
  })
})

test('reject tool activity, unapproved paths, mismatched models, missing usage and partial turns', () => {
  const req = request('')
  for (const events of [
    [init],
    [...claude, end],
    [{ ...init, tools: ['Bash'] }, end],
    [{ ...init, apiKeySource: 'environment' }, end],
    [init, { ...end, usage: {} }],
    [init, { ...end, result: reply.replace('a.ts', 'b.ts') }],
    [init, { type: 'assistant', message: { content: [{ type: 'tool_use' }] } }, end],
    [init, { type: 'system', subtype: 'hook_started' }, end],
    [init, { ...end, stop_reason: 'max_tokens' }],
  ])
    assert.throws(() => parseCloudTurn('claude', lines(events), req))
  assert.throws(
    () => parseCloudTurn('gemini', lines(gemini), { ...req, model: 'gemini-other' }),
    /MODEL_CHANGED/,
  )
  assert.throws(() =>
    parseCloudTurn('gemini', lines([...gemini.slice(0, 2), { type: 'tool_use' }, ...gemini.slice(2)]), req),
  )
  assert.throws(() =>
    parseCloudTurn(
      'gemini',
      lines([
        ...gemini.slice(0, -1),
        { type: 'result', status: 'success', stats: { ...stats, tool_calls: 1 } },
      ]),
      req,
    ),
  )
})

test('V16 · Claude progress during the same turn cannot grant tools or replace the result', () => {
  const req = request('')
  const progress = {
    type: 'system',
    subtype: 'thinking_tokens',
    session_id: init.session_id,
    estimated_tokens: 128,
    estimated_tokens_delta: 64,
    uuid: 'test-progress-id',
  }
  const stream = [
    init,
    progress,
    progress,
    claude[1],
    { type: 'rate_limit_event', session_id: init.session_id },
    end,
  ]
  assert.deepEqual(parseCloudTurn('claude', lines(stream), req), parseCloudTurn('claude', lines(claude), req))
  for (const change of [
    { session_id: 'unknown' },
    { session_id: undefined },
    { estimated_tokens: -1 },
    { estimated_tokens_delta: '1' },
    { text: 'untrusted' },
    { subtype: 'hook_started' },
    { subtype: 'unknown' },
    { tools: ['Bash'] },
    { message: {} },
    { error: 'error' },
    { result: reply },
  ]) {
    assert.throws(
      () => parseCloudTurn('claude', lines([init, { ...progress, ...change }, end]), req),
      /CLOUD_UNEXPECTED_EVENT/,
    )
  }
  assert.throws(() => parseCloudTurn('claude', lines([init, progress]), req), /INCOMPLETE_TURN/)
  assert.throws(() => parseCloudTurn('claude', lines([...claude, progress]), req), /UNEXPECTED_EVENT/)
})

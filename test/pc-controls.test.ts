import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import type { Run } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { Store } from '../daemon/store.ts'
import { Engine } from '../daemon/engine.ts'
import { createServer } from '../daemon/server.ts'
import { runCli } from '../cli/main.ts'

const host = '127.0.0.1:8765'
const browser = { origin: 'http://' + host, 'sec-fetch-site': 'same-origin' }
const token = 'private-boot-' + randomUUID()
async function fixture(t: TestContext) {
  // Windows TEMP can assign explicit ACLs, which must be rejected before apply.
  const root = await mkdtemp(join(import.meta.dirname, 'ac-pc-'))
  const [home, dir, registry] = ['profile', 'project', 'registry'].map((s) => join(root, s))
  for (const folder of [home, dir, registry]) await mkdir(folder)
  const file = join(dir, 'x.mjs')
  await writeFile(file, 'export const x = 1\n')
  await writeFile(
    join(dir, 'x.test.mjs'),
    "import test from 'node:test'\nimport {x} from './x.mjs'\ntest('add one',()=>{if(x!==2)throw Error()})\n",
  )
  let calls = 0
  function boot() {
    const store = new Store(home)
    const engine = new Engine(
      store,
      home,
      async (request) => {
        calls++
        if (request.task === 'plan') return { summary: 'Read the test and update x.', edits: [] }
        if (request.task === 'review')
          return {
            summary: 'Covered by the new test.',
            edits: [],
            verdict: 'approved',
            targetHash: request.targetHash,
            reviewedPaths: request.files.map((f) => f.path),
            findings: [],
          }
        if (request.readOnly?.includes('x.mjs')) {
          const original = request.files.find((f) => f.path === 'x.test.mjs')!.content
          return {
            summary: 'new test',
            edits: [
              { path: 'x.test.mjs', content: original + "test('double x',()=>{if(x+x!==4)throw Error()})\n" },
            ],
          }
        }
        return { summary: 'updated', edits: [{ path: 'x.mjs', content: 'export const x = 2\n' }] }
      },
      registry,
    )
    const app = createServer(engine, token, () => assert.fail())
    return {
      store,
      app,
      close: async () => {
        await engine.stop()
        await app.close()
        engine.close()
        store.close()
      },
    }
  }
  let server = boot()
  t.after(async () => {
    await server.close()
    await rm(root, { recursive: true, force: true })
  })
  async function restart() {
    await server.close()
    server = boot()
  }
  const request = (url: string, payload?: object, headers: Record<string, string> = {}) =>
    server.app.inject({
      method: payload ? 'POST' : 'GET',
      url,
      payload,
      headers: { host, ...headers },
    })
  async function api(url: string, payload?: object, expected = 200, key: string = randomUUID()) {
    const res = await request('/api' + url, payload, { 'x-canvas': token, 'idempotency-key': key })
    assert.equal(res.statusCode, expected, url + ' ' + res.body)
    return res.json()
  }
  async function candidate() {
    const input = { dir, base: 'current', files: ['x.mjs'], tests: ['x.test.mjs'] }
    const { baseHash } = await api('/preview', input)
    const r = await api('/runs', {
      ...input,
      goal: 'add one',
      scope: 'applicable',
      recipe: 'single',
      allowSend: true,
      expectedHash: baseHash,
    })
    for (let n = 0; n < 300; n++) {
      const run = server.store.get(r.id)
      if (run.state === 'waiting_approval') return run
      if (run.state === 'waiting_tool_approval' && run.tool)
        await api('/tool-requests/' + run.tool.id + '/decision', {
          stateVersion: run.stateVersion,
          fingerprint: run.tool.fingerprint,
          decision: 'allow_once',
        })
      if (['failed', 'unknown', 'review_blocked'].includes(run.state)) assert.fail(run.reason)
      await pause(20)
    }
    assert.fail('candidate timeout')
  }
  function blocked() {
    const r = server.store.create(randomUUID(), {
      dir,
      base: 'current',
      files: ['x.mjs'],
      tests: ['x.test.mjs'],
      goal: 'add one',
      scope: 'applicable',
      recipe: 'single',
      allowSend: true,
      expectedHash: '0'.repeat(64),
    })
    return server.store.advance(r.id, {
      state: 'review_blocked',
      phase: 'verification_blocked',
      generation: 1,
    })
  }
  return {
    dir,
    api,
    request,
    candidate,
    blocked,
    restart,
    file,
    calls: () => calls,
    store: () => server.store,
  }
}
function clock(t: TestContext) {
  const base = Date.now()
  let elapsed = 0
  t.mock.method(Date, 'now', () => base + elapsed)
  return (ms: number) => {
    elapsed = ms
  }
}
const reject = (run: Run) => ({ stateVersion: run.stateVersion, generation: run.generation })
const withdraw = (run: Run) => ({ stateVersion: run.stateVersion, decisionId: run.rejection!.id })

function cli(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  let stdout: string[] = []
  t.mock.method(console, 'log', (s: string) => stdout.push(s))
  t.mock.method(console, 'error', () => {})
  return async (...args: string[]) => {
    stdout = []
    await runCli([...args, '--json'], async () => ({
      api: (url, body) => f.api(url, body),
      send: (url, body) => f.api(url, body),
    }))
    assert.equal(stdout.length, 1)
    return JSON.parse(stdout[0])
  }
}
test('CLI plans route every role, preserve tagged model names, and do not dispatch on preview', async (t) => {
  const f = await fixture(t),
    ac = cli(t, f)
  const common = ['--dir', f.dir, '--base', 'current', '--file', 'x.mjs', '--preview', 'add one']
  const tests = ['--test', 'x.test.mjs']
  const local = ['--plan', 'ollama:gemma4:12b']
  const defaults = await ac('run', 'fix-and-test', ...common, ...tests)
  assert.deepEqual(
    Object.fromEntries(defaults.roles.map((r: { id: string; provider: string }) => [r.id, r.provider])),
    { plan: 'ollama', code: 'codex', test: 'claude', review: 'codex' },
  )
  assert.equal(defaults.roles.find((r: { id: string }) => r.id === 'plan').model, 'gemma4:12b')
  const pair = await ac(
    'run',
    'plan-and-code',
    ...common,
    ...tests,
    ...local,
    '--code',
    'codex',
    '--max-calls',
    '3',
    '--timeout-sec',
    '60',
  )
  assert.equal(pair.roles[0].model, 'gemma4:12b')
  assert.equal(pair.maxCalls, 3)
  assert.equal(pair.timeoutSec, 60)
  const both = await ac(
    'run',
    'best-of-n',
    ...common,
    ...tests,
    '--a',
    'claude',
    '--b',
    'gemini',
    '--min-success',
    '2',
  )
  assert.deepEqual(
    both.roles.map((r: { id: string }) => r.id),
    ['A', 'B'],
  )
  assert.equal(both.minSuccess, 2)
  const read = await ac(
    'run',
    'local-to-review',
    ...common,
    ...local,
    '--review',
    'lmstudio:r1',
    '--coverage',
    'ollama:r2',
    '--local-only',
    '--max-cost-usd',
    '0',
  )
  assert.equal(read.scope, 'read_only')
  assert.equal(read.localOnly, true)
  assert.equal(f.calls(), 0)
  assert.equal(f.store().list().length, 0)
  await assert.rejects(ac('run', 'single', ...common, ...local), /INVALID_COMMAND/)
  await assert.rejects(
    ac('run', 'fix-and-test', ...common, '--code', 'codex', '--test-agent', 'ollama:m'),
    /TEST_REQUIRED/,
  )
})
test('CLI runs a mixed coding team through approval, diff, comments and role-specific retry preview', async (t) => {
  const f = await fixture(t),
    ac = cli(t, f)
  const command = [
    'run',
    'fix-and-test',
    '--dir',
    f.dir,
    '--file',
    'x.mjs',
    '--test',
    'x.test.mjs',
    '--base',
    'current',
    '--scope',
    'applicable',
    '--code',
    'codex',
    '--test-agent',
    'ollama:gemma4:12b',
    '--review',
    'claude',
    '--coverage',
    'gemini',
    '--advisory',
    'coverage',
    'add one',
  ]
  const plan = await ac(...command, '--preview')
  assert.equal(plan.roles.find((r: { id: string }) => r.id === 'coverage').required, false)
  assert.match(plan.planHash, /^[a-f0-9]{64}$/)
  await assert.rejects(ac(...command, '--confirm', 'x'), /STALE_CONFIRMATION/)
  assert.equal(f.calls(), 0)
  let run = await ac(...command, '--confirm', plan.planHash, '--watch')
  for (let n = 0; n < 3 && run.state === 'waiting_tool_approval'; n++) {
    run = await ac('decide', run.tool.id, '--allow-once', '--review-changes')
  }
  assert.equal(run.state, 'waiting_approval', run.reason)
  assert.equal(run.team.selected, 'C+T')
  const id = run.id
  const context = await ac('watch', id, '--submission', run.submissionId, '--context')
  assert.equal(context.team.roles.test.model, 'gemma4:12b')
  assert.deepEqual(context.team.roles.test.readOnly, ['x.mjs'])
  assert.deepEqual(context.team.roles.code.readOnly, ['x.test.mjs'])
  assert.equal(context.workspace.candidate, run.team.candidates[0].workspace)
  assert.equal((await ac('hooks', id, '--candidate', 'C+T')).attemptId, run.team.candidates[0].attemptId)
  await assert.rejects(ac('watch', id, '--submission', randomUUID(), '--context'), /SUBMISSION_MISMATCH/)
  assert.match((await ac('diff', id, '--role', 'test')).patch, /double x/)
  assert.match((await ac('diff', id, '--candidate', 'C+T')).patch, /x = 2/)
  assert.equal((await ac('checks', id, '--candidate', 'C+T')).check.status, 'passed')
  await assert.rejects(ac('approve', id, '--candidate', 'B', '--preview'), /CANDIDATE_REVIEW_REQUIRED/)
  assert.equal((await ac('prepare', id, '--candidate', 'C+T', '--all-groups', '--preview')).allGroups, true)
  const rejection = await ac('reject', id, '--preview')
  assert.equal((await ac('reject', id, '--confirm', rejection.confirm)).state, 'reject_pending')
  assert.equal((await ac('reject', id, '--retract')).state, 'waiting_approval')
  await ac('comment', id, '--role', 'code', '--file', 'x.mjs', '--line', '1', 'explain the change')
  const retry = await ac(
    'retry',
    id,
    '--role',
    'code',
    '--memo',
    'add rationale',
    '--assignment',
    'lmstudio:r3',
    '--preview',
  )
  assert.equal(retry.retryRole, 'code')
  assert.equal(retry.roles.find((r: { id: string }) => r.id === 'code').provider, 'lmstudio')
  assert.equal(retry.lineComments[0].text, 'explain the change')
  assert.equal(f.calls(), 4)
  assert.equal(f.store().keys('receipt').length, 0)
})
test('CLI requires separate consent before sharing new local edits with a reviewer', async (t) => {
  const f = await fixture(t),
    ac = cli(t, f)
  const extra = join(f.dir, 'example.mjs')
  await writeFile(extra, '// case\n')
  const submitted = await ac(
    'run',
    'plan-and-code',
    '--dir',
    f.dir,
    '--base',
    'current',
    '--file',
    'x.mjs',
    '--file',
    'example.mjs',
    '--test',
    'x.test.mjs',
    '--plan',
    'ollama:r1',
    '--code',
    'codex',
    '--review',
    'claude',
    '--scope',
    'applicable',
    '--send',
    '--watch',
    'add one',
  )
  assert.equal(submitted.tool.stage, 'candidate')
  await writeFile(extra, '// additional change\n')
  const second = await ac('decide', submitted.tool.id, '--allow-once')
  assert.equal(second.tool.stage, 'final')
  const third = await ac('decide', second.tool.id, '--allow-once')
  assert.equal(third.tool.stage, 'review')
  const decide = ['decide', third.tool.id]
  const preview = await ac(...decide, '--preview')
  assert.equal(preview.recipients[0].provider, 'claude')
  assert.match(preview.patch, /additional change/)
  await assert.rejects(ac(...decide, '--allow-once', '--review-changes'), /TRANSFER_CONFIRMATION_REQUIRED/)
  await assert.rejects(ac(...decide, '--allow-once', '--confirm', 'stale'), /STALE_CONFIRMATION/)
  assert.equal(f.calls(), 2)
  assert.equal((await ac(...decide, '--allow-once', '--confirm', preview.confirm)).state, 'waiting_approval')
  assert.equal(f.calls(), 3)
})
test('V104: withdrawal at nine seconds survives restart, deduplicates and cancels the old timer', async (t) => {
  const f = await fixture(t)
  const r = f.blocked(),
    url = '/runs/' + r.id
  const tick = clock(t)
  const key = randomUUID()
  const pending = await f.api(url + '/reject', reject(r), 200, key)
  assert.equal(pending.state, 'reject_pending')
  assert.equal(Date.parse(pending.rejection.deadline) - Date.now(), 10000)
  assert.ok(pending.allowedActions.includes('withdraw'))
  assert.ok(!pending.allowedActions.includes('approve'))
  tick(9000)
  await f.restart()
  assert.equal((await f.api(url)).rejection.deadline, pending.rejection.deadline)
  assert.equal((await f.api(url + '/reject', reject(r))).rejection.id, pending.rejection.id)
  const body = withdraw(pending),
    k = randomUUID()
  const undone = await f.api(url + '/withdraw', body, 200, k)
  assert.equal(undone.state, 'review_blocked')
  assert.equal(undone.rejection.status, 'withdrawn')
  assert.equal((await f.api(url + '/withdraw', body, 200, k)).stateVersion, undone.stateVersion)
  assert.equal(
    (await f.api('/decisions/' + body.decisionId + '/retract', { stateVersion: body.stateVersion }))
      .stateVersion,
    undone.stateVersion,
  )
  tick(11000)
  await f.restart()
  assert.equal((await f.api(url + '/reject', reject(r), 200, key)).stateVersion, undone.stateVersion)
  assert.equal(
    f
      .store()
      .events(r.id, 0)
      .filter((e) => e.phase === 'rejected').length,
    0,
  )
  assert.equal(f.calls(), 0)
})
test('V104: the original deadline wins after reboot and late withdrawal cannot revive a rejected run', async (t) => {
  const f = await fixture(t),
    r = f.blocked(),
    url = '/runs/' + r.id
  const tick = clock(t)
  const pending = await f.api(url + '/reject', reject(r))
  tick(9000)
  await f.restart()
  tick(10000)
  await f.restart()
  const final = await f.api(url)
  assert.equal(final.state, 'rejected')
  assert.equal(final.rejection.status, 'confirmed')
  await f.api(url + '/withdraw', withdraw(pending), 409)
  await f.restart()
  assert.equal((await f.api(url + '/reject', reject(r))).stateVersion, final.stateVersion)
  assert.equal(
    f
      .store()
      .events(r.id, 0)
      .filter((e) => e.phase === 'rejected').length,
    1,
  )
  assert.equal(f.store().read<{ status: string }>('rejection', pending.rejection.id).status, 'confirmed')
  assert.equal(f.calls(), 0)
})
test('V13: pending decisions block prepare and apply, withdrawal double-checks the real files', async (t) => {
  const f = await fixture(t),
    r = await f.candidate(),
    url = '/runs/' + r.id
  const pending = await f.api(url + '/reject', reject(r))
  await f.api(url + '/apply', { ...reject(pending), reviewHash: r.review!.reviewHash, postTest: false }, 409)
  await f.api(url + '/prepare', { stateVersion: pending.stateVersion, full: false }, 409)
  const ready = await f.api(url + '/withdraw', withdraw(pending))
  assert.equal(ready.state, 'waiting_approval')
  const next = await f.api(url + '/reject', reject(ready))
  await f.api(url + '/withdraw', withdraw(pending), 409)
  await writeFile(f.file, 'export const x = 3\n')
  const blocked = await f.api(url + '/withdraw', withdraw(next))
  assert.equal(blocked.state, 'review_blocked')
  assert.equal(blocked.reason, 'RECHECK_REQUIRED')
  assert.equal(f.calls(), 1)
  assert.equal(f.store().keys('receipt').length, 0)
})
test('V53: 1B immediate rejections remain final without a new deadline', async (t) => {
  const f = await fixture(t),
    r = f.blocked(),
    url = '/runs/' + r.id
  const legacy = f.store().tx(() =>
    f.store().revise(r.id, {
      state: 'rejected',
      phase: 'rejected',
      decisionHash: hashBody([r.id, 'reject', r.generation]),
    }),
  )
  await f.restart()
  const current = await f.api(url + '/reject', reject(r))
  assert.equal(current.stateVersion, legacy.stateVersion)
  assert.equal(current.rejection, undefined)
  assert.equal(f.store().keys('rejection').length, 0)
})
test('PC focus exposes public UI assets only, and exchanges one short-lived, same-origin ticket', async (t) => {
  const f = await fixture(t)
  const root = await f.request('/', undefined, { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' })
  assert.equal(root.statusCode, 200, root.body.slice(0, 200))
  assert.match(root.headers['content-type'] as string, /text\/html/)
  assert.match(root.headers['content-security-policy'] as string, /frame-ancestors 'none'/)
  assert.equal(root.headers['referrer-policy'], 'no-referrer')
  assert.equal(root.body.includes(token), false)
  assert.equal((await f.request('/', undefined, { host: 'rogue.local:8765' })).statusCode, 403)
  assert.equal((await f.request('/', undefined, { 'sec-fetch-site': 'cross-site' })).statusCode, 403)
  assert.equal((await f.request('/api/ui', {})).statusCode, 401)
  assert.equal((await f.request('/api/runs')).statusCode, 401)
  for (const path of [
    '/package.json',
    '/daemon/main.ts',
    '/local.token',
    '/../.env',
    '/../daemon/server.ts',
  ]) {
    assert.notEqual((await f.request(path)).statusCode, 200)
  }
  const link = await f.api('/ui', {})
  const url = new URL(link.url)
  assert.equal(url.host, host)
  assert.equal(url.search, '')
  const ticket = url.hash.slice(1)
  assert.match(ticket, /^[0-9a-f]{64}$/)
  for (const headers of [
    {},
    { ...browser, host: 'evil.local:8765' },
    { ...browser, origin: 'null' },
    { ...browser, 'sec-fetch-site': 'cross-site' },
  ]) {
    assert.equal((await f.request('/ui/exchange', { ticket }, headers)).statusCode, 403)
  }
  const success = await f.request('/ui/exchange', { ticket }, browser)
  assert.equal(success.json().token, token)
  assert.equal(success.headers['cache-control'], 'no-store')
  assert.equal((await f.request('/ui/exchange', { ticket }, browser)).statusCode, 401)
  const tick = clock(t)
  const expired = new URL((await f.api('/ui', {})).url).hash.slice(1)
  tick(60000)
  assert.equal((await f.request('/ui/exchange', { ticket: expired }, browser)).statusCode, 401)
  const old = new URL((await f.api('/ui', {})).url).hash.slice(1)
  await f.restart()
  assert.equal((await f.request('/ui/exchange', { ticket: old }, browser)).statusCode, 401)
})

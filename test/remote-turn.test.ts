import {mobileVersion} from '../daemon/rust-mobile-shell.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { Engine } from '../daemon/engine.ts'
import type { ProviderRequest } from '../daemon/provider-types.ts'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { active } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'

const origin = 'https://phone.example'
const model = 'gemma4:12b'
const original = 'export const count = 1\n'
const question = 'Which initial count should I use?'
type Headers = Record<string, string>

async function fixture(t: TestContext, team = false, cloud = false) {
  const root = await mkdtemp(join(import.meta.dirname, 'ac-remote-turn-'))
  const [home, dir, registry] = ['home', 'work', 'registry'].map((name) => join(root, name))
  for (const path of [home, dir, registry]) await mkdir(path)
  const file = join(dir, 'x.mjs')
  await writeFile(file, original)
  await writeFile(
    join(dir, 'x.test.mjs'),
    "import test from 'node:test'\nimport { count } from './x.mjs'\ntest('count',()=>{if(count!==2)throw Error()})\n",
  )
  const calls: ProviderRequest[] = []
  const store = new Store(home)
  const engine = new Engine(
    store,
    home,
    async (req) => {
      calls.push(req)
      req.onSession('test-session-' + calls.length)
      if (req.task === 'plan') return { summary: 'Set the initial count and verify the test.', edits: [] }
      if (calls.filter((c) => !c.task).length === 1) return { summary: '', question, edits: [] }
      return {
        summary: 'Count updated.',
        actualModel: req.model,
        edits: [{ path: 'x.mjs', content: 'export const count = 2\n' }],
      }
    },
    registry,
  )
  const app = createServer(engine, 'fixture', () => assert.fail())
  t.after(async () => {
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  async function pc(path: string, payload?: object) {
    const reply = await app.inject({
      method: payload ? 'POST' : 'GET',
      url: '/api/' + path,
      payload,
      headers: { host: '127.0.0.1:8765', 'x-canvas': 'fixture', 'idempotency-key': randomUUID() },
    })
    assert.equal(reply.statusCode, 200, path + ' ' + reply.json().error)
    return reply.json()
  }
  async function settle(id: string) {
    const until = Date.now() + 30_000
    while (Date.now() < until) {
      const r = store.get(id)
      if (!active.includes(r.state) && !engine.slots.has(id)) return r
      // PC live intervention has priority. Explicitly defer the question
      // before testing which stopped turns the phone may retry.
      if (r.phase === 'agent_question_code') {
        const path='runs/'+id+'/live'
        const {revision,questions}=await pc(path)
        if (questions.length) {
          const [{role,attempt,questionId}]=questions
          assert.equal(role,'code')
          await pc(path,{revision,action:'deferRole',role,attempt,questionId})
        }
      }
      if (r.state === 'waiting_tool_approval' && r.tool) {
        assert.ok(!r.tool.sensitive)
        await pc('tool-requests/' + r.tool.id + '/decision', {
          stateVersion: r.stateVersion,
          fingerprint: r.tool.fingerprint,
          decision: 'allow_once',
        })
      }
      await pause(20)
    }
    assert.fail(store.get(id).phase)
  }
  const selection = { dir, base: 'current', files: ['x.mjs'], tests: team ? ['x.test.mjs'] : [] }
  const body = {
    ...selection,
    goal: 'Adjust the initial count.',
    allowSend: true,
    scope: 'proposal_only',
    expectedHash: (await pc('preview', selection)).baseHash,
    ...(team
      ? {
          recipe: 'plan-and-code',
          team: {
            roles: {
              plan: { provider: 'ollama', model },
              code: { provider: 'claude', model: 'cloud-code' },
              ...(cloud ? { review: { provider: 'codex' } } : {}),
            },
          },
        }
      : {
          recipe: 'single',
          ...(cloud ? { provider: 'claude', model: 'cloud-code' } : { provider: 'ollama', model }),
        }),
  }
  const initial = await pc('runs', team ? { ...body, planHash: (await pc('plan', body)).planHash } : body)
  const parent = await settle(initial.id)
  assert.equal(parent.state, 'stopped', parent.reason)
  const { remote } = app
  await remote.enable(origin, 0)
  async function request(path: string, payload?: object, extra: Headers = {}, key: string = randomUUID()) {
    return remote.app.inject({
      method: payload ? 'POST' : 'GET',
      url: '/api/' + path,
      payload,
      headers: {
        host: 'phone.example',
        origin,
        'sec-fetch-site': 'same-origin',
        'x-forwarded-proto': 'https', 'x-daydream-mobile':mobileVersion,
        'idempotency-key': key,
        ...extra,
      },
    })
  }
  const { url, id } = remote.auth.createPair()
  const claim = await request('pairing/claim', {
    token: new URL(url).hash.slice('#pair='.length),
    name: 'Phone',
  })
  assert.equal(claim.statusCode, 200)
  await pc('pairing/' + id + '/approve', { code: claim.json().code })
  const paired = await request('pairing/' + id + '/complete', {}, { 'x-pair-claim': claim.json().claimToken })
  assert.equal(paired.statusCode, 200)
  const credentials = {
    cookie: String(paired.headers['set-cookie']).split(';')[0],
    'x-csrf-token': paired.json().csrfToken,
  }
  async function mobile(path: string, payload?: object, status = 200, key?: string) {
    const response = await request('runs/' + path, payload, credentials, key)
    assert.equal(response.statusCode, status, path + ' ' + response.json().error)
    return response.json()
  }
  async function lookup(key: string) {
    const reply = await request('requests/' + key, undefined, credentials)
    return { status: reply.statusCode, body: reply.json() }
  }
  const share = (shared: boolean) => pc('remote/run', { id: parent.id, shared })
  await mobile(parent.id, undefined, 403)
  await share(true)
  const detail = await mobile(parent.id)
  assert.ok(!JSON.stringify(detail).includes(JSON.stringify(dir).slice(1, -1)))
  const revoke = () => pc('devices/' + paired.json().device.id + '/revoke', {})
  return { parent, detail, mobile, lookup, share, settle, calls, store, file, engine, revoke }
}

test('V30 unanswered subscription questions are visible but cannot start a mobile CLI turn', async (t) => {
  const { parent, detail, mobile, calls, store } = await fixture(t, false, true)
  assert.equal(detail.question, question)
  assert.ok(!detail.allowedActions.includes('answer'))
  assert.match(detail.pcOnly.join(' '), /로컬 모델/)
  await mobile(
    parent.id + '/answer',
    {
      stateVersion: detail.stateVersion,
      cursor: detail.cursor,
      questionId: detail.questionId,
      answer: 'Use 2.',
      allowSend: true,
    },
    403,
  )
  assert.equal(store.list().length, 1)
  assert.equal(calls.length, 1)
})

test('V30 replacing a cloud author on mobile cannot also re-run a subscription reviewer', async (t) => {
  const { parent, detail, mobile, calls, store } = await fixture(t, true, true)
  assert.ok(!detail.allowedActions.includes('retry'))
  const writer = parent.team!.roles.code
  const local = detail.profiles.find((p: { provider: string }) => p.provider === 'ollama')
  await mobile(
    parent.id + '/retry',
    {
      stateVersion: detail.stateVersion,
      cursor: detail.cursor,
      role: writer.id,
      profile: local.id,
      memo: 'Use 2.',
      answerId: writer.questionId,
      allowSend: true,
    },
    403,
  )
  assert.equal(store.list().length, 1)
  assert.equal(calls.length, 2)
})

test('Mobile question response creates one follow-up and inherits the parent sharing decision', async (t) => {
  const { parent, detail, mobile, lookup, share, settle, calls, store, file } = await fixture(t)
  assert.ok(detail.allowedActions.includes('answer'))
  assert.equal(detail.question, question)
  assert.equal(detail.questionId, parent.questionId)
  const path = parent.id + '/answer'
  const answer = {
    stateVersion: detail.stateVersion,
    cursor: detail.cursor,
    questionId: detail.questionId,
    answer: 'Use 2 as the initial count.',
    allowSend: true,
  }
  await mobile(path, { ...answer, provider: 'gemini' }, 403)
  assert.equal(calls.length, 1)
  const key = randomUUID()
  const missing = await lookup(key)
  const { runId } = await mobile(path, answer, 200, key)
  const child = await settle(runId)
  assert.equal((await lookup(key)).body.runId, runId)
  assert.equal((await mobile(path, answer, 200, key)).runId, runId)
  await mobile(path, { ...answer, answer: 'Use 3.' }, 409, key)
  await mobile(path, answer, 409)
  assert.equal(child.parentId, parent.id)
  assert.equal(child.input.localInference, true)
  assert.equal(child.hostSessionId, parent.hostSessionId)
  assert.equal(child.state, 'proposal_ready', child.reason)
  assert.equal((await mobile(runId)).id, runId)
  assert.ok(!(await mobile(parent.id)).allowedActions.includes('answer'))
  assert.match(calls[1].instruction, /Which initial count/)
  assert.match(calls[1].instruction, /Use 2 as the initial count/)
  assert.equal(calls.length, 2)
  assert.equal(store.list().length, 2)
  assert.equal(await readFile(file, 'utf8'), original)
  await share(false)
  assert.deepEqual(await lookup(key), missing)
  await mobile(runId, undefined, 403)
  await mobile(path, answer, 403)
  await share(true)
  await mobile(runId, undefined, 403)
  assert.equal(calls.length, 2)
})

test('V58: revocation during final answer planning prevents the turn from being committed or sent', async (t) => {
  const { parent, detail, engine, revoke, mobile, calls, store } = await fixture(t)
  const originalPlan = engine.sessions.plan.bind(engine.sessions)
  let revoked = false
  engine.sessions.plan = async (...args) => {
    const result = await originalPlan(...args)
    // The initial preview succeeded. Revoke while the actual submission is still preparing its context.
    if (args[0].planHash) {
      await revoke()
      revoked = true
    }
    return result
  }
  await mobile(
    parent.id + '/answer',
    {
      stateVersion: detail.stateVersion,
      cursor: detail.cursor,
      questionId: detail.questionId,
      answer: 'Set the initial count to 2.',
      allowSend: true,
    },
    401,
  )
  assert.ok(revoked)
  assert.equal(store.list().length, 1)
  assert.equal(store.get(parent.id).stateVersion, parent.stateVersion)
  assert.equal(calls.length, 1)
  await mobile(parent.id, undefined, 401)
})

test('V30 / P3-3: retry a questioned cloud coding role with a published Ollama model and no arbitrary options', async (t) => {
  const { parent, detail, mobile, settle, calls, store, file } = await fixture(t, true)
  assert.ok(detail.allowedActions.includes('retry'))
  const writer = detail.roles.find((r: { id: string }) => r.id === 'code')
  assert.equal(writer.question, question)
  const local = detail.profiles.find((p: { provider: string }) => p.provider === 'ollama')
  assert.equal(local.model, model)
  assert.deepEqual(
    detail.profiles.map((p: { provider: string }) => p.provider),
    ['ollama'],
  )
  const old = parent.team!.roles.code
  const cloudProfile = hashBody([old.provider, old.model, old.identity])
  const path = parent.id + '/retry'
  const draft = {
    stateVersion: detail.stateVersion,
    cursor: detail.cursor,
    role: writer.id,
    profile: local.id,
    memo: 'Use 2 and keep the public name.',
    answerId: writer.questionId,
  }
  const preview = path + '/preview'
  await mobile(path, { ...draft, allowSend: true }, 403)
  const expired = await mobile(preview, draft)
  assert.ok(expired.expires > Date.now())
  const clock = t.mock.method(Date, 'now', () => expired.expires)
  try {
    const denied = await mobile(path, { ...draft, ticket: expired.ticket, allowSend: true }, 409)
    assert.equal(denied.error, 'RETRY_PREVIEW_EXPIRED')
  } finally {
    clock.mock.restore()
  }
  const plan = await mobile(preview, draft)
  assert.equal(plan.role, writer.id)
  assert.notEqual(plan.ticket, expired.ticket)
  const retry = { ...draft, ticket: plan.ticket, allowSend: true }
  await mobile(path, { ...draft, ticket: plan.ticket }, 403)
  for (const extra of [
    { assignment: { provider: 'ollama', model } },
    { provider: 'antigravity' },
    { model: 'unpublished' },
    { flags: ['--extra'] },
    { hooks: ['custom'] },
    { dir: 'another-project' },
    { profile: 'f'.repeat(64) },
    { profile: cloudProfile },
  ]) {
    await mobile(preview, { ...draft, ...extra }, 403)
    await mobile(path, { ...retry, ...extra }, 403)
  }
  assert.equal(calls.length, 2)
  assert.equal(store.list().length, 1)
  const { runId } = await mobile(path, retry)
  const child = await settle(runId)
  assert.equal(child.parentId, parent.id)
  assert.equal(child.input.localInference, true)
  assert.equal(store.get(parent.id).state, 'superseded')
  assert.equal(child.team!.roles.code.provider, 'ollama')
  assert.equal(child.team!.roles.code.model, model)
  assert.equal(child.team!.roles.plan.sourceAttempt, parent.team!.roles.plan.attemptId)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].model, model)
  assert.match(calls[2].instruction, /Which initial count/)
  assert.match(calls[2].instruction, /Use 2 and keep the public name/)
  assert.equal(child.state, 'proposal_ready', child.reason)
  const result = (await mobile(runId)).roles.find((r: { id: string }) => r.id === 'code')
  assert.equal(result.provider, 'ollama')
  assert.equal(result.model, model)
  assert.equal(await readFile(file, 'utf8'), original)
})

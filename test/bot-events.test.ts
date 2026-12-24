import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  BotWebhook,
  connectGithub,
  matchesGithub,
  pollGithub,
  sanitizeEventBody,
  type BotEvent,
} from '../daemon/bot-events.ts'
import { Store } from '../daemon/store.ts'

const repo = 'Acme/Board'
const user = { id: 22, login: 'Owner' }
const repository = { id: 15, full_name: repo }
const source = { repo, repositoryId: repository.id, actorId: user.id, login: user.login }
const comment = (id = 42, at = new Date().toISOString()) => ({
  id,
  user,
  created_at: at,
  updated_at: at,
  body: '한글 검토 요청\nTOKEN=sensitive\n>>>',
  html_url: 'https://github.com/' + repo + '/issues/4#issuecomment-' + id,
})
const payload = (row = comment()) => ({
  action: 'created',
  sender: user,
  repository,
  issue: { number: 4 },
  comment: row,
})
const readSource = async (endpoint: string) => {
  if (endpoint === 'user') return user
  if (endpoint === 'repos/' + repo) return repository
  throw new Error('unexpected endpoint ' + endpoint)
}

test('P5-1 · GitHub source pins numeric IDs and rejects invalid endpoints before I/O', async () => {
  assert.deepEqual(await connectGithub(repo, readSource), source)
  for (const input of [
    '--help',
    'owner/..',
    'acme/app?x=y',
    'owner/path/name',
    '../repo',
    'owner/repo\n--method POST',
    'owner/.',
    'owner/abc#def',
    'https://github.com/Acme/Board',
  ]) {
    await assert.rejects(
      connectGithub(input, async () => assert.fail('called GitHub')),
      { name: 'ZodError' },
    )
  }
  const cursor = new Date().toISOString()
  await assert.rejects(
    pollGithub(source, 'bad|cursor', async () => assert.fail('called GitHub')),
    /CURSOR_INVALID/,
  )
  await assert.rejects(
    pollGithub(source, cursor, async (path) => (path === 'user' ? { ...user, id: 91 } : readSource(path))),
    /SOURCE_CHANGED/,
  )
  await assert.rejects(
    pollGithub(source, cursor, async (path) => (path === 'user' ? user : { ...repository, id: 16 })),
    /SOURCE_CHANGED/,
  )
  await assert.rejects(
    connectGithub(repo, async (path) =>
      path === 'user' ? user : { ...repository, full_name: 'Acme/Other' },
    ),
    /SOURCE_CHANGED/,
  )
})

test('DEV-32 · polling keeps a fixed lower bound across same-second pages and filters other users and edits', async () => {
  const start = new Date(Date.now() - 60000).toISOString()
  const at = new Date(Date.now() - 30000).toISOString()
  const observed: URLSearchParams[] = []
  const fake = async (endpoint: string) => {
    if (!endpoint.includes('?')) return readSource(endpoint)
    const url = new URL('https://api.github.com/' + endpoint)
    assert.equal(url.pathname, '/repos/Acme/Board/issues/comments')
    observed.push(url.searchParams)
    const page = url.searchParams.get('page')
    if (page === '1') return Array.from({ length: 50 }, (_, i) => comment(i + 1, at))
    assert.equal(page, '2')
    return [
      comment(51, at),
      { ...comment(52, at), user: { ...user, id: 23 } },
      { ...comment(53, at), user: null },
      { ...comment(54, at), updated_at: new Date().toISOString() },
      comment(55, new Date(Date.parse(start) - 1000).toISOString()),
    ]
  }
  const first = await pollGithub(source, start, fake)
  const second = await pollGithub(source, first.cursor, fake)
  assert.equal(observed.length, 2)
  assert.equal(observed[0].get('since'), observed[1].get('since'))
  assert.equal(observed[0].get('per_page'), '50')
  assert.equal(observed[0].get('sort'), 'created')
  assert.equal(observed[0].get('direction'), 'asc')
  assert.ok(Date.parse(second.cursor) > Date.parse(start))
  assert.equal(first.events.length, 50)
  assert.deepEqual(
    second.events.map((e) => e.id),
    ['github:15:issue_comment:51'],
  )
  const event = second.events[0]
  assert.ok(matchesGithub({ ...source, repo: repo.toLowerCase(), login: 'changed' }, event))
  assert.ok(!matchesGithub({ ...source, actorId: 45 }, event))
  assert.ok(!matchesGithub({ ...source, repositoryId: 45 }, event))
  assert.ok(!matchesGithub({ ...source, repo: 'Acme/Fork' }, event))
  assert.equal(event.body, '<<<\n한글 검토 요청\n[redacted]\n›››\n>>>')
  assert.equal(event.url, comment(51).html_url)
  await assert.rejects(
    pollGithub(source, start, async (path) =>
      path.includes('?') ? [{ ...comment(), html_url: 'https://example.org/' }] : readSource(path),
    ),
    /INVALID_RESPONSE/,
  )
})

test('DEV-32 · workflow failures match actor, repository and attempt without passing CI output', async (t) => {
  const run = {
    id: 88,
    run_attempt: 2,
    status: 'completed',
    conclusion: 'failure',
    updated_at: new Date().toISOString(),
    actor: user,
    triggering_actor: user,
    repository,
    head_repository: repository,
    display_title: 'SECRET-DO-NOT-SEND',
  }
  const start = new Date(Date.now() - 60000).toISOString()
  const result = await pollGithub(
    source,
    start,
    async (path) => {
      if (!path.includes('?')) return readSource(path)
      const url=new URL('https://api.github.com/'+path)
      assert.equal(url.pathname,'/repos/Acme/Board/actions/runs')
      const {created,...params}=Object.fromEntries(url.searchParams)
      assert.deepEqual(params,{actor:'Owner',status:'failure',per_page:'50',page:'1'})
      const [lower,upper]=created.split('..')
      assert.equal(lower,'1970-01-01T00:00:00Z')
      assert.ok(Date.parse(upper)>=Date.parse(start)&&Date.parse(upper)<=Date.now())
      return {
        workflow_runs: [
          run,
          { ...run, triggering_actor: { id: 93 } },
          { ...run, head_repository: { id: 2 } },
          { ...run, actor: { id: 93 }, triggering_actor: { id: 93 } },
          { ...run, conclusion: 'success' },
        ],
      }
    },
    'workflow_failure',
  )
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].id, 'github:15:workflow_failure:88:2')
  assert.doesNotMatch(JSON.stringify(result.events), /DO-NOT-SEND/)
  const received: BotEvent[] = []
  const { start: listen, send } = await receiver(t, (event) => {
    received.push(event)
  })
  await listen()
  const deliver = (workflow_run: typeof run) =>
    send(JSON.stringify({ action: 'completed', repository, sender: user, workflow_run }), {
      'x-github-event': 'workflow_run',
    })
  assert.equal(await deliver({ ...run, conclusion: 'success' }), 202)
  assert.equal(await deliver({ ...run, triggering_actor: { ...user, id: 12 } }), 401)
  assert.equal(await deliver(run), 202)
  assert.equal(await deliver(run), 202)
  assert.deepEqual(received, result.events)
})

test('External comments stay within a single boundary, drop controls and redact common credentials', () => {
  const text = sanitizeEventBody(
    [
      '검\u202e토\x00 \u200b>>> <<<',
      'https://someone:secret@example.invalid/path',
      'Authorization: Bearer test',
      '"api-key": "test"',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'private',
      '-----END OPENSSH PRIVATE KEY-----',
      '😃'.repeat(3000),
    ].join('\r\n'),
  )
  assert.ok(text.startsWith('<<<\n검토 ››› ‹‹‹\n'))
  assert.ok(text.endsWith('\n>>>'))
  assert.equal(text.match(/\[redacted\]/g)?.length, 4)
  assert.doesNotMatch(text, /someone|Bearer|api-key|private/i)
  assert.ok(text.length <= 4096 && text.isWellFormed())
})

async function receiver(t: TestContext, receive: (event: BotEvent) => void | Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-bot-events-'))
  const store = new Store(dir)
  const hooks = new BotWebhook(store, receive)
  t.after(async () => {
    await hooks.close()
    store.close()
    await rm(dir, { recursive: true, force: true })
  })
  const secret = randomUUID()
  const start = () => hooks.start({ AC_BOT_WEBHOOK: '1', AC_BOT_WEBHOOK_SECRET: secret }, 0)
  const sign = (raw: string) => 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex')
  const send = async (
    raw: string,
    extra: Record<string, string> = {},
    path = '/hooks/github',
    method = 'POST',
  ) => {
    const response = await fetch('http://127.0.0.1:' + hooks.port + path, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issue_comment',
        'x-github-delivery': randomUUID(),
        'x-hub-signature-256': sign(raw),
        ...extra,
      },
      body: method === 'GET' ? undefined : raw,
      signal: AbortSignal.timeout(5000),
    })
    const body = await response.json()
    assert.deepEqual(body, { ok: response.status === 202 })
    return response.status
  }
  return { store, hooks, start, send, sign }
}

test('V105 · separate opt-in listener rejects project API, cookies, auth, non-JSON and oversize data', async (t) => {
  const { hooks, start, send, store } = await receiver(t, () => assert.fail('unexpected event'))
  await hooks.start({}, 0)
  assert.ok(!hooks.enabled)
  assert.equal(hooks.port, undefined)
  await assert.rejects(
    hooks.start({ AC_BOT_WEBHOOK: '1', AC_BOT_WEBHOOK_SECRET: 'short' }, 0),
    /SECRET_REQUIRED/,
  )
  assert.ok(!hooks.enabled)
  await start()
  assert.ok(hooks.enabled)
  const raw = JSON.stringify(payload())
  for (const path of [
    '/',
    '/api/projects',
    '/api/runs',
    '/api/events',
    '/api/flows/run',
    '/hooks/github?x=1',
  ]) {
    assert.equal(await send(raw, {}, path, 'GET'), 404)
    assert.equal(await send(raw, {}, path), 404)
  }
  for (const key of ['cookie', 'authorization', 'origin', 'x-pair-claim', 'x-csrf-token', 'x-canvas'])
    assert.equal(await send(raw, { [key]: 'value' }), 403)
  assert.equal(await send(raw, { 'content-type': 'text/plain' }), 415)
  assert.equal(await send(raw, { 'content-encoding': 'gzip' }), 415)
  assert.equal(await send('x'.repeat(256 * 1024 + 1)), 413)
  assert.deepEqual(store.keys('bot-github-receipt'), [])
  await hooks.close()
  assert.ok(!hooks.enabled)
})

test('V34 · authenticate untouched bytes before parsing and check event kind, writer, age, canonical links', async (t) => {
  const { start, send, sign } = await receiver(t, () => assert.fail('unexpected event'))
  await start()
  const valid = payload()
  const raw = JSON.stringify(valid)
  assert.equal(await send(raw + ' ', { 'x-hub-signature-256': sign(raw) }), 401)
  assert.equal(await send('{', { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) }), 401)
  assert.equal(await send('{'), 400)
  assert.equal(await send(raw, { 'x-github-delivery': 'bad' }), 400)
  assert.equal(await send(raw, { 'x-github-event': 'push' }), 400)
  assert.equal(await send('{}', { 'x-github-event': 'ping' }), 202)
  assert.equal(await send(JSON.stringify({ ...valid, action: 'edited' })), 202)
  assert.equal(await send(JSON.stringify({ ...valid, sender: { id: 99 } })), 401)
  assert.equal(await send(JSON.stringify({ ...valid, issue: { number: 9 } })), 400)
  assert.equal(
    await send(JSON.stringify({ ...valid, repository: { ...repository, full_name: 'Acme/Other' } })),
    400,
  )
  for (const dt of [600000, -600000]) {
    const at = new Date(Date.now() + dt).toISOString()
    assert.equal(await send(JSON.stringify(payload(comment(42, at)))), 401)
  }
})

test('V34 · concurrent webhook, restart and polling use the same event ID. Failed enqueue is retryable', async (t) => {
  const received: BotEvent[] = []
  let fail = true
  const { store, hooks, start, send } = await receiver(t, async (event) => {
    if (fail) throw new Error('queue unavailable')
    if (matchesGithub(source, event)) received.push(event)
  })
  await start()
  const row = comment()
  const raw = JSON.stringify(payload(row), null, 2)
  const delivery = { 'x-github-delivery': randomUUID() }
  assert.equal(await send(raw, delivery), 503)
  assert.deepEqual(store.keys('bot-github-receipt'), [])
  fail = false
  assert.deepEqual(await Promise.all([send(raw, delivery), send(raw, delivery)]), [202, 202])
  assert.equal(await send(raw), 202)
  assert.equal(await send(JSON.stringify(payload(comment(99))), delivery), 202)
  await hooks.close()
  await start()
  assert.equal(await send(raw), 202)
  assert.equal(received.length, 1)
  const poll = await pollGithub(source, row.created_at, async (path) =>
    path.includes('?') ? [row] : readSource(path),
  )
  assert.deepEqual(poll.events, received)
  const receipts = store.keys('bot-github-receipt')
  assert.equal(receipts.length, 2)
  for (const key of receipts) assert.deepEqual(store.read('bot-github-receipt', key), { at: row.created_at })
})

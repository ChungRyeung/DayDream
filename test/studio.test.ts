import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { PtyOptions } from '../daemon/conpty.ts'
import { withLocalInference } from '../daemon/provider-policy.ts'
import { registerStudio } from '../daemon/studio.ts'
import { port, Problem } from '../shared/contracts.ts'
import { mobileFixture } from './fixtures/mobile.ts'

const Fastify = createRequire(new URL('../daemon/package.json', import.meta.url))(
  'fastify',
) as () => Parameters<typeof registerStudio>[0]
const host = '127.0.0.1:' + port
const browser = { host, origin: 'http://' + host, 'sec-fetch-site': 'same-origin' }
const start = { role: 'code', cols: 90, rows: 23 }
const cursor = (id: string, after = 0) => ({ id, after })
const decode = (frame: { data: string }) => Buffer.from(frame.data, 'base64')

// Exercise the daemon's authentication and origin checks, without starting any provider.
test('studio routes require PC credentials and cannot be used via a forwarded request or automation', async (t) => {
  const { pc, api, close } = await mobileFixture()
  t.after(close)
  const payload = { owner: randomUUID(), cursors: [] }
  const read = (headers: Record<string, string>) =>
    pc.inject({ method: 'POST', url: '/api/studio/read', payload, headers })
  const headers = { ...browser, 'x-canvas': 'local-test' }
  assert.equal((await read(browser)).statusCode, 401)
  assert.equal((await read({ ...headers, 'x-forwarded-for': '127.0.0.1' })).statusCode, 403)
  assert.equal((await api('studio/read', payload, 403)).error, 'STUDIO_PC_ONLY')
  const response = await read(headers)
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.deepEqual(response.json(), [])
  const restricted = await withLocalInference(async () => await read(headers))
  assert.equal(restricted.statusCode, 403)
  assert.equal(restricted.json().error, 'STUDIO_PC_ONLY')
})

async function fixture(t: TestContext, prepare?: (o: PtyOptions) => Promise<void>) {
  const home = await mkdtemp(join(import.meta.dirname, 'ac-studio-'))
  const app = Fastify()
  const owner = randomUUID()
  const calls: PtyOptions[] = []
  const writes: Buffer[] = []
  const sizes: number[][] = []
  app.setErrorHandler((error, _, reply) => {
    if (error instanceof Problem) return reply.code(error.status).send({ error: error.message })
    if (error instanceof Error && error.name === 'ZodError')
      return reply.code(400).send({ error: 'INVALID_INPUT' })
    throw error
  })
  registerStudio(app, home, {
    spec: async (role) => ({ executable: 'mock', args: [role], env: {} }),
    open: async (o) => {
      const pid = 1000 + calls.push(o)
      await prepare?.(o)
      return {
        pid,
        write: (b) => writes.push(b),
        resize: (cols, rows) => sizes.push([cols, rows]),
        close: () => o.onExit(130),
      }
    },
  })
  t.after(async () => {
    await app.close()
    await rm(home, { recursive: true, force: true })
  })
  async function post(action: string, body: object, status = 200, headers: Record<string, string> = browser) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/studio/' + action,
      payload: { owner, ...body },
      headers,
    })
    assert.equal(response.statusCode, status, action + ' ' + response.json().error)
    return response.json()
  }
  const read = (...cursors: ReturnType<typeof cursor>[]) => post('read', { cursors })
  async function running(role = 'code') {
    const request = { ...start, role, ...(role === 'test' ? { claudePermission: true } : {}) }
    const { id } = await post('start', request)
    await t.waitFor(async () => assert.equal((await post('start', request)).state, 'running'))
    const proc = calls.find((o) => o.args[0] === role)!
    assert.ok(proc)
    return { id, proc }
  }
  return { app, post, read, running, calls, sizes, writes, home }
}

test('a Claude console requires a fresh product permission distinct from history consent', async t => {
  const { post, calls, running } = await fixture(t)
  const body = { ...start, role: 'test' }
  for (const request of [body, { ...body, conversation: { mode: 'new', consent: true } }])
    assert.equal((await post('start', request, 403)).error, 'CLAUDE_LAUNCH_PERMISSION_REQUIRED')
  await post('start', { ...body, claudePermission: 'yes' }, 400)
  assert.equal(calls.length, 0)
  const { id } = await running('test')
  await post('close', { id })
  await post('start', body, 403)
  assert.equal(calls.length, 1)
})

test('each console operation rejects other origins and recorded requests before processing any fields', async (t) => {
  const { post, calls } = await fixture(t)
  for (const action of ['start', 'read', 'input', 'resize', 'close']) {
    for (const headers of [
      { host },
      { ...browser, 'sec-fetch-site': 'cross-site' },
      { ...browser, origin: 'https://other.invalid' },
      { ...browser, 'x-canvas-recorded': '1' },
    ]) {
      assert.equal((await post(action, {}, 403, headers)).error, 'STUDIO_PC_ONLY')
    }
  }
  for (const field of [
    { args: ['shell'] },
    { cwd: 'C:\\' },
    { env: {} },
    { executable: 'anything' },
    { model: 'other' },
    { role: 'shell' },
    { cols: 421 },
    { rows: 0 },
  ]) {
    await post('start', { ...start, ...field }, 400)
  }
  assert.equal(calls.length, 0)
})

test('a tab can reopen its own role but cannot read, resize, write to, or close another tab’s PTY', async (t) => {
  const { post, calls, running, sizes, writes } = await fixture(t)
  const { id, proc } = await running()
  proc.onData(Buffer.from('private'))
  assert.equal((await post('start', start)).id, id)
  assert.equal(calls.length, 1)
  const owner = randomUUID()
  const other = await post('start', { ...start, owner })
  assert.notEqual(other.id, id)
  await post('read', { owner, cursors: [cursor(other.id), cursor(id)] }, 404)
  await post('input', { id, owner, data: 'wrong', sequence: 1 }, 404)
  await post('resize', { id, owner, cols: 50, rows: 12 }, 404)
  await post('close', { id, owner }, 404)
  assert.equal(proc.signal?.aborted, false)
  assert.deepEqual(writes, [])
  assert.deepEqual(sizes, [])
})

test('four panes use independent byte cursors and preserve split UTF-8 and VT control sequences', async (t) => {
  const { running, read, calls } = await fixture(t)
  const panes = []
  for (const role of ['plan', 'code', 'test', 'review']) panes.push(await running(role))
  assert.equal(new Set(calls.map((o) => o.cwd)).size, 4)
  const bytes = Buffer.from('\x1b[32m안녕\x1b[0m')
  const cursors = panes.map(({ id }) => cursor(id))
  for (const { proc } of panes) proc.onData(bytes.subarray(0, 6))
  const frames = await read(...cursors)
  assert.deepEqual(
    frames.map((f: { provider: string }) => f.provider),
    ['ollama', 'codex', 'claude', 'codex'],
  )
  assert.deepEqual(
    frames.map((f: { id: string }) => f.id),
    panes.map((p) => p.id),
  )
  const pending = read(...panes.map(({ id }) => cursor(id, 1)))
  panes[2].proc.onData(bytes.subarray(6))
  const next = await pending
  assert.deepEqual(
    next.map((f: { cursor: number }) => f.cursor),
    [1, 1, 2, 1],
  )
  assert.equal(next[0].data, '')
  assert.deepEqual(Buffer.concat([decode(frames[2]), decode(next[2])]), bytes)
})

test('input retries deliver exactly once, gaps are rejected and size updates reach the PTY', async (t) => {
  const { post, running, writes, sizes } = await fixture(t)
  const { id } = await running()
  const input = { id, data: '한글\r', sequence: 1 }
  await post('input', { ...input, data: '' }, 400)
  await post('input', { ...input, data: 'x'.repeat(8193) }, 400)
  await post('input', { ...input, sequence: 2 }, 409)
  for (let i = 0; i < 2; i++) assert.deepEqual(await post('input', input), { sequence: 1 })
  await post('input', { ...input, data: 'different' }, 409)
  await post('input', { ...input, sequence: 2, data: '\x03' })
  assert.equal((await post('input', input, 409)).error, 'TERMINAL_STALE')
  assert.deepEqual(writes, [Buffer.from(input.data), Buffer.from([3])])
  await post('resize', { id, cols: 5, rows: 8 }, 400)
  await post('resize', { id, cols: 144, rows: 44 })
  assert.deepEqual(sizes, [[144, 44]])
  const reopened = await post('start', start)
  assert.deepEqual([reopened.cols, reopened.rows, reopened.input], [144, 44, 2])
})

test('resizing a pane while it opens applies the latest dimensions to the real session', async (t) => {
  const gate = Promise.withResolvers<void>()
  const { post, running, sizes, calls } = await fixture(t, () => gate.promise)
  try {
    const { id } = await post('start', start)
    await t.waitFor(() => assert.equal(calls.length, 1))
    await post('input', { id, sequence: 1, data: 'x' }, 409)
    await post('resize', { id, cols: 111, rows: 20 })
    await post('resize', { id, cols: 130, rows: 31 })
  } finally {
    gate.resolve()
  }
  await running()
  assert.deepEqual(sizes, [[130, 31]])
})

test('pending reads are bounded and wake together when the PTY produces output', async (t) => {
  const { post, read, running } = await fixture(t)
  const { id, proc } = await running()
  const pending = Array.from({ length: 3 }, () => read(cursor(id)))
  try {
    const overflow = await post('read', { cursors: [cursor(id)] }, 429)
    assert.equal(overflow.error, 'TERMINAL_BUSY')
  } finally {
    proc.onData(Buffer.from('ready'))
  }
  for (const [frame] of await Promise.all(pending)) assert.equal(decode(frame).toString(), 'ready')
})

test('a parked CLI revokes pending reads, restores current dimensions and consumes the lease once',async t=>{
  const {post,running,sizes,read}=await fixture(t)
  const {id,proc}=await running()
  const waiting=post('read',{cursors:[cursor(id)]},404)
  const {lease}=await post('park',{id})
  assert.equal((await waiting).error,'TERMINAL_GONE')
  proc.onData(Buffer.from('while away'))
  await post('read',{cursors:[cursor(id)]},404)
  const reconnect={...start,lease,cols:98,rows:28}
  const restored=await post('reconnect',reconnect)
  assert.deepEqual([restored.id,restored.cols,restored.rows],[id,98,28])
  assert.deepEqual(sizes,[[98,28]])
  await post('reconnect',reconnect,409)
  assert.equal(decode((await read(cursor(id)))[0]).toString(),'while away')
})

test('partial reads report only revoked cursor IDs during a handoff and still serve other terminals',async t=>{
  const {post,running}=await fixture(t)
  const first=await running()
  const second=await running('test')
  const body={partial:true,cursors:[cursor(first.id),cursor(second.id)]}
  const pending=post('read',body)
  await post('park',{id:first.id})
  const expired={...cursor(first.id),expired:true}
  assert.deepEqual((await pending)[0],expired)
  first.proc.onData(Buffer.from('private'))
  second.proc.onData(Buffer.from('ready'))
  const frames=await post('read',body)
  assert.deepEqual(frames[0],expired)
  assert.equal(decode(frames[1]).toString(),'ready')
  assert.deepEqual(await post('read',{...body,owner:randomUUID()}),body.cursors.map(c=>({...c,expired:true})))
})

test('exited parked sessions free the eight-console limit without waiting for the lease timeout',async t=>{
  const {post,running}=await fixture(t)
  const {id,proc}=await running()
  const {lease}=await post('park',{id})
  for(let i=0;i<7;i++)await post('start',{...start,owner:randomUUID()})
  await post('start',start,409)
  proc.onExit(0)
  await post('reconnect',{...start,lease},409)
  const next=await post('start',start)
  assert.notEqual(next.id,id)
})

test('output retention reports gaps and paginates queued chunks without duplication', async (t) => {
  const { running, read } = await fixture(t)
  const { id, proc } = await running()
  // Each 32 KiB block gets its own sequence. Evict the first block, then
  // drain the remaining pages before exercising the 256-block limit.
  const block = 32 * 1024
  const output = Buffer.alloc(1024 * 1024 + 1)
  for (let i = 0; i < output.length; i += block) output.fill(i / block, i, Math.min(i + block, output.length))
  proc.onData(output)
  let [tail] = await read(cursor(id))
  assert.equal(tail.skipped, true)
  assert.equal(decode(tail).length, 128 * 1024)
  const pages = [decode(tail)]
  while (tail.more) {
    const [next] = await read(cursor(id, tail.cursor))
    assert.equal(next.skipped, false)
    assert.ok(next.cursor > tail.cursor && next.cursor <= 33)
    const bytes = decode(next)
    assert.ok(bytes.length > 0 && bytes.length <= 128 * 1024)
    pages.push(bytes)
    tail = next
  }
  assert.equal(tail.cursor, 33)
  assert.deepEqual(Buffer.concat(pages), output.subarray(block))
  for (let n = 0; n < 260; n++) proc.onData(Buffer.from([n % 256]))
  const [first] = await read(cursor(id, tail.cursor))
  const [last] = await read(cursor(id, first.cursor))
  assert.equal(first.skipped, false)
  assert.equal(first.more, true)
  assert.equal(first.cursor, tail.cursor + 256)
  assert.equal(last.skipped, false)
  assert.equal(last.more, false)
  assert.equal(last.cursor, tail.cursor + 260)
  assert.deepEqual(
    Buffer.concat([decode(first), decode(last)]),
    Buffer.from(Array.from({ length: 260 }, (_, i) => i % 256)),
  )
})

test('exit keeps final output until close, rejects further input and clears private working directories', async (t) => {
  const { running, post, read, home } = await fixture(t)
  for (const exit of [0, 7]) {
    const { id, proc } = await running(exit ? 'test' : 'code')
    proc.onData(Buffer.from('done'))
    proc.onExit(exit)
    const [final] = await read(cursor(id))
    assert.equal(final.state, exit ? 'failed' : 'exited')
    assert.equal(final.exit, exit)
    assert.equal(decode(final).toString(), 'done')
    assert.equal((await post('input', { id, data: 'x', sequence: 1 }, 409)).error, 'TERMINAL_CLOSED')
    await post('close', { id })
    assert.equal((await post('read', { cursors: [cursor(id)] }, 404)).error, 'TERMINAL_GONE')
  }
  assert.deepEqual(await readdir(home), [])
})

test('startup failures are redacted and cancellation during startup drains the session', async (t) => {
  const { post, calls, home, read } = await fixture(t, async (o) => {
    if (o.args[0] === 'code') throw Error('private path and account')
    if (o.signal?.aborted) return
    await new Promise<void>((resolve) => o.signal!.addEventListener('abort', () => resolve(), { once: true }))
  })
  const failed = await post('start', start)
  const [frame] = await read(cursor(failed.id))
  assert.equal(frame.state, 'failed')
  assert.equal(frame.reason, 'PTY_START_FAILED')
  assert.doesNotMatch(JSON.stringify(frame), /private path/)
  await post('close', { id: failed.id })
  const { id } = await post('start', { ...start, role: 'test', claudePermission:true })
  await t.waitFor(() => assert.equal(calls.length, 2))
  await post('close', { id })
  assert.equal(calls[1].signal?.aborted, true)
  assert.deepEqual(await readdir(home), [])
})

test('abandoned consoles expire while active tabs keep their panes', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  const { post, running } = await fixture(t)
  const idle = await running()
  const active = await running('test')
  t.mock.timers.tick(90000)
  await post('resize', { id: active.id, cols: 80, rows: 12 })
  t.mock.timers.tick(45000)
  assert.equal(idle.proc.signal?.aborted, true)
  assert.equal(active.proc.signal?.aborted, false)
})

test('pool limit is enforced, explicit close frees capacity, and server shutdown aborts every pane', async (t) => {
  const { post, calls, home, app } = await fixture(t)
  const { id } = await post('start', start)
  for (let i = 0; i < 7; i++) await post('start', { ...start, owner: randomUUID() })
  assert.equal((await post('start', { ...start, role: 'plan' }, 409)).error, 'TERMINAL_LIMIT')
  await t.waitFor(() => assert.equal(calls.length, 8))
  await post('close', { id })
  await post('start', { ...start, role: 'plan' })
  await t.waitFor(() => assert.equal(calls.length, 9))
  await app.close()
  assert.ok(calls.every((o) => o.signal?.aborted))
  assert.deepEqual(await readdir(home), [])
})

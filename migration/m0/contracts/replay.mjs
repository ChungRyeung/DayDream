// All I/O here is local and synthetic. No listener, real CLI or project is opened.
import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { Store } from '../../../daemon/store.ts'
import { registerStudio } from '../../../daemon/studio.ts'
import { port } from '../../../shared/contracts.ts'
import { terminalReader, writeTerminalFrame } from '../../../web/studio.js'

const Fastify = createRequire(new URL('../../../daemon/package.json', import.meta.url))('fastify')

// The old response arrives after the new connection has already supplied a frame.
async function reconnect() {
  const slot = { id: 'tty', epoch: 1, cursor: 0, state: 'running' }
  const stale = Promise.withResolvers()
  const events = []
  const reader = terminalReader({
    targets: () => [slot],
    read: async batch => slot.epoch === 1 ? stale.promise : batch,
    receive: s => { events.push('received-' + s.epoch); s.state = 'exited' },
    expired: () => events.push('expired'),
    delay: async () => {},
  })
  reader.pump()
  slot.epoch = 2
  reader.pump()
  await setImmediate()
  stale.resolve([{ id: slot.id, after: 0, expired: true }])
  await setImmediate()
  reader.reset()
  return events
}

async function splitFrames(dir, { text, splitAt, input }) {
  const app = Fastify()
  const writes = []
  let host
  const owner = '23f3d042-bc27-48eb-8c74-615ba546c11a'
  const backend = {
    spec: async () => ({ executable: 'fixture', args: [], env: {} }),
    open: async options => {
      host = options
      return {
        pid: 1,
        write: bytes => writes.push(bytes.toString('utf8')),
        resize: () => {},
        close: () => options.onExit(0),
      }
    },
  }
  registerStudio(app, dir, backend)
  async function post(action, data) {
    const response = await app.inject({
      method: 'POST', url: '/api/studio/' + action, payload: { owner, ...data },
      headers: { origin: 'http://127.0.0.1:' + port, 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(response.statusCode, 200, action + ': ' + response.body)
    return response.json()
  }
  try {
    const start = { role: 'code', cols: 90, rows: 23 }
    let state = await post('start', start)
    for (let i = 0; i < 100 && state.state === 'starting'; i++) {
      await setTimeout(10)
      state = await post('start', start)
    }
    assert.equal(state.state, 'running')
    const { id } = state
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const chunks = []
    const slot = {
      epoch: 2, replayThrough: 2, cursor: 0,
      term: { write(data, done) { chunks.push(decoder.decode(data, { stream: true })); done?.() } },
    }
    const bytes = Buffer.from(text)
    const ready = []
    for (const block of [bytes.subarray(0, splitAt), bytes.subarray(splitAt)]) {
      host.onData(block)
      const [frame] = await post('read', { cursors: [{ id, after: slot.cursor }] })
      assert.equal(frame.skipped, false)
      slot.cursor = frame.cursor
      writeTerminalFrame(slot, frame, s => ready.push(s.cursor))
    }
    assert.equal(decoder.decode(), '')
    const sequence = []
    for (const msg of input) sequence.push((await post('input', { id, ...msg })).sequence)
    return { chunks, ready, sequence, writes }
  } finally {
    await app.close()
  }
}

// Suppress the reply, reopen the disposable DB, then query before handling
// a delayed duplicate. The action callback only counts simulated effects.
function lostReply(dir, { key, runId, body }) {
  let starts = 0
  const start = () => { starts++; return { id: runId } }
  const first = new Store(dir)
  try {
    assert.ok(first.claim(key, 'apply', runId, body, start).fresh)
    first.tx(() => first.settleJournal(key, { id: 'fixture-receipt', runId, state: 'applied' }))
  } finally {
    first.close()
  }
  const second = new Store(dir)
  try {
    const status = second.receipt(key).status
    const replay = second.claim(key, 'apply', runId, body, start)
    return { status, replayStatus: replay.receipt.status, fresh: replay.fresh, starts }
  } finally {
    second.close()
  }
}

export async function replay(input) {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'dd-u9-'))
  try {
    const epochs = await reconnect()
    const frames = await splitFrames(scratch.path, input.pty)
    const receipt = lostReply(scratch.path, input.apply)
    return { epochs, frames, receipt }
  } finally {
    scratch.remove()
  }
}

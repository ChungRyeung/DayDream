// Synthetic offline replay only. No listener, CLI, workflow attachment or new authorization.
// Run from DayDream with: node migration/m0/vt/observe.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { registerStudio } from '../../../daemon/studio.ts'
import { port } from '../../../shared/contracts.ts'

const Fastify = createRequire(new URL('../../../daemon/package.json', import.meta.url))('fastify')
const { input, expected } = JSON.parse(
  readFileSync(new URL('../contracts/v1.0.0.json', import.meta.url), 'utf8'),
).cases.U9
const app = Fastify()
const owner = '23f3d042-bc27-48eb-8c74-615ba546c11a'
let host
const effects = { opens: 0, writes: 0, resizes: 0, closes: 0 }
const unchanged = { opens: 1, writes: 0, resizes: 0, closes: 0 }
using home = mkdtempDisposableSync(join(tmpdir(), 'dd-observe-'))
registerStudio(app, home.path, {
  spec: async () => ({ executable: 'synthetic', args: [], env: {} }),
  open: async options => {
    effects.opens++
    host = options
    return {
      pid: 1,
      write() { effects.writes++ },
      resize() { effects.resizes++ },
      close() { effects.closes++; options.onExit(0) },
    }
  },
})

async function post(action, body) {
  const response = await app.inject({
    method: 'POST', url: '/api/studio/' + action, payload: { owner, ...body },
    headers: { origin: 'http://127.0.0.1:' + port, 'sec-fetch-site': 'same-origin' },
  })
  assert.equal(response.statusCode, 200, action)
  return response.json()
}

try {
  // The fixture creates one standalone fake PTY. All observer traffic is read-only.
  const { id } = await post('start', { role: 'code', cols: 90, rows: 23 })
  for (let i = 0; !host && i < 100; i++) await setTimeout(10)
  assert.ok(host)
  const read = async after => {
    const [f] = await post('read', { cursors: [{ id, after }], partial: true })
    assert.equal(f.id, id)
    assert.equal(f.after, after)
    assert.equal(f.state, 'running')
    assert.equal(f.role, 'code')
    assert.equal(f.input, 0)
    assert.deepEqual(effects, unchanged)
    return [f.id, f.role, f.after, f.cursor, f.skipped, f.more, Buffer.from(f.data, 'base64').toString('hex')].join('\t')
  }
  const bytes = Buffer.from(input.pty.text)
  host.onData(bytes.subarray(0, input.pty.splitAt))
  const head = await read(0)
  const sibling = await read(0)
  host.onData(bytes.subarray(input.pty.splitAt))
  const tail = await read(1)
  const delayed = await read(1)
  const replay = await read(0)

  // Only fixture fields go to the local Rust test executable. No owner or auth data.
  const output = execFileSync('cargo', [
    'run', '--offline', '--locked', '--quiet', '--manifest-path', 'native/Cargo.toml',
    '-p', 'dd-observer', '--example', 'observe',
  ], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)), windowsHide: true,
    input: [head, sibling, tail, delayed, replay].join('\n') + '\n',
    timeout: 60_000, encoding: 'utf8',
  })
  const [first, last] = expected.frames.chunks
  const [ready] = expected.frames.ready
  assert.deepEqual(output.trimEnd().split(/\r?\n/), [
    '1\tfalse\t' + first, '1\tfalse\t' + first, ready + '\ttrue\t' + last, ready + '\ttrue\t' + last,
  ])
  assert.equal(await read(0), replay)
  console.log(JSON.stringify({ synthetic: true, observers: 2, reconnected: 1, ...effects, replayThrough: ready }))
} finally {
  await app.close()
}

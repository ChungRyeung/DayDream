import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { port, type AgentRole } from '../shared/contracts.ts'
import type { Engine } from '../daemon/engine.ts'
import type { Profile } from '../daemon/provider-types.ts'
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { localBinary } from '../daemon/native-pipe.ts'

const options = {
  skip: process.platform !== 'win32' || process.arch !== 'x64' ||
    !existsSync(new URL('../dist/DayDream-Pty-windows-x64.exe', import.meta.url)),
  timeout: 20000,
}
const managed = { ...options, skip: options.skip || process.env.DAYDREAM_M6 !== '1' }

function files(t: TestContext) {
  const cwd = mkdtempSync(join(import.meta.dirname, 'pty-등록 시험-'))
  const marker = join(cwd, 'started')
  t.after(() => {
    if (existsSync(marker)) unlinkSync(marker)
    rmdirSync(cwd)
  })
  return {
    opts: {
      executable: process.execPath, cwd, cols: 80, rows: 25,
      env: { SystemRoot: process.env.SystemRoot },
      args: ['-e', "require('node:fs').writeFileSync('started',String(process.pid));process.exitCode=23"],
    }, marker,
  }
}

async function staged(t: TestContext) {
  const { opts, marker } = files(t)
  const worker = spawn(localBinary('Pty'), [], {
    stdio: 'pipe', windowsHide: true, cwd: opts.cwd, env: opts.env,
  })
  const done = Promise.withResolvers<number | null>()
  worker.once('close', done.resolve)
  worker.stdin.on('error', () => {})
  t.after(async () => {
    worker.stdin.end()
    await done.promise
  })
  const field = (s: string) => {
    const b = Buffer.from(s, 'utf16le'), n = Buffer.alloc(4)
    n.writeUInt32LE(b.length)
    return Buffer.concat([n, b])
  }
  let status: Buffer = Buffer.alloc(0)
  worker.stdout.resume()
  worker.stderr.on('data', (b: Buffer) => { status = Buffer.concat([status, b]) })
  worker.stdin.write(Buffer.concat([
    field(opts.executable), field([opts.executable, ...opts.args].map(s => '"' + s + '"').join(' ')),
    field(opts.cwd), field('SystemRoot=' + opts.env.SystemRoot + '\0\0'),
    Buffer.from([opts.cols, 0, opts.rows, 0]),
  ]))
  await t.waitFor(() => assert.equal(status.length, 8))
  assert.equal(status.toString('ascii', 0, 4), 'ACP1')
  const pid = status.readUInt32LE(4)
  assert.ok(pid > 0)
  process.kill(pid, 0)
  await wait(180)
  assert.equal(existsSync(marker), false, 'child must remain suspended until registration')
  return { worker, done: done.promise, pid, marker, status: () => status }
}

test('M6 ConPTY gates first instruction on enrollment and PC acknowledgement', options, async t => {
  const s = await staged(t)
  s.worker.stdin.write(Buffer.from([4]))
  assert.equal(await s.done, 0)
  assert.equal(s.status().length, 16)
  assert.equal(s.status().toString('ascii', 8, 12), 'RUN!')
  assert.equal(s.status().readUInt32LE(12), 23)
  assert.equal(readFileSync(s.marker, 'utf8'), String(s.pid))
})

for (const [event, bytes, expected] of [
  ['parent EOF', [], 43], ['cancellation', [3], 43], ['input before approval', [1, 1, 0, 0, 0, 4], 44],
] as const) {
  test('M6 ConPTY withholds launch on ' + event, options, async t => {
    const s = await staged(t)
    s.worker.stdin.end(Buffer.from(bytes))
    assert.equal(await s.done, expected)
    assert.equal(existsSync(s.marker), false)
    assert.equal(s.status().length, 8)
    assert.throws(() => process.kill(s.pid, 0), { code: 'ESRCH' })
  })
}

test('M6 rejected registration closes the suspended process without invoking its command', managed, async t => {
  const { openPty } = await import('../daemon/conpty.ts')
  const { opts, marker } = files(t)
  let pid = 0
  await assert.rejects(openPty({
    ...opts, onRegister: n => { pid = n; throw Error('registration rejected') },
    onData: () => assert.fail(), onExit: () => assert.fail(), onUncertainExit: () => assert.fail(),
  }), { code: 'PTY_REGISTRATION_FAILED' })
  assert.ok(pid > 0)
  assert.equal(existsSync(marker), false)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('M6 suspends a JS CLI if its script changed during process registration', managed, async t => {
  const { openPty, terminalPin } = await import('../daemon/conpty.ts')
  const { opts, marker } = files(t)
  const file = join(opts.cwd, 'cli.cjs')
  writeFileSync(file, opts.args[1])
  const args = [file]
  try {
    const targetPin = terminalPin(opts.executable, args)
    await assert.rejects(openPty({
      ...opts, args, targetPin,
      onRegister: () => writeFileSync(file, opts.args[1] + '\n// changed'),
      onData: () => assert.fail(), onExit: () => assert.fail(), onUncertainExit: () => assert.fail(),
    }), { code: 'PTY_PROFILE_CHANGED' })
    assert.equal(existsSync(marker), false)
  } finally { unlinkSync(file) }
})

test('M6 ConPTY cancels during registration without starting a second session', managed, async t => {
  const { openPty } = await import('../daemon/conpty.ts')
  const { opts, marker } = files(t)
  const controller = new AbortController()
  let observed = 0
  await assert.rejects(openPty({
    ...opts, signal: controller.signal,
    onRegister: () => { observed++; controller.abort() },
    onData: () => assert.fail(), onExit: () => assert.fail(), onUncertainExit: () => assert.fail(),
  }), { code: 'CANCELLED' })
  assert.equal(observed, 1)
  assert.equal(existsSync(marker), false)
})

test('M6 uncertain exit retains the session slot and its scratch folder', managed, async t => {
  const { registerStudio } = await import('../daemon/studio.ts')
  const { resources } = await import('../daemon/resource-policy.ts')
  const fastify = createRequire(new URL('../daemon/package.json', import.meta.url))('fastify') as
    () => Parameters<typeof registerStudio>[0]
  const app = fastify()
  const home = mkdtempSync(join(import.meta.dirname, 'pty-lost-'))
  const engine = { store: { find: () => undefined } } as unknown as Engine
  const owner = randomUUID(), host = '127.0.0.1:' + port
  let cwd = ''
  t.after(async () => {
    await app.close()
    if (cwd && existsSync(cwd)) rmdirSync(cwd)
    rmdirSync(home)
  })
  registerStudio(app, home, {
    spec: async () => ({ executable: 'fixture', args: [], env: {} }),
    open: async o => {
      cwd = o.cwd
      o.onRegister?.(123)
      o.onUncertainExit?.()
      o.onExit(-1)
      return { pid: 123, close() {}, resize() {}, write() {} }
    },
  }, engine)
  const start = () => app.inject({
    method: 'POST', url: '/api/studio/start', payload: { owner, role: 'code', cols: 80, rows: 20 },
    headers: { host, origin: 'http://' + host, 'sec-fetch-site': 'same-origin' },
  })
  assert.equal((await start()).statusCode, 200)
  await t.waitFor(async () => assert.equal((await start()).json().reason, 'PTY_LOST'))
  assert.ok(existsSync(cwd))
  assert.equal(resources(engine.store).snapshot().active.filter(x => x.kind === 'session').length, 1)
})

for (const abort of [false, true]) {
  test('M6 workflow waits for terminal job drain before ' + (abort ? 'cancellation' : 'reissue'), managed, async () => {
    const { WorkflowTTY, Reissue } = await import('../daemon/workflow-tty.ts')
    const controller = new AbortController()
    const tty = new WorkflowTTY()
    const role = { id: 'fix', attemptId: randomUUID(), provider: 'codex', state: 'queued' } as AgentRole
    const profile: Profile = { provider: 'codex', auth: 'chatgpt', available: true, local: false,
      models: ['test'], profileId: 'fixture', version: '1', reasons: [] }
    tty.rearm(role, true)
    const pending = tty.invoke(role, {
      cwd: import.meta.dirname, model: 'test', files: [{ path: 'f.ts', content: 'export const n=1' }],
      instruction: 'Update f.', signal: controller.signal, onSession() {},
    }, async () => assert.fail('no external dispatch'), true, true, profile)
    const turn = tty.snapshot(true).turns[0]
    const target = { runId: randomUUID(), role: turn.role, attempt: turn.attempt, call: turn.call }
    const stopping = Promise.withResolvers<void>()
    const done = Promise.withResolvers<void>()
    tty.bind(target, randomUUID(), () => { stopping.resolve(); return done.promise })
    let settled = false
    const result = pending.then(() => assert.fail('unexpected completion'), e => { settled = true; return e })
    tty.restart(target, 'retry', true)
    await stopping.promise
    await wait(20)
    assert.equal(settled, false)
    if (abort) controller.abort(Error('cancelled while draining'))
    done.resolve()
    const error = await result
    if (abort) assert.equal(error.message, 'cancelled while draining')
    else assert.ok(error instanceof Reissue)
    assert.equal(tty.snapshot(true).turns.length, 0)
  })
}

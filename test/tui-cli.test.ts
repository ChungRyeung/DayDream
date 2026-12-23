import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setImmediate as next } from 'node:timers/promises'
import test from 'node:test'
import { Dashboard, summary, tui } from '../cli/tui.ts'
import { plain, type RunView } from '../cli/tui-view.ts'
import type { Client } from '../cli/tui-actions.ts'
import { validateLease, editorEnv } from '../cli/manual.ts'
import { runCli, exitCode } from '../cli/main.ts'
import { commands, exits } from '../cli/commands.ts'

function core() {
  const paths: string[] = []
  const client: Client = {
    async api<T>(path: string) {
      paths.push(path)
      if (path === '/health') return { features: ['single'], version: 'test', ready: true, active: 0 } as T
      if (path === '/runs' || path === '/events?after=0') return [] as T
      throw Error('unexpected ' + path)
    },
    async send() {
      throw Error('write attempted')
    },
  }
  return { client, paths }
}
class Terminal extends EventEmitter {
  isRaw = false
  isTTY = true
  columns = 80
  rows = 24
  transcript = ''
  paused = true
  isPaused() {
    return this.paused
  }
  resume() {
    this.paused = false
    return this
  }
  pause() {
    this.paused = true
    return this
  }
  setRawMode(value: boolean) {
    this.isRaw = value
    return this
  }
  write(value: string) {
    this.transcript += value
    return true
  }
}

test('V36 · resize, q, raw Ctrl+C, signal and input error restore the terminal, keep daemon running', async () => {
  for (const event of ['q', 'interrupt', 'signal', 'error']) {
    const { client, paths } = core()
    const term = new Terminal()
    const before = process.listenerCount('SIGTERM')
    const showing = tui(client, term as unknown as NodeJS.ReadStream, term as unknown as NodeJS.WriteStream)
    await next()
    assert.equal(term.isRaw, true)
    assert.match(term.transcript, /\x1b\[\?1049h/)
    term.columns = 30
    term.emit('resize')
    assert.match(term.transcript, /창을 넓혀/)
    term.columns = 90
    term.emit('resize')
    term.emit('data', Buffer.from('?'))
    assert.match(term.transcript, /도움말/)
    if (event === 'error') term.emit('error', Error('disconnect'))
    else if (event === 'signal') process.emit('SIGTERM', 'SIGTERM')
    else term.emit('data', event === 'q' ? 'q' : '\x03')
    if (event === 'error') await assert.rejects(showing, /disconnect/)
    else await showing
    assert.match(term.transcript, /\x1b\[\?25h\x1b\[\?1049l$/)
    assert.equal(term.isRaw, false)
    assert.equal(term.paused, true)
    assert.equal(term.listenerCount('data'), 0)
    assert.equal(term.listenerCount('resize'), 0)
    assert.equal(process.listenerCount('SIGTERM'), before)
    assert.deepEqual(paths, ['/health', '/events?after=0', '/runs'])
  }
  assert.equal(plain('\x1b[2Jab\x1b[?25l\u202ec'), 'abc')
})
test('V36 · core --json and dashboard skip unsupported bot routes', async (t) => {
  const { client, paths } = core()
  const log: string[] = []
  t.mock.method(console, 'log', (line: string) => log.push(line))
  await runCli(['--json'], async () => client)
  assert.deepEqual(JSON.parse(log[0]), await summary(client))
  const dashboard = new Dashboard(client, async () => assert.fail())
  await dashboard.refresh()
  assert.equal(dashboard.s.offline, false)
  assert.ok(!paths.some((p) => p.includes('bot')))
})
test('V62 · pipe no-args prints usage without raw mode or any action, deprecated undo only prints recovery guidance', () => {
  function cli(...argv: string[]) {
    return spawnSync(process.execPath, ['cli/main.ts', ...argv], {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      input: '\x02ay',
      timeout: 30000,
    })
  }
  const help = cli()
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /^DayDream /)
  assert.match(help.stdout, /daydream\.cmd tui/)
  assert.equal(cli('tui').stdout, help.stdout)
  assert.equal(cli('tui', 'invalid').status, 2)
  assert.match(cli('--version').stdout, /^DayDream \d+\.\d+\.\d+\s*$/)
  assert.match(help.stdout, /Ctrl\+B/)
  assert.doesNotMatch(help.stdout, /\x1b/)
  const undo = cli('undo', '--recover')
  assert.equal(undo.status, 2)
  assert.match(undo.stderr, /daydream\.cmd recover/)
  assert.equal(new Set(commands.map((c) => c.command)).size, 32)
  assert.equal(exits.length, 7)
  assert.deepEqual(
    [
      'FAILED',
      'INVALID_INPUT',
      'STALE_CONFIRMATION',
      'DIRECT_CONSENT_REQUIRED',
      'DAEMON_OFFLINE',
      'RECOVERY_REQUIRED',
    ].map((code) => exitCode(code)),
    [1, 2, 3, 4, 5, 6],
  )
})
test('shell and editor require manual, uncollected, single handoff attempt', () => {
  assert.deepEqual(
    editorEnv({
      Path: 'p',
      SystemRoot: 'windows',
      AC_OPENAI_API_KEY: 'x',
      AC_BOT_WEBHOOK_SECRET: 'x',
      ac_token: 'x',
      NODE_OPTIONS: 'x',
      OPENAI_API_KEY: 'x',
      VSCODE_IPC_HOOK_CLI: 'x',
    }),
    { Path: 'p', SystemRoot: 'windows' },
  )
  const r = { state: 'waiting_handoff', route: { provider: 'manual' }, attemptId: randomUUID() } as RunView
  validateLease(r)
  validateLease(r, 'single')
  validateLease(r, r.attemptId)
  assert.throws(() => validateLease(r, 'other'), /UNKNOWN_ROLE/)
  assert.throws(() => validateLease({ ...r, collected: true }), /NOT_IN_HANDOFF/)
  assert.throws(() => validateLease({ ...r, state: 'running' }), /NOT_IN_HANDOFF/)
  assert.throws(() => validateLease({ ...r, team: {} as never }), /NOT_IN_HANDOFF/)
})
test('direct API requires explicit model and plan confirmation, no paid flag in previews or implicit --send', async (t) => {
  const planHash = 'b'.repeat(64),
    provider = 'openai-api',
    model = 'paid-model',
    profile = 'openai.responses.paid.v1'
  const writes: object[] = []
  const output: string[] = []
  const log = (s: string) => output.push(s)
  t.mock.method(console, 'log', log)
  t.mock.method(console, 'error', log)
  const client: Client = {
    async api<T>(url: string, body?: object) {
      assert.ok(body && !('allowPaid' in body))
      if (url === '/preview')
        return { root: process.cwd(), baseHash: 'a'.repeat(64), send: [], testOnly: [] } as T
      assert.equal(url, '/plan')
      return {
        context: {
          route: { provider, model, profile },
          files: [],
          skills: [],
          hooks: [],
          testOnly: [],
          bytes: 10,
          planHash,
        },
        instruction: '검토',
      } as T
    },
    async send<T>(url: string, body: object) {
      assert.equal(url, '/runs')
      writes.push(body)
      return { state: 'queued' } as T
    },
  }
  const run = (...args: string[]) =>
    runCli(
      ['run', 'single', '--base', 'current', '--dir', '.', '--file', 'x.mjs', '--json', '검토', ...args],
      async () => client,
    )
  const target = ['--provider', provider, '--model', model]
  await assert.rejects(run('--provider', provider, '--send'), /MODEL_REQUIRED/)
  await assert.rejects(run(...target, '--send'), /DIRECT_CONSENT_REQUIRED/)
  await assert.rejects(run(...target, '--confirm', 'a'.repeat(64)), /STALE_CONFIRMATION/)
  await run(...target, '--preview')
  assert.equal(writes.length, 0)
  assert.match(output.join(' '), /별도 API 과금/)
  await run(...target, '--confirm', planHash)
  await run('--profile', profile, '--model', model, '--confirm', planHash)
  assert.equal(writes.length, 2)
  for (const b of writes) {
    assert.equal('allowPaid' in b && b.allowPaid, true)
    assert.equal('planHash' in b && b.planHash, planHash)
  }
})

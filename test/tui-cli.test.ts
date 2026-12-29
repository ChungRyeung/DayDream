import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setImmediate as next } from 'node:timers/promises'
import test from 'node:test'
import { Dashboard, summary, tui } from '../cli/tui.ts'
import { plain, render, type RunView } from '../cli/tui-view.ts'
import { liveStatus } from '../cli/team-control.ts'
import type { Client } from '../cli/tui-actions.ts'
import { validateLease, editorEnv } from '../cli/manual.ts'
import { runCli, exitCode } from '../cli/main.ts'
import { commands, exits } from '../cli/commands.ts'
import { paidProviders, paidProfiles } from '../shared/contracts.ts'

function core() {
  const paths: string[] = []
  const client: Client = {
    async api<T>(path: string) {
      paths.push(path)
      if (path === '/health') return { features: ['single'], version: 'test', ready: true, active: 0 } as T
      if (path === '/runs/snapshot') return { runs: [], cursor: 0 } as T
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
    assert.deepEqual(paths, ['/health', '/events?after=0', '/runs/snapshot'])
  }
  assert.equal(plain('\x1b[2Jab\x1b[?25l\u202ec'), 'abc')
})
test('native opens one workbench with no run data, flags or outbox replay',async t=>{
  const {client}=core()
  let opened=0
  client.api=async<T>(path:string,body?:object)=>{
    assert.equal(path,'/native/workbench')
    assert.deepEqual(body,{})
    opened++
    return {opened:true,protocol:3} as T
  }
  const log:string[]=[]
  t.mock.method(console,'log',(line:string)=>log.push(line))
  await runCli(['native','--json'],async()=>client)
  assert.deepEqual(JSON.parse(log[0]),{opened:true,protocol:3})
  for(const args of [['native','extra'],['native','--dir','.']])
    await assert.rejects(runCli(args,async()=>client),/INVALID_COMMAND/)
  assert.equal(opened,1)
  client.api=async()=>{throw Object.assign(Error('missing'),{status:404})}
  await assert.rejects(runCli(['native'],async()=>client),/NATIVE_DAEMON_REQUIRED/)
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
test('TUI tracks the current workflow CLI without a new run event and observes hook permissions', async () => {
  const id = randomUUID(), attempt = randomUUID(), call = randomUUID()
  const run = {
    id, input: { dir: 'demo', goal: '실행' }, state: 'waiting_hook_approval', stateVersion: 2,
    allowedActions: ['hooks', 'hook_decision'], latestCursor: 0, check: { status: 'unverified' },
    hookRequest: { id: randomUUID(), fingerprint: 'demo', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    team: { candidates: [], reviews: [], roles: { code: { id: 'code', attemptId: attempt, provider: 'claude' } } },
  }
  const turn = { role: 'code', attempt, call, interactive: true, attached: true, placed: false,
    provider: 'claude', lines: [{ text: 'private-text' }], editPath: 'private-dir' }
  const hooks = { stateVersion: 2, request: run.hookRequest, selected: [], configured: [],
    canTrust: false, canDisable: false }
  const dashboard = new Dashboard({
    async api<T>(url: string) {
      if (url === '/health') return { features: ['web_outbox', 'hooks'] } as T
      if (url === '/events?after=0') return [] as T
      if (url === '/runs/snapshot') return { runs: [run], cursor: 0 } as T
      if (url === '/runs/' + id + '/live') return { runId: id, revision: 3, controllable: true,
        console: { revision: 8, turns: [turn] } } as T
      if (url === '/runs/' + id + '/hooks') return hooks as T
      throw Error(url)
    },
    async send() { throw Error('unexpected write') },
  }, async () => assert.fail())
  const show = () => render(dashboard.s, 150, 36, false)
  await dashboard.refresh()
  assert.match(show(), /CLI 연결됨 · 작업 입력 대기/)
  const status = liveStatus(dashboard.s.live!, dashboard.s.rows[0].run!)
  assert.equal(status.console?.roles[0].call, call)
  assert.doesNotMatch(JSON.stringify(status), /private-/)
  turn.placed = true
  await dashboard.refresh()
  assert.match(show(), /결과 채택 대기/)
  turn.attempt = randomUUID()
  await dashboard.refresh()
  assert.doesNotMatch(show(), /결과 채택 대기/)
  await dashboard.input('3')
  assert.doesNotMatch(show(), /승인 저장|훅 없이 진행/)
  for (const key of ['4', '5']) {
    await dashboard.input('\x02' + key)
    assert.equal(dashboard.s.choice, undefined)
  }
  hooks.canDisable = true
  await dashboard.refresh(true)
  assert.match(show(), /훅 없이 진행/)
  await dashboard.input('\x025')
  assert.equal(dashboard.s.choice?.title, '호스트 훅')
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
  const preview=process.env.DAYDREAM_M8==='1'
  assert.match(help.stdout,preview?/DayDream-M8\.cmd cli tui/:/daydream\.cmd tui/)
  assert.equal(cli('tui').stdout, help.stdout)
  assert.equal(cli('tui', 'invalid').status, 2)
  assert.match(cli('--version').stdout, /^DayDream \d+\.\d+\.\d+\s*$/)
  assert.match(help.stdout, /Ctrl\+B/)
  assert.doesNotMatch(help.stdout, /\x1b/)
  const undo = cli('undo', '--recover')
  assert.equal(undo.status, 2)
  assert.match(undo.stderr,preview?/DayDream-M8\.cmd cli recover/:/daydream\.cmd recover/)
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
      AC_ANTHROPIC_API_KEY: 'x',
      AC_GEMINI_API_KEY: 'x',
      AC_XAI_API_KEY: 'x',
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
for (const provider of paidProviders)
  test(
    provider + ' requires explicit model and plan confirmation, no paid flag in previews or implicit --send',
    async (t) => {
      const planHash = 'b'.repeat(64),
        model = 'paid-model',
        profile = paidProfiles[provider]
      const writes: object[] = []
      const output: string[] = []
      const log = (s: string) => output.push(s)
      t.mock.method(console, 'log', log)
      t.mock.method(console, 'error', log)
      const client: Client = {
        async api<T>(url: string, body?: object) {
          assert.ok(body && !('allowPaid' in body))
          if (url === '/providers/probe')
            return {
              profiles: [{ provider, models: [model], available: true }],
              resources: { skills: [], hooks: [] },
            } as T
          if (url === '/project') return { root: process.cwd(), registration: 1, head: null } as T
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
      await run(...target, '--choose', '--preview')
      await assert.rejects(
        run('--provider', provider, '--model', 'other', '--choose', '--preview'),
        /UNSUPPORTED_MODEL/,
      )
      await assert.rejects(
        run('--provider', provider, '--model', 'other', '--confirm', planHash),
        /DIRECT_SCOPE_DENIED/,
      )
      assert.equal(writes.length, 0)
      assert.match(output.join(' '), /별도 API 과금/)
      await run(...target, '--confirm', planHash)
      await run('--profile', profile, '--model', model, '--confirm', planHash)
      assert.equal(writes.length, 2)
      for (const b of writes) {
        assert.equal('allowPaid' in b && b.allowPaid, true)
        assert.equal('planHash' in b && b.planHash, planHash)
      }
    },
  )

import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { prepareRunner, runManaged } from '../daemon/runner.ts'
import { inEngine, quarantined } from '../daemon/rust-host.ts'

const windows = {
  skip: process.platform !== 'win32' || process.arch !== 'x64' || process.env.DAYDREAM_M6 !== '1',
  timeout: 15000,
}
const env = { SystemRoot: process.env.SystemRoot }
const mark = "require('node:fs').writeFileSync('started',String(process.pid))"

function setup(t: TestContext) {
  const cwd = mkdtempSync(join(import.meta.dirname, 'dd-job-확인-'))
  const marker = join(cwd, 'started')
  t.after(() => {
    if (existsSync(marker)) unlinkSync(marker)
    rmdirSync(cwd)
  })
  return { cwd, marker }
}

function field(value: string) {
  const bytes = Buffer.from(value, 'utf16le')
  const size = Buffer.alloc(4)
  size.writeUInt32LE(bytes.length)
  return Buffer.concat([size, bytes])
}

test('M6 suspended job cannot execute on lost daemon, refusal or missing approval', windows, async t => {
  const { cwd, marker } = setup(t)
  const helper = await prepareRunner()
  assert.match(helper, /DayDream-Job(?:-windows-x64)?\.exe$/i)
  for (const action of ['eof', 'invalid', 'timeout']) {
    const child = spawn(helper, [], { cwd, env, windowsHide: true, stdio: 'pipe' })
    const end = once(child, 'close')
    const header = Buffer.alloc(8)
    header.write('DDJ6')
    header.writeUInt32LE(action === 'timeout' ? 500 : 5000, 4)
    const prefix = Promise.withResolvers<Buffer>()
    let output = Buffer.alloc(0)
    child.stdout.on('data', data => {
      output = Buffer.concat([output, data])
      if (output.length >= 8) prefix.resolve(output)
    })
    child.once('close', () => prefix.reject(Error('no registration')))
    try {
      child.stdin.write(Buffer.concat([header, field(process.execPath),
        field('"' + process.execPath + '" -e "' + mark + '"'), field(cwd),
        field('SystemRoot=' + env.SystemRoot + '\0\0'), field('')]))
      const registered = await prefix.promise
      assert.equal(registered.toString('latin1', 0, 4), 'DDRG')
      const pid = registered.readUInt32LE(4)
      assert.ok(pid > 0)
      process.kill(pid, 0)
      if (action === 'invalid') child.stdin.write(Buffer.of(2))
      if (action === 'eof') child.stdin.end()
      const [status] = await end
      assert.equal(status, action === 'timeout' ? 45 : 43)
      assert.equal(output.length, 8)
      assert.equal(existsSync(marker), false)
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    } finally {
      child.stdin.end()
      await end
    }
  }
})

test('M6 final callback denial and abort leave no target effect and no second launch', windows, async t => {
  const { cwd, marker } = setup(t)
  const denied = new Error('stale approval')
  const args = ['-e', mark]
  let checked = 0
  await assert.rejects(runManaged(process.execPath, args, {
    cwd, env, beforeStart: async () => {
      checked++
      await wait(100)
      assert.equal(existsSync(marker), false)
      throw denied
    },
  }), denied)
  const ctrl = new AbortController()
  await assert.rejects(runManaged(process.execPath, args, {
    cwd, env, signal: ctrl.signal, beforeStart: async () => {
      checked++
      ctrl.abort()
    },
  }), { code: 'CANCELLED' })
  assert.equal(existsSync(marker), false)
  assert.equal(checked, 2)
})

test('M6 strips registration and preserves progress, private UTF-8 input and exit receipt', windows, async t => {
  const { cwd } = setup(t)
  const input = '코드'.repeat(20000)
  const progress: Record<string, unknown>[] = []
  const result = await runManaged(process.execPath, ['-e',
    "const s=require('node:fs').readFileSync(0,'utf8');console.log(JSON.stringify({n:s.length}));process.exitCode=17",
  ], { cwd, env, input, onJsonLine: event => progress.push(event) })
  assert.equal(result.code, 17)
  assert.deepEqual(progress, [{ n: input.length }])
  assert.deepEqual(JSON.parse(result.stdout), progress[0])
  assert.equal(result.stderr, '')
})

test('M6 workflow cancellation wins against the last callback even when the subprocess has no separate signal', windows, async t => {
  const { cwd, marker } = setup(t)
  const controller = new AbortController()
  const cancelled = new Error('WORKFLOW_CANCELLED')
  await assert.rejects(inEngine('suspended', controller, () =>
    runManaged(process.execPath, ['-e', mark], {
      cwd, env, beforeStart: async () => { controller.abort(cancelled) },
    })), { code: 'CANCELLED' })
  assert.equal(existsSync(marker), false)
  assert.equal(quarantined(), false)
})

test('M6 running child without a separate signal stops with its parent workflow', windows, async t => {
  const { cwd } = setup(t)
  const controller = new AbortController()
  let pid = 0
  await assert.rejects(inEngine('running', controller, () =>
    runManaged(process.execPath, ['-e',
      'console.log(JSON.stringify({pid:process.pid}));setInterval(()=>{},1000)',
    ], {
      cwd, env, timeoutMs: 5000, onJsonLine: e => {
        pid = Number(e.pid)
        controller.abort()
      },
    })), { code: 'CANCELLED' })
  assert.ok(pid > 0)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.equal(quarantined(), false)
})

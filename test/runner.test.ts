import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { prepareRunner, runManaged } from '../daemon/runner.ts'

function setup(t: TestContext) {
  const cwd = mkdtempSync(join(import.meta.dirname, 'ac-jobwrap-한글 경로-'))
  const marker = join(cwd, 'started')
  t.after(() => {
    if (existsSync(marker)) unlinkSync(marker)
    rmdirSync(cwd)
  })
  return { cwd, marker, env: { SystemRoot: process.env.SystemRoot } }
}

const windows = { skip: process.platform !== 'win32' || process.arch !== 'x64' }

test('managed UTF-8 stdio, exact Windows arguments, isolated environment, exit code', windows, async (t) => {
  const { cwd, env } = setup(t)
  const args = ['', '한글 abc', '"', 'a\\"b', 'a"b', '\\\\', 'a b\\', '$(echo %APPDATA%)', '& | > failed']
  const input = 'UTF-8 입력\r\n'.repeat(10000)
  const script = [
    'const fs = require("node:fs");',
    'const text = fs.readFileSync(0,"utf8");',
    'console.log(JSON.stringify([process.argv.slice(1), process.cwd(), process.env.PATH, process.env.CUSTOM, text]));',
    'console.error("확인"); process.exitCode=23;',
  ].join('\n')
  const result = await runManaged(process.execPath, ['-e', script, '--', ...args], {
    cwd,
    input,
    env: { ...env, CUSTOM: '전용' },
  })
  assert.equal(result.code, 23)
  assert.equal(result.stderr.trim(), '확인')
  assert.deepEqual(JSON.parse(result.stdout), [args, realpathSync(cwd), null, '전용', input])
})

test('reject pre-aborted and failed launches without target effects', windows, async (t) => {
  const { cwd, env, marker } = setup(t)
  const args = ['-e', 'require("node:fs").writeFileSync("started","1")']
  await assert.rejects(
    runManaged(process.execPath, args, {
      cwd,
      env,
      signal: AbortSignal.abort(),
    }),
    { code: 'CANCELLED' },
  )
  await assert.rejects(
    runManaged(process.execPath, args, {
      cwd: join(cwd, 'missing'),
      env,
    }),
    { code: 'JOB_FAILED' },
  )
  assert.equal(existsSync(marker), false)
})

test('enforce timeout and combined output budget', windows, async (t) => {
  const { cwd, env } = setup(t)
  await prepareRunner()
  await assert.rejects(
    runManaged(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { cwd, env, timeoutMs: 300 }),
    { code: 'TIMEOUT' },
  )
  await assert.rejects(
    runManaged(process.execPath, ['-e', 'console.log("a".repeat(10000))'], { cwd, env, maxBytes: 100 }),
    { code: 'OUTPUT_LIMIT' },
  )
})

test('cancel removes an already running detached descendant before resolving', windows, async (t) => {
  const { cwd, env, marker } = setup(t)
  const controller = new AbortController()
  const descendant =
    'require("node:fs").writeFileSync("started",String(process.pid)); setInterval(()=>{}, 1000)'
  const script = [
    'require("node:child_process").spawn(process.execPath, ["-e", process.argv[1]],',
    '{ detached:true, stdio:"ignore" }).unref(); setInterval(()=>{}, 1000)',
  ].join('\n')
  const result = assert.rejects(
    runManaged(process.execPath, ['-e', script, descendant], {
      cwd,
      env,
      timeoutMs: 15000,
      signal: controller.signal,
    }),
    { code: 'CANCELLED' },
  )
  try {
    for (let i = 0; i < 200 && !existsSync(marker); i++) await pause(30)
    assert.ok(existsSync(marker))
    const pid = Number(readFileSync(marker, 'utf8'))
    assert.ok(pid > 0)
    process.kill(pid, 0)
    controller.abort()
    await result
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  } finally {
    controller.abort()
    await result
  }
})

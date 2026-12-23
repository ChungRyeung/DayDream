import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { openPty, type PtyOptions } from '../daemon/conpty.ts'

const windows = { skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 45000 }
const base = {
  executable: process.execPath,
  cwd: import.meta.dirname,
  args: ['-e', 'process.exit(0)'],
  env: { SystemRoot: process.env.SystemRoot },
  cols: 100,
  rows: 28,
  onData: () => {},
  onExit: () => {},
}
async function until(check: () => boolean) {
  for (let n = 0; n < 250; n++) {
    if (check()) return
    await wait(30)
  }
  assert.fail('timed out waiting for the terminal fixture')
}
async function fixture(t: TestContext, script: string, opts: Partial<PtyOptions> = {}) {
  const chunks: Buffer[] = []
  const output = () => Buffer.concat(chunks).toString()
  const exits: number[] = []
  const done = Promise.withResolvers<number>()
  const p = await openPty({
    ...base,
    args: ['-e', script],
    onData: (b) => chunks.push(b),
    ...opts,
    onExit: (code) => {
      exits.push(code)
      done.resolve(code)
    },
  })
  t.after(async () => {
    p.close()
    await done.promise
  })
  return { p, output, exits, done: done.promise }
}

test(
  'ConPTY sends raw UTF-8 keyboard input and VT output, resizes an interactive Windows console',
  windows,
  async (t) => {
    const { p, output, exits, done } = await fixture(
      t,
      [
        'if(!process.stdin.isTTY||!process.stdout.isTTY||!process.stderr.isTTY)process.exit(55)',
        'process.stdin.setRawMode(true);process.stdin.setEncoding("utf8");let s=""',
        'process.stdin.on("data",d=>{s+=d;if(!s.includes("끝"))return;',
        'console.error("INPUT="+Buffer.from(s).toString("hex"));',
        'console.log("SIZE="+process.stdout.columns+"x"+process.stdout.rows);process.exit(19)})',
        'console.log("BEGIN="+process.stdout.columns+"x"+process.stdout.rows+"/"+process.pid)',
      ].join('\n'),
    )
    await until(() => output().includes('BEGIN=100x28/' + p.pid))
    process.kill(p.pid, 0)
    assert.throws(() => p.resize(-1, 0), { code: 'PTY_INVALID_SIZE' })
    assert.throws(() => p.write(Buffer.alloc(65537)), { code: 'PTY_INVALID_INPUT' })
    p.resize(122, 32)
    await wait(200)
    const input = Buffer.from('한글입력끝')
    p.write(input)
    assert.equal(await done, 19)
    assert.match(output(), /\x1b\[/)
    assert.ok(output().includes('INPUT=' + input.toString('hex')))
    assert.ok(output().includes('SIZE=122x32'))
    assert.deepEqual(exits, [19])
    assert.throws(() => p.write(Buffer.from('a')), { code: 'PTY_CLOSED' })
    p.close()
  },
)

test(
  'ConPTY passes exact argv, the chosen directory and only the supplied environment without a shell',
  windows,
  async (t) => {
    const cwd = mkdtempSync(join(import.meta.dirname, 'pty-경로 확인-'))
    t.after(() => rmdirSync(cwd))
    const args = ['', '한글 a', 'a\\"b', 'a"b', '"', '\\\\', 'trail slash\\', '%PATH% & | > <>']
    const script = [
      'if(JSON.stringify(process.argv.slice(1))!==process.env.EXPECTED)process.exit(1)',
      'if(process.cwd().toLowerCase()!==process.env.CWD.toLowerCase())process.exit(2)',
      'if(process.env.USERPROFILE||process.env.PATH)process.exit(3)',
      'console.log("ARGV_OK");process.exitCode=23',
    ].join('\n')
    const { output, done } = await fixture(t, script, {
      cwd,
      args: ['-e', script, '--', ...args],
      env: { ...base.env, EXPECTED: JSON.stringify(args), CWD: cwd },
    })
    assert.equal(await done, 23)
    assert.ok(output().includes('ARGV_OK'))
  },
)

test(
  'ConPTY cancellation closes detached descendant and acknowledges once after the job is empty',
  windows,
  async (t) => {
    const cwd = mkdtempSync(join(import.meta.dirname, 'pty-child-'))
    const marker = join(cwd, 'started')
    t.after(() => {
      if (existsSync(marker)) unlinkSync(marker)
      rmdirSync(cwd)
    })
    const sub = 'require("node:fs").writeFileSync("started",String(process.pid)); setInterval(()=>{},1000)'
    const script = [
      'require("node:child_process").spawn(process.execPath,["-e", process.argv[1]],{detached:true,stdio:"ignore"}).unref()',
      'setInterval(()=>{},1000)',
    ].join('\n')
    const controller = new AbortController()
    const { p, done, exits } = await fixture(t, script, {
      args: ['-e', script, sub],
      cwd,
      signal: controller.signal,
    })
    try {
      await until(() => existsSync(marker) && Number(readFileSync(marker, 'utf8')) > 0)
      const child = Number(readFileSync(marker, 'utf8'))
      process.kill(child, 0)
      controller.abort()
      p.close()
      assert.equal(await done, 130)
      assert.deepEqual(exits, [130])
      assert.throws(() => process.kill(p.pid, 0), { code: 'ESRCH' })
      assert.throws(() => process.kill(child, 0), { code: 'ESRCH' })
    } finally {
      p.close()
      await done
    }
  },
)

test('ConPTY concurrent panes receive only their own input and exit code', windows, async (t) => {
  const script = [
    'process.stdin.setRawMode(true);process.stdin.setEncoding("utf8");let s=""',
    'process.stdin.on("data",d=>{s+=d;if(s.includes("!")){console.log("ECHO:"+s);process.exit(Number(process.env.CODE))}})',
    'console.log("READY")',
  ].join('\n')
  const panes = await Promise.all(
    [1, 2, 3].map((code) => fixture(t, script, { env: { ...base.env, CODE: String(code) } })),
  )
  await until(() => panes.every((item) => item.output().includes('READY')))
  panes.forEach(({ p }, i) => p.write(Buffer.from('pane' + i + '!')))
  for (const [i, pane] of panes.entries()) {
    assert.equal(await pane.done, i + 1)
    assert.ok(pane.output().includes('ECHO:pane' + i + '!'))
    for (const j of panes.keys()) if (j !== i) assert.ok(!pane.output().includes('pane' + j + '!'))
  }
})

test('ConPTY rejects invalid, cancelled and failed launches without starting a shell', windows, async () => {
  const setup = { ...base, onExit: () => assert.fail('unexpected process') }
  for (const invalid of [
    { executable: 'node.exe' },
    { executable: 'C:\\x.cmd' },
    { cwd: '..' },
    { args: ['x\0y'] },
    { args: ['\ud800'] },
    { env: { Path: 'a', PATH: 'b' } },
  ])
    await assert.rejects(openPty({ ...setup, ...invalid }), { code: 'PTY_INVALID_LAUNCH' })
  await assert.rejects(openPty({ ...setup, signal: AbortSignal.abort() }), { code: 'CANCELLED' })
  await assert.rejects(openPty({ ...setup, cwd: join(base.cwd, 'does-not-exist') }), {
    code: 'PTY_START_FAILED',
  })
})

test(
  'ConPTY consumer callback failure closes the target and reports a failed session',
  windows,
  async (t) => {
    const { done, p, exits } = await fixture(t, 'console.log("hello");setInterval(()=>{},1000)', {
      onData: () => {
        throw new Error('consumer failed')
      },
    })
    assert.equal(await done, -1)
    assert.deepEqual(exits, [-1])
    assert.throws(() => process.kill(p.pid, 0), { code: 'ESRCH' })
  },
)

test(
  'ConPTY process status is separate from arbitrary terminal stderr and buffered output',
  windows,
  async (t) => {
    const { output, done } = await fixture(
      t,
      [
        'console.error("ACP1"+"0".repeat(16))',
        'for(let n=0;n<3000;n++)console.log("FRAME-"+n)',
        'console.error("FINAL-FRAME")',
        'process.exitCode=53',
      ].join('\n'),
    )
    assert.equal(await done, 53)
    assert.match(output(), /FINAL-FRAME/)
  },
)

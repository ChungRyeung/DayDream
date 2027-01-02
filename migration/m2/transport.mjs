// Manual Windows smoke check: node migration/m2/transport.mjs
// Only synthetic Node fixtures run in ConPTY. No DayDream services, credentials,
// providers, input injection, or captured terminal text enter the report.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createInterface } from 'node:readline'
import { openPty, preparePty } from '../../daemon/conpty.ts'
import { NativeWire } from '../../daemon/native-pipe.ts'

const exe = resolve(import.meta.dirname, '../../dist/DayDream-Native-windows-x64.exe')
const root = process.env.SystemRoot || 'C:\\Windows'
const cwd = join(root, 'System32')
const env = { SystemRoot: root, WINDIR: root, PATH: cwd }
const cols = 80, rows = 24, marker = 'DayDream-한글'
const expected = Buffer.from(marker).toString('hex')
let stage = 'platform'
const requireOk = condition => { if (!condition) throw Error('failed') }
const elapsed = start => Math.round((performance.now() - start) * 100) / 100

function checkBinary() {
  requireOk(process.platform === 'win32' && process.arch === 'x64')
  stage = 'native build and checksum'
  for (const path of [exe, exe + '.sha256']) {
    const stat = lstatSync(path)
    requireOk(stat.isFile() && stat.nlink === 1 && stat.size <= (path === exe ? 32 * 1024 * 1024 : 128))
    requireOk(realpathSync.native(path) === path)
  }
  const digest = readFileSync(exe + '.sha256', 'ascii').trim().toLowerCase()
  requireOk(createHash('sha256').update(readFileSync(exe)).digest('hex') === digest)
}

async function capture(slot, signal) {
  const chunks = []
  const done = Promise.withResolvers()
  let total = 0
  const script = [
    'if (!process.stdout.isTTY || !process.stdin.isTTY) process.exit(55)',
    'process.stdout.write("\\x1b[32m' + marker + '\\x1b[0m pane-' + slot + '\\r\\n")',
    'setTimeout(() => process.exit(0), 180)',
  ].join(';')
  const pty = await openPty({
    executable: process.execPath, args: ['-e', script], cwd, env, cols, rows, signal,
    onData(chunk) {
      total += chunk.length
      requireOk(total <= 128 * 1024)
      chunks.push(chunk)
    },
    onExit: done.resolve,
  })
  try {
    requireOk(await done.promise === 0)
    const bytes = Buffer.concat(chunks)
    const korean = bytes.indexOf(Buffer.from('한'))
    requireOk(korean >= 0 && bytes.includes(Buffer.from('pane-' + slot)))
    // Deliberately cut a real UTF-8 character across two pages. ConPTY and
    // stdout may coalesce writes. Do not decode or reconstruct the stream.
    const blocks = []
    let start = 0
    for (const end of [korean + 1, bytes.length]) {
      while (start < end) {
        const next = Math.min(start + 32768, end)
        blocks.push(bytes.subarray(start, next))
        start = next
      }
    }
    return blocks
  } finally {
    pty.close()
  }
}

async function sample(count) {
  const started = performance.now()
  stage = count + ' ConPTY capture'
  const abort = new AbortController()
  const guard = setTimeout(() => abort.abort(), 25000)
  let streams
  try {
    streams = await Promise.all(Array.from({ length: count }, (_, slot) => capture(slot, abort.signal)))
  } finally {
    clearTimeout(guard)
    abort.abort()
  }
  const captureMs = elapsed(started)
  stage = count + ' native handshake'
  const handshake = performance.now()
  const child = spawn(exe, ['--observe-check'], {
    cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const exit = new Promise(resolveExit => {
    child.once('close', code => resolveExit(code))
    child.once('error', () => resolveExit(-1))
  })
  const watchdog = setTimeout(() => child.kill(), 15000)
  child.stdin.on('error', () => child.kill())
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const replies = output[Symbol.asyncIterator]()
  const send = packet => {
    requireOk(child.stdin.writable && child.stdin.writableLength + packet.length <= 4 * 1024 * 1024)
    child.stdin.write(packet)
  }
  async function check(packet, reply) {
    send(packet)
    const item = await replies.next()
    requireOk(!item.done && item.value === reply)
  }
  try {
    await check('H\t2\n', 'READY\t2')
    const handshakeMs = elapsed(handshake)
    stage = count + ' graph and VT pages'
    const replay = performance.now()
    const wire = new NativeWire()
    const nodes = Array.from({ length: count }, (_, i) => ({
      id: 'agent-' + i, name: '역할 ' + i, provider: 'offline', state: 'running',
      x: i * 220, y: 40, attempt: randomUUID(), parent: '', model: 'fixture',
    }))
    const edges = nodes.slice(1).map((_, i) => ({ from: i, to: i + 1, label: 'handoff' }))
    send(wire.graph({ runId: randomUUID(), title: 'M2', nodes, edges }))
    send(wire.select(0))
    const nodeFor = slot => count - slot - 1
    for (const [slot, blocks] of streams.entries()) {
      send(wire.bind(slot, { node: nodeFor(slot), session: randomUUID(), call: randomUUID(),
        cols, rows, through: blocks.length }))
    }
    // Interleave pages from different terminals while multibyte input is pending.
    const rounds = Math.max(...streams.map(blocks => blocks.length))
    for (let after = 0; after < rounds; after++) {
      for (const [slot, blocks] of streams.entries()) {
        if (after >= blocks.length) continue
        const cursor = after + 1, more = cursor < blocks.length
        send(wire.page(slot, { after, cursor, state: more ? 'running' : 'exited',
          more, skipped: false, data: blocks[after].toString('base64') }))
      }
    }
    await check('Q\t0\t' + count + '\t' + expected + '\n', 'CHECK\t' + count + '\t0')
    const replayMs = elapsed(replay)
    const clicks = performance.now()
    for (let slot = 0; slot < count; slot++) {
      const node = nodeFor(slot), other = (node + 1) % count
      stage = count + ' pane pick ' + slot
      await check('K\t' + slot + '\n', 'PICK\t' + node)
      stage = count + ' node pick ' + other
      await check('N\t' + other + '\n', 'PICK\t' + other)
    }
    const selectionMs = elapsed(clicks)
    stage = count + ' native shutdown'
    child.stdin.end()
    requireOk(await exit === 0 && (await replies.next()).done)
    return { sessions: count, pages: streams.flat().length, selectionReplies: 2 * count,
      captureMs, handshakeMs, replayMs, selectionMs, totalMs: elapsed(started) }
  } finally {
    clearTimeout(watchdog)
    output.close()
    child.stdin.destroy()
    if (child.exitCode === null && !child.killed) child.kill()
    await exit
  }
}

try {
  checkBinary()
  stage = 'ConPTY helper'
  const start = performance.now()
  await preparePty()
  const helperMs = elapsed(start)
  const samples = []
  for (const count of [1, 4, 8]) samples.push(await sample(count))
  console.log(JSON.stringify({ protocol: 2, helperMs, samples }))
} catch {
  console.error('M2 transport failed at ' + stage)
  process.exitCode = 1
}

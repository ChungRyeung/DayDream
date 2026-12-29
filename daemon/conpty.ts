import { spawn, execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync, unlinkSync } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { executionBinary, quarantineExecution, registerProcess } from './rust-host.ts'

export type PtyOptions = {
  executable: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  cols: number
  rows: number
  signal?: AbortSignal
  /** Rust mode only. The child is still suspended while the PC records it. */
  onRegister?: (pid: number) => void
  /** Retain the caller's slots until shutdown has been verified. */
  onUncertainExit?: () => void
  /** Optional identity pinned when the provider was selected. */
  targetPin?: string
  onData: (chunk: Buffer) => void
  onExit: (code: number) => void
}
export type PtySession = {
  readonly pid: number
  write(data: Buffer): void
  resize(cols: number, rows: number): void
  close(): void
}

function fault(code: string) {
  return Object.assign(new Error(code), { code })
}
const source = fileURLToPath(new URL('../tools/ac-conpty.cs', import.meta.url))
const bin = join(dirname(source), 'ac-jobwrap-bin')
const root = process.env.SystemRoot ?? 'C:\\Windows'
const minimal = { SystemRoot: root, WINDIR: root, PATH: join(root, 'System32'), TMP: bin, TEMP: bin }
let building: Promise<string> | undefined

async function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw fault('PTY_UNAVAILABLE')
  await mkdir(bin, { recursive: true })
  const info = await lstat(bin)
  if (info.isSymbolicLink() || !info.isDirectory()) throw fault('PTY_UNAVAILABLE')
  const compiler = join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const target = join(bin, randomUUID() + '.exe')
  await promisify(execFile)(
    compiler,
    [
      '/nologo',
      '/noconfig',
      '/r:System.dll',
      '/target:exe',
      '/platform:x64',
      '/optimize+',
      '/out:' + target,
      source,
    ],
    { env: minimal, cwd: bin, windowsHide: true, timeout: 30000 },
  )
  process.once('exit', () => {
    try {
      unlinkSync(target)
    } catch {
      /* May still be running after abrupt shutdown. */
    }
  })
  return target
}
function legacyPty() {
  building ??= build().catch(() => {
    building = undefined
    throw fault('PTY_UNAVAILABLE')
  })
  return building
}

export async function preparePty() {
  return executionBinary('Pty') ?? legacyPty()
}

function size(cols: number, rows: number) {
  if (!Number.isInteger(cols) || cols < 1 || cols > 500 || !Number.isInteger(rows) || rows < 1 || rows > 300)
    throw fault('PTY_INVALID_SIZE')
  const b = Buffer.alloc(4)
  b.writeUInt16LE(cols)
  b.writeUInt16LE(rows, 2)
  return b
}

function field(text: string, limit = 65534) {
  const length = Buffer.byteLength(text, 'utf16le')
  if (length > limit) throw fault('PTY_INVALID_LAUNCH')
  const b = Buffer.alloc(length + 4)
  b.writeUInt32LE(length)
  b.write(text, 4, length, 'utf16le')
  return b
}

// The executable is always passed separately to CreateProcessW, and all
// arguments are quoted for CRT parsing. No shell, command expansion or PATH search.
function quote(arg: string) {
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"'
}
// Check both the runtime and the selected JS entry point. Re-read their
// identities while the process is still suspended. Nothing is persisted.
export function terminalPin(executable: string, args: string[]) {
  const script = args[0]
  const paths = [executable]
  if (script && /^[a-z]:[\\/].*\.[cm]?js$/i.test(script)) paths.push(script)
  try {
    return JSON.stringify(paths.map(path => {
      const s = lstatSync(path, { bigint: true })
      if (!s.isFile()) throw fault('PTY_PROFILE_CHANGED')
      return [path, realpathSync.native(path), s.dev, s.ino, s.mode, s.nlink, s.size, s.ctimeNs, s.mtimeNs].map(String)
    }))
  } catch {
    throw fault('PTY_PROFILE_CHANGED')
  }
}
function config({ executable: exe, args, cwd, env, cols, rows }: PtyOptions) {
  if (
    !/^[a-z]:[\\/]/i.test(exe) ||
    !/[.]exe$/i.test(exe) ||
    !/^[a-z]:[\\/]/i.test(cwd) ||
    /["\r\n]/.test(exe + cwd) ||
    [exe, cwd, ...args].some((v) => typeof v !== 'string' || !v.isWellFormed() || v.includes('\0'))
  )
    throw fault('PTY_INVALID_LAUNCH')
  const names = new Set<string>()
  const vars: string[] = []
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue
    const name = k.toUpperCase()
    if (
      !k ||
      names.has(name) ||
      /[=\0]/.test(k) ||
      !k.isWellFormed() ||
      typeof v !== 'string' ||
      !v.isWellFormed() ||
      v.includes('\0')
    )
      throw fault('PTY_INVALID_LAUNCH')
    names.add(name)
    vars.push(k + '=' + v)
  }
  vars.sort((a, b) => (a.toUpperCase() < b.toUpperCase() ? -1 : 1))
  return Buffer.concat([
    field(exe),
    field([exe, ...args].map(quote).join(' '), 65532),
    field(cwd),
    field(vars.join('\0') + '\0\0', 1024 * 1024),
    size(cols, rows),
  ])
}

// Internal host API only. Callers select and verify the provider, working
// directory, environment and permissions before opening an interactive session.
export async function openPty(options: PtyOptions): Promise<PtySession> {
  const { signal, onData, onExit } = options
  if (signal?.aborted) throw fault('CANCELLED')
  const payload = config(options)
  const native = executionBinary('Pty')
  const helper = native ?? await legacyPty()
  const pin = native ? (options.targetPin ?? terminalPin(options.executable, options.args)) : undefined
  if (signal?.aborted) throw fault('CANCELLED')
  return new Promise((resolve, reject) => {
    const worker = spawn(helper, [], {
      cwd: native ? join(root, 'System32') : bin,
      env: native ? { SystemRoot: root, WINDIR: root, PATH: join(root, 'System32') } : minimal,
      stdio: 'pipe', windowsHide: true,
    })
    let ready = false,
      closed = false,
      stopping = false,
      failure = ''
    let status = Buffer.alloc(0)
    let registering: Promise<void> | undefined
    let unregister: (() => void) | undefined
    let acknowledged = false
    let deadline: NodeJS.Timeout | undefined
    const timeout = setTimeout(() => stop('PTY_START_TIMEOUT'), 15000)
    function stop(reason = '') {
      if (closed || stopping) return
      stopping = true
      failure = reason
      // EOF is also recognized by the helper if the parent daemon is killed.
      worker.stdin.end(Buffer.from([3]))
      deadline = setTimeout(() => {
        if (!closed) {
          failure = 'PTY_LOST'
          worker.kill()
        }
      }, 8000)
    }
    function send(data: Buffer) {
      if (closed || stopping || !worker.stdin.writable) throw fault('PTY_CLOSED')
      if (worker.stdin.writableLength + data.length > 1024 * 1024) throw fault('PTY_BACKPRESSURE')
      worker.stdin.write(data)
    }
    function write(data: Buffer) {
      if (!Buffer.isBuffer(data) || data.length < 1 || data.length > 65536) throw fault('PTY_INVALID_INPUT')
      const header = Buffer.alloc(5)
      header[0] = 1
      header.writeUInt32LE(data.length, 1)
      send(Buffer.concat([header, data]))
    }
    function resize(cols: number, rows: number) {
      send(Buffer.concat([Buffer.from([2]), size(cols, rows)]))
    }
    const cancel = () => stop('CANCELLED')
    signal?.addEventListener('abort', cancel, { once: true })
    async function register(pid: number) {
      try {
        unregister = await registerProcess(pid)
        if (closed || stopping) return
        options.onRegister?.(pid)
        if (closed || stopping || signal?.aborted) return
        if (executionBinary('Pty') !== native || pin !== terminalPin(options.executable, options.args))
          return stop('PTY_PROFILE_CHANGED')
        // Only opcode 4 resumes the job-enrolled thread. EOF and opcode 3
        // tear down an unacknowledged root without executing its first line.
        acknowledged = true
        send(Buffer.from([4]))
      } catch (error) {
        stop((error as Error)?.message === 'PTY_PROFILE_CHANGED' ? 'PTY_PROFILE_CHANGED' : 'PTY_REGISTRATION_FAILED')
      }
    }
    const deliver = (chunk: Buffer) => {
      if (!ready || closed || failure) return
      try {
        onData(chunk)
      } catch {
        stop('PTY_OUTPUT_FAILED')
      }
    }
    // stdout carries unmodified terminal bytes. Only the helper has the
    // separate status pipe, so an escape sequence cannot spoof startup or exit.
    // The two pipes have no relative ordering. Drain immediately so even a
    // fast-exiting child cannot lose its output before its PID is received.
    const initial: Buffer[] = []
    let initialBytes = 0
    worker.stdout.on('data', (chunk: Buffer) => {
      if (ready) return deliver(chunk)
      if (stopping) return
      initialBytes += chunk.length
      if (initialBytes > 1024 * 1024) return stop('PTY_PROTOCOL')
      initial.push(chunk)
    })
    worker.stderr.on('data', (buf: Buffer) => {
      if (status.length + buf.length > (native ? 16 : 12)) return stop('PTY_PROTOCOL')
      status = Buffer.concat([status, buf])
      if (status.length < 8 || ready || stopping) return
      const pid = status.readUInt32LE(4)
      if (!pid || status.readUInt32LE(0) !== 0x31504341) return stop('PTY_PROTOCOL')
      if (native) {
        if (!registering) {
          if (status.length !== 8) return stop('PTY_PROTOCOL')
          registering = register(pid)
          return
        }
        if (!acknowledged) return stop('PTY_PROTOCOL')
        if (status.length < 12) return
        if (status.readUInt32LE(8) !== 0x214e5552) return stop('PTY_PROTOCOL') // RUN!
      }
      ready = true
      clearTimeout(timeout)
      resolve({ pid, write, resize, close: () => stop() })
      queueMicrotask(() => {
        for (const chunk of initial) deliver(chunk)
        initial.length = 0
      })
    })
    worker.stdin.on('error', () => {}) // Worker exit conveys early startup failure.
    for (const stream of [worker.stdout, worker.stderr]) stream.on('error', () => stop('PTY_LOST'))
    worker.on('error', () => stop(worker.pid ? 'PTY_LOST' : 'PTY_START_FAILED'))
    worker.on('close', async (code) => {
      closed = true
      clearTimeout(timeout)
      clearTimeout(deadline)
      signal?.removeEventListener('abort', cancel)
      if (native) {
        const confirmed = !worker.pid || (code === 41 && status.length === 0) ||
          code === 43 || code === 44 || (code === 0 && status.length === 16 && acknowledged)
        if (!confirmed) {
          failure = 'PTY_LOST'
          quarantineExecution()
          options.onUncertainExit?.()
        }
        await registering
        if (confirmed) unregister?.()
      }
      if (!ready) return reject(fault(failure || 'PTY_START_FAILED'))
      if (code === 43 && (!failure || failure === 'CANCELLED')) onExit(130)
      else if (code === 0 && status.length === (native ? 16 : 12) && !failure) onExit(status.readUInt32LE(native ? 12 : 8))
      else onExit(-1)
    })
    worker.stdin.write(payload, () => payload.fill(0))
  })
}

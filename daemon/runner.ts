import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export type ManagedOptions = {
  cwd: string
  env: NodeJS.ProcessEnv
  input?: string
  timeoutMs?: number
  signal?: AbortSignal
  maxBytes?: number
  beforeStart?: () => Promise<void>
  /** For a provider's generation call only. Never enabled for probes or stderr. */
  onJsonLine?: (event: Record<string, unknown>) => void
}

function fault(code: string, detail = '') {
  return Object.assign(new Error(detail ? code + ' ' + detail : code), { code })
}

const source = fileURLToPath(new URL('../tools/ac-jobwrap.cs', import.meta.url))
const bin = join(dirname(source), 'ac-jobwrap-bin')
const system = process.env.SystemRoot ?? 'C:\\Windows'

function minimalEnv() {
  return { SystemRoot: system, WINDIR: system, PATH: join(system, 'System32'), TMP: bin, TEMP: bin }
}

// Build once per daemon. Never execute a binary left by another invocation.
async function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64')
    throw fault('JOB_FAILED', 'Windows x64 required')
  const compiler = join(system, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  await mkdir(bin, { recursive: true })
  if ((await lstat(bin)).isSymbolicLink()) throw fault('JOB_FAILED', 'linked helper directory')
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
    { env: minimalEnv(), cwd: bin, windowsHide: true, timeout: 30_000 },
  )
  process.once('exit', () => {
    try {
      unlinkSync(target)
    } catch {
      /* still in use after a forced shutdown */
    }
  })
  return target
}

let building: Promise<string> | undefined
export async function prepareRunner(): Promise<string> {
  building ??= build().catch(() => {
    building = undefined
    throw fault('JOB_FAILED', 'Windows x64 .NET Framework helper build failed')
  })
  return building
}

// CommandLineToArgvW/CRT quoting. CreateProcessW receives an explicit .exe
// path as well as argv[0]. No shell, and no user data on the wrapper argv.
function quote(arg: string) {
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"'
}

function field(data: string, max: number, encoding: BufferEncoding = 'utf16le') {
  const n = Buffer.byteLength(data, encoding)
  if (n > max) throw fault('JOB_FAILED', 'input too large')
  const buf = Buffer.allocUnsafe(n + 4)
  buf.writeUInt32LE(n)
  buf.write(data, 4, n, encoding)
  return buf
}

function encode(exe: string, args: string[], opts: ManagedOptions) {
  if (
    !isAbsolute(exe) ||
    !/\.exe$/i.test(exe) ||
    !isAbsolute(opts.cwd) ||
    [exe, ...args, opts.cwd].some((arg) => arg.includes('\0'))
  ) {
    throw fault('JOB_FAILED', 'expected an absolute exe, cwd and NUL-free arguments')
  }
  const names = new Set<string>()
  const env: string[] = []
  for (const [key, value] of Object.entries(opts.env)) {
    if (value == null) continue
    if (!key || /[=\0]/.test(key) || value.includes('\0') || names.has(key.toUpperCase()))
      throw fault('JOB_FAILED', 'invalid environment')
    names.add(key.toUpperCase())
    env.push(key + '=' + value)
  }
  env.sort((a, b) => (a.toUpperCase() < b.toUpperCase() ? -1 : 1))
  return Buffer.concat([
    field(exe, 65534),
    field([exe, ...args].map(quote).join(' '), 65534),
    field(opts.cwd, 65534),
    field(env.join('\0') + '\0\0', 1024 * 1024),
    field(opts.input ?? '', 16 * 1024 * 1024, 'utf8'),
  ])
}

export async function runManaged(
  exe: string,
  args: string[],
  opts: ManagedOptions,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const { timeoutMs = 120_000, maxBytes = 4 * 1024 * 1024, signal } = opts
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 0x7fffffff ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 128 * 1024 * 1024
  ) {
    throw fault('JOB_FAILED', 'invalid limits')
  }
  if (signal?.aborted) throw fault('CANCELLED')
  const payload = encode(exe, args, opts)
  const helper = await prepareRunner()
  if (opts.beforeStart) await opts.beforeStart()
  if (signal?.aborted) throw fault('CANCELLED')
  return new Promise((resolve, reject) => {
    const worker = spawn(helper, [], { cwd: bin, env: minimalEnv(), windowsHide: true, stdio: 'pipe' })
    let reason = ''
    let loss = false
    let total = 0
    let forced: NodeJS.Timeout | undefined
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    // Try complete NDJSON lines immediately, preserving split UTF-8 and the
    // exact raw bytes for the authoritative parser. The native helper appends
    // a binary ACJW/exit trailer, never a JSON object.
    let consumed = 0
    let pending: Buffer[] = []
    function observe(line: Buffer) {
      if (!opts.onJsonLine || signal?.aborted || reason) return
      try {
        const event: unknown = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(line))
        if (event && typeof event === 'object' && !Array.isArray(event))
          opts.onJsonLine(event as Record<string, unknown>)
      } catch {
        /* The adapter handles malformed data after exit. */
      }
    }
    function tap(chunk: Buffer) {
      let index = 0
      while (index < chunk.length) {
        const newline = chunk.indexOf(10, index)
        if (newline < 0) {
          pending.push(chunk.subarray(index))
          return
        }
        pending.push(chunk.subarray(index, newline))
        const line = Buffer.concat(pending)
        pending = []
        consumed += line.length + 1
        observe(line)
        index = newline + 1
      }
    }

    function stop(code: string) {
      if (reason) return
      reason = code
      // EOF is also delivered if the entire daemon exits unexpectedly.
      worker.stdin.end()
      forced = setTimeout(() => {
        loss = true
        worker.kill()
        reject(fault('JOB_UNKNOWN'))
      }, 8_000)
    }
    const cancel = () => stop('CANCELLED')
    const timer = setTimeout(() => stop('TIMEOUT'), timeoutMs)
    signal?.addEventListener('abort', cancel, { once: true })

    function receive(dst: Buffer[], chunk: Buffer) {
      total += chunk.length
      if (total > maxBytes + 8) stop('OUTPUT_LIMIT')
      else {
        dst.push(chunk)
        if (dst === stdout && opts.onJsonLine && !reason) tap(chunk)
      }
    }
    worker.stdout.on('data', (buf) => receive(stdout, buf))
    worker.stderr.on('data', (buf) => receive(stderr, buf))
    for (const stream of [worker.stdout, worker.stderr]) {
      stream.on('error', () => {
        loss = true
        stop('JOB_UNKNOWN')
      })
    }
    // Early startup failure closes the control pipe. The helper status below
    // distinguishes failure before launch from loss of process observation.
    worker.stdin.on('error', () => {})
    worker.on('error', () => {
      if (!worker.pid) reject(fault('JOB_FAILED', 'helper launch failed'))
      else {
        loss = true
        stop('JOB_UNKNOWN')
      }
    })
    worker.on('close', (status) => {
      signal?.removeEventListener('abort', cancel)
      clearTimeout(timer)
      clearTimeout(forced)
      if (loss) return reject(fault('JOB_UNKNOWN'))
      if (status === 41)
        return reject(fault('JOB_FAILED', Buffer.concat(stderr).toString().trim().slice(0, 120)))
      if (status === 44) return reject(fault('INPUT_INCOMPLETE'))
      if (status !== 0 && status !== 43) return reject(fault('JOB_UNKNOWN'))
      if (reason) return reject(fault(reason))
      const out = Buffer.concat(stdout)
      if (status !== 0 || out.length < 8 || out.readUInt32LE(out.length - 8) !== 0x574a4341)
        return reject(fault('JOB_UNKNOWN'))
      if (opts.onJsonLine && consumed < out.length - 8) observe(out.subarray(consumed, out.length - 8))
      resolve({
        code: out.readUInt32LE(out.length - 4),
        stdout: out.toString('utf8', 0, out.length - 8),
        stderr: Buffer.concat(stderr).toString('utf8'),
      })
    })
    worker.stdin.write(payload)
  })
}

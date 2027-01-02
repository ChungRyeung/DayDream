// The Rust process sees fixed operation names and the existing socket tuple.
// It receives neither request bodies nor provider credentials.
import { dirname, join } from 'node:path'
import { hashBody } from '../shared/local.ts'
import { runManaged } from './runner.ts'
import { executionBinary } from './rust-host.ts'

type Provider = 'ollama' | 'lmstudio'
type Method = 'GET' | 'POST' | 'CHECK'
export type ConnectionOwner = { executable: string; version: string | null; identity: string }
export type LocalRequest = { method: Method; path: string }

function denied(): never {
  throw Object.assign(Error('LOCAL_OWNER_UNVERIFIED'), { code: 'LOCAL_OWNER_UNVERIFIED' })
}

async function query(helper: string, args: string[], signal: AbortSignal) {
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  const res = await runManaged(helper, args, {
    env: { SystemRoot: root, WINDIR: root, PATH: join(root, 'System32') },
    cwd: dirname(helper),
    timeoutMs: 6000,
    maxBytes: 8192,
    signal,
  })
  if (signal.aborted || res.code !== 0 || res.stderr) denied()
  return res.stdout
}

function fields(text: string) {
  const [protocol, ...rows] = text.replace(/\r?\n$/, '').split(/\r?\n/)
  if (protocol !== 'M6OWNER1' || rows.some(row=>/[\p{Cc}\ufffd]/u.test(row))) denied()
  return rows
}

export function readOwner(text: string, request: LocalRequest): ConnectionOwner {
  const data = fields(text)
  const [executable, version, pid, started, image, method, path] = data
  if (data.length !== 7 || !/^[A-Z]:\\.+\.exe$/i.test(executable) || version.length > 128 ||
      !/^[1-9]\d{0,9}$/.test(pid) || !/^[1-9]\d{0,19}$/.test(started) ||
      !/^[a-f0-9]{56}$/.test(image) || method !== request.method || path !== request.path) denied()
  return {
    executable,
    version: version || null,
    identity: hashBody({ executable, version, pid, started, image }),
  }
}

export async function nativeOwner(provider: Provider, peer: number, signal: AbortSignal,
  request: LocalRequest = { method: 'CHECK', path: '-' }) {
  const helper = executionBinary('Owner')
  if (!helper) return
  const text = await query(helper, [provider, String(peer), String(process.pid), request.method, request.path], signal)
  return readOwner(text, request)
}

// Authorize only the independent 'lms link status --json' executable. Its
// signed image must match the image rechecked immediately before dispatch.
export async function linkImage(exe: string, signal: AbortSignal) {
  const helper = executionBinary('Owner')
  if (!helper) return
  const data = fields(await query(helper, ['link', exe], signal))
  if (data.length !== 3 || data[0] !== exe || !/^[a-f0-9]{56}$/.test(data[2])) denied()
  return hashBody(data)
}

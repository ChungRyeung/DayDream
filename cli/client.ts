import { randomBytes, randomUUID } from 'node:crypto'
import { fork } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { host, port, version } from '../shared/contracts.ts'
import { challenge, hashBody, home, tokenPath } from '../shared/local.ts'
import { enableRemote, type RemoteOptions } from './remote.ts'

const origin = 'http://' + host + ':' + port + '/api'
const journal = join(home, 'outbox')
const options = { redirect: 'error' as const, signal: () => AbortSignal.timeout(10_000) }
export async function connect() {
  const nonce = randomBytes(32).toString('hex')
  const hello = await fetch(origin + '/hello/' + nonce, {
    redirect: options.redirect,
    signal: options.signal(),
  }).catch((e) => {
    throw new Error(e.cause?.code === 'ECONNREFUSED' ? 'DAEMON_OFFLINE' : 'PORT_UNAVAILABLE')
  })
  if (!hello.ok || !existsSync(tokenPath)) throw new Error('PORT_IN_USE')
  const token = readFileSync(tokenPath, 'utf8')
  const proof = await hello.json().catch(() => null)
  if (!/^[0-9a-f]{64}$/.test(token) || proof?.proof !== challenge(token, nonce))
    throw new Error('WRONG_DAEMON')
  async function api<T>(path: string, body?: object, key?: string): Promise<T> {
    const headers: Record<string, string> = { 'X-Canvas': token }
    if (body) headers['Content-Type'] = 'application/json'
    if (key) headers['Idempotency-Key'] = key
    const res = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers,
      signal:
        /^\/(?:providers|flows\/(?:plan|run)$|runs$|runs\/[^/]+\/(?:prepare|retry|withdraw)|bots\/[^/]+\/resume$|bot-automations\/[^/]+\/toggle$|plan|sessions|questions|preview)/.test(
          path,
        )
          ? AbortSignal.timeout(90000)
          : body && /\/(apply|recover|undo|exports|gc)$/.test(path)
            ? AbortSignal.timeout(1100000)
            : options.signal(),
      redirect: options.redirect,
    })
    const value = await res.json()
    if (!res.ok) throw Object.assign(new Error(value.error ?? 'HTTP_' + res.status), { status: res.status })
    return value as T
  }
  async function send<T>(path: string, body: object, onJournal?: (key: string) => void): Promise<T> {
    const key = randomUUID()
    mkdirSync(journal, { recursive: true })
    const entry = { key, owner: 'pc', path, hash: hashBody(body), time: new Date().toISOString() }
    const receipt = join(journal, key)
    writeFileSync(receipt, JSON.stringify(entry), { flag: 'wx', flush: true })
    if (onJournal) onJournal(key)
    else console.error('요청 키 ' + key)
    const result = await api<T>(path, body, key).catch((e) => {
      if (e.status >= 400 && e.status < 500)
        writeFileSync(receipt + '.ok', 'rejected ' + e.status, { flag: 'wx' })
      throw e
    })
    writeFileSync(receipt + '.ok', 'ack', { flag: 'wx' })
    return result
  }
  return { api, send }
}
export function pending() {
  if (!existsSync(journal)) return []
  return readdirSync(journal).filter(
    (k) => /^[0-9a-f-]{36}$/.test(k) && !existsSync(join(journal, k + '.ok')),
  )
}
export function acknowledge(key: string) {
  if (pending().includes(key)) writeFileSync(join(journal, key + '.ok'), 'confirmed', { flag: 'wx' })
}
export async function up(remote?: RemoteOptions) {
  try {
    const { api } = await connect()
    const info = await api<{ version: string }>('/health')
    if (info.version !== version) throw new Error('VERSION_MISMATCH')
    if (remote) await enableRemote(api, remote)
    return remote ? { ...info, remote } : info
  } catch (e) {
    if ((e as Error).message !== 'DAEMON_OFFLINE') throw e
  }
  await new Promise<void>((resolve, reject) => {
    const child = fork(fileURLToPath(new URL('../daemon/main.ts', import.meta.url)), [], {
      detached: true,
      windowsHide: true,
      env: remote
        ? { ...process.env, AC_REMOTE_ORIGIN: remote.origin, AC_REMOTE_PORT: String(remote.port) }
        : process.env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
    })
    const timer = setTimeout(() => reject(new Error('STARTUP_TIMEOUT')), 20_000)
    child.once('message', (msg: { ready?: boolean; error?: string }) => {
      clearTimeout(timer)
      child.unref()
      if (msg.ready) resolve()
      else reject(new Error(msg.error ?? 'STARTUP_FAILED'))
    })
    child.once('exit', () => {
      clearTimeout(timer)
      reject(new Error('STARTUP_FAILED'))
    })
    child.once('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
  })
  const info = await (await connect()).api<{ version: string }>('/health')
  return remote ? { ...info, remote } : info
}

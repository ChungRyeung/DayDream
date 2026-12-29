import { spawn } from 'node:child_process'
import { m6 } from './rust-host.ts'
import { managedDuplex, type DuplexServer } from './rust-duplex.ts'
import { lstat, mkdtemp, readdir, realpath, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { looksSecret, version } from '../shared/contracts.ts'
import { diagnoseCodexAccount, featureArgs, restrictedEnv } from './codex.ts'
import { liveArgs } from './codex-live.ts'
import type { Quota } from './usage-report.ts'

type Usage = {
  status: 'connected' | 'offline' | 'unavailable' | 'login'
  at: number
  limits?: Quota[]
  lifetime?: number
}
type Read = (
  method: 'initialize' | 'initialized' | 'config/read' | 'account/read' | 'account/rateLimits/read' | 'account/usage/read',
  params?: object,
) => Promise<unknown>
const endpoint = 'https://chatgpt.com/backend-api/'
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const status = (status: Usage['status']): Usage => ({ status, at: Date.now() })

// Account reads have no worker, user prompt, model selection, or thread. Preferences
// for real turns remain subject to the stricter, separate live execution checks.
function accountConfig(response: unknown) {
  const c = record(record(response).config)
  const features = record(c.features)
  const locked = c.forced_login_method === 'chatgpt' && c.chatgpt_base_url === endpoint &&
    c.model_provider === 'openai' && c.openai_base_url == null && c.proxy == null &&
    c.approval_policy === 'never' && c.sandbox_mode === 'read-only' &&
    c.web_search === 'disabled' && c.project_doc_max_bytes === 0 &&
    !!c.mcp_servers && typeof c.mcp_servers === 'object' && !Array.isArray(c.mcp_servers) &&
    featureArgs.every((flag, i) => i % 2 === 0 || features[flag] === false)
  if (!locked) return
  const entries = Object.entries(record(c.mcp_servers))
  if (entries.length > 64 || entries.some(([name]) =>
    !/^[a-zA-Z0-9_-]{1,80}$/.test(name) || looksSecret(name))) return
  return entries.filter(([, value]) => record(value).enabled !== false).map(([name]) => name)
}

function windows(response: unknown): Quota[] {
  const data = record(response)
  const quota = record(record(data.rateLimitsByLimitId).codex ?? data.rateLimits)
  if (quota.limitId != null && quota.limitId !== 'codex') return []
  return [quota.primary, quota.secondary].flatMap(value => {
    const { windowDurationMins: window, usedPercent: percent, resetsAt } = record(value)
    if (typeof window !== 'number' || !Number.isSafeInteger(window) || window < 1 || window > 366 * 1440 ||
        typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) return []
    const item: Quota = { window, percent }
    if (typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) && resetsAt > 0 &&
        resetsAt * 1000 <= Date.now() + 366 * 86400000) item.reset = resetsAt * 1000
    return [item]
  })
}

// Project paths, account identifiers, daily buckets and credit data never leave
// this adapter. Only known numeric fields may enter the dashboard snapshot.
export async function readCodexUsage(read: Read, cwd: string): Promise<Usage> {
  return protocol(read, cwd)
}

async function protocol(read: Read, cwd: string, disable?: string[]): Promise<Usage> {
  await read('initialize', { clientInfo: { name: 'daydream', title: 'DayDream', version } })
  await read('initialized', {})
  const enabled = accountConfig(await read('config/read', { cwd, includeLayers: false, excludeOrigins: true }))
  if (!enabled || enabled.length) {
    // Some CLIs merge an empty mcp_servers table into user settings. End
    // this inspection before any account read and retry once with each
    // safe table key explicitly disabled. No server definitions are copied.
    if (enabled && disable && !disable.length) disable.push(...enabled)
    return status('unavailable')
  }
  const info = record(await read('account/read', { refreshToken: false }))
  if (info.requiresOpenaiAuth !== true || record(info.account).type !== 'chatgpt') return status('login')
  const limits = windows(await read('account/rateLimits/read').catch(() => undefined))
  const usage = record(await read('account/usage/read').catch(() => undefined))
  const count = record(usage.summary).lifetimeTokens
  const lifetime = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined
  if (!limits.length && lifetime == null) return status('offline')
  return { ...status('connected'), ...(limits.length ? { limits } : {}), ...(lifetime != null ? { lifetime } : {}) }
}

async function stdio(executable: string, cwd: string, signal: AbortSignal, disable: string[], fingerprint?:string) {
  signal.throwIfAborted()
  const args = [
    ...liveArgs(featureArgs), '-c', 'chatgpt_base_url=' + JSON.stringify(endpoint),
    ...disable.flatMap(name => ['-c', 'mcp_servers.' + name + '.enabled=false']),
  ]
  const env = restrictedEnv(process.env)
  const managed = m6 ? await managedDuplex(executable,args,{env,cwd,signal,timeoutMs:15_000,fingerprint}) : undefined
  const child: DuplexServer = managed ?? spawn(executable, args, { env, cwd, windowsHide: true, shell: false, stdio: 'pipe' })
  let pending: ReturnType<typeof Promise.withResolvers<unknown>> | undefined
  let seq = 0, bytes = 0, closed = false, accountRead = false
  let requested: Parameters<Read>[0] | undefined
  const fail = () => {
    closed = true
    pending?.reject(new Error('CODEX_USAGE_CLOSED'))
    pending = undefined
  }
  const bound = (b: Buffer) => {
    bytes += b.length
    if (bytes > 2 * 1024 * 1024) {
      fail()
      child.kill()
    }
  }
  child.stdout.on('data', bound)
  child.stderr.on('data', bound)
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  for (const stream of [child, child.stdin, child.stdout, child.stderr, lines]) stream.on('error', fail)
  const done = Promise.withResolvers<void>()
  child.once('close', () => { fail(); done.resolve() })
  signal.addEventListener('abort', fail, { once: true })
  lines.on('line', line => {
    if (closed) return
    try {
      const msg = record(JSON.parse(line))
      if (msg.method !== undefined) {
        // Never service requests for external credentials, approvals, or tools.
        // The CLI can announce its initial login before account/read. Any
        // subsequent account change invalidates both numbers in this sample.
        if (msg.id !== undefined || (msg.method === 'account/updated' && accountRead) ||
            String(msg.method).startsWith('mcpServer/') || String(msg.method).startsWith('hook/')) fail()
        return
      }
      if (!pending || msg.id !== seq) return fail()
      if (requested === 'account/read') accountRead = true
      if (msg.error) pending.reject(new Error('CODEX_USAGE_REJECTED'))
      else pending.resolve(msg.result)
      pending = undefined
    } catch { fail() }
  })
  try {
    const usage = await protocol(async (method, params) => {
      if (signal.aborted || closed || pending || !child.stdin.writable) throw new Error('CODEX_USAGE_CLOSED')
      requested = method
      const id = method === 'initialized' ? undefined : ++seq
      if (id) pending = Promise.withResolvers<unknown>()
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
      return pending?.promise
    }, cwd, disable)
    return closed ? status('offline') : usage
  } finally {
    signal.removeEventListener('abort', fail)
    lines.close()
    child.stdin.end()
    if (managed) await managed.shutdown()
    else {
      const timer = setTimeout(() => { child.kill(); done.resolve() }, 1000)
      await done.promise
      clearTimeout(timer)
    }
  }
}

export async function codexAccountUsage(): Promise<Usage> {
  if (process.platform !== 'win32') return status('unavailable')
  const signal = AbortSignal.timeout(15_000)
  let cwd: string | undefined
  try {
    cwd = await mkdtemp(join(tmpdir(), 'dd-codex-usage-'))
    const profile = await diagnoseCodexAccount(cwd, signal)
    if (profile.reasons.includes('CODEX_CHATGPT_LOGIN_REQUIRED')) return status('login')
    const exe = profile.executable
    if (!profile.available || profile.controls !== 'flags_checked' || profile.auth !== 'chatgpt' ||
        !exe || !isAbsolute(exe) || basename(exe).toLowerCase() !== 'codex.exe' || !(await lstat(exe)).isFile() ||
        !(await lstat(cwd)).isDirectory() || (await realpath(cwd)).toLowerCase() !== cwd.toLowerCase() ||
        (await readdir(cwd)).length) return status('unavailable')
    const disable: string[] = []
    const first = await stdio(exe, cwd, signal, disable, profile.fingerprint)
    if (!disable.length || (await readdir(cwd)).length) return first
    return await stdio(exe, cwd, signal, disable, profile.fingerprint)
  } catch {
    return status('offline')
  } finally {
    if (cwd) await rmdir(cwd).catch(() => {})
  }
}

import type { FastifyInstance, FastifyRequest } from 'fastify'
import { mkdtemp, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from '../shared/flow.ts'
import { id, Problem, port } from '../shared/contracts.ts'
import { openPty, type PtySession } from './conpty.ts'
import { diagnostics } from './providers.ts'
import { requireVerifiedLocal, requiresLocalInference } from './provider-policy.ts'
import { defaultOllamaModel } from '../web/graph.js'
import { featureArgs, restrictedEnv } from './codex.ts'
import { environment } from './cloud.ts'
import { binding, getOperator, type Binding, type Connection } from './workflow-tty.ts'
import type { Engine } from './engine.ts'

// Only the interactive PC view owns a console. Never expose a command, working
// directory, environment, model tag, system shell or terminal input to a flow.
const roles = { plan: 'ollama', code: 'codex', test: 'claude', review: 'codex' } as const
type Role = keyof typeof roles
const dims = { cols: z.number().int().min(20).max(420), rows: z.number().int().min(6).max(190) }
const base = z.strictObject({ owner: id })
const start = base.extend({ role: z.enum(['plan', 'code', 'test', 'review']), ...dims })
const handle = base.extend({ id })
const attach = base.extend({ target: binding, ...dims })
const adopt = handle.extend({
  text: z
    .string()
    .trim()
    .min(1)
    .max(1024 * 1024),
})
const send = handle.extend({ sequence: z.number().int().positive(), data: z.string().min(1).max(8192) })
const resize = handle.extend(dims)
const read = base.extend({
  cursors: z.array(z.strictObject({ id, after: z.number().int().nonnegative() })).max(4),
})
type Entry = {
  id: string
  owner: string
  role: Role
  target?: Binding
  connection?: Connection
  placed?: boolean
  submitted?: boolean
  cols: number
  rows: number
  last: number
  state: 'starting' | 'running' | 'exited' | 'failed'
  exit?: number
  reason?: string
  pty?: PtySession
  stop: AbortController
  done?: Promise<void>
  input: number
  seq: number
  blocks: { seq: number; value: Buffer }[]
  bytes: number
  notify: Set<() => void>
}
const live = (s: Entry) => s.state === 'running' || s.state === 'starting'
function wake(s: Entry) {
  for (const done of [...s.notify]) done()
}
function safeError(e: unknown) {
  const message = (e as Error)?.message
  return /^[A-Z][A-Z_\d]{1,69}$/.test(message) ? message : 'PTY_START_FAILED'
}
function append(s: Entry, chunk: Buffer) {
  // Preserve split UTF-8 and VT sequences. Each tab decodes its own ordered buffer.
  for (let i = 0; i < chunk.length; i += 32768) {
    const b = Buffer.from(chunk.subarray(i, i + 32768))
    s.blocks.push({ seq: ++s.seq, value: b })
    s.bytes += b.length
  }
  while (s.bytes > 1024 * 1024 || s.blocks.length > 4096) s.bytes -= s.blocks.shift()!.value.length
  wake(s)
}
function describe(s: Entry) {
  return {
    id: s.id,
    role: s.target?.role ?? s.role,
    call: s.target?.call,
    placed: s.placed,
    submitted: s.submitted,
    provider: roles[s.role],
    model: s.connection?.model ?? (s.role === 'plan' ? defaultOllamaModel : undefined),
    state: s.state,
    exit: s.exit,
    reason: s.reason,
    cols: s.cols,
    rows: s.rows,
    input: s.input,
    pid: s.pty?.pid,
  }
}
function frame(s: Entry, after: number) {
  const skipped = after < (s.blocks[0]?.seq ?? 1) - 1
  const blocks = s.blocks.filter((x) => x.seq > after).slice(0, 256)
  return {
    ...describe(s),
    after,
    skipped,
    cursor: blocks.at(-1)?.seq ?? after,
    data: Buffer.concat(blocks.map((b) => b.value)).toString('base64'),
  }
}
export async function terminalSpec(role: Role, connection?: Connection) {
  const provider = roles[role]
  const [p] = await diagnostics(provider, provider === 'ollama')
  if (connection) {
    const expected = connection.profile
    if (
      p.provider !== expected.provider ||
      p.auth !== expected.auth ||
      p.version !== expected.version ||
      p.executable !== expected.executable ||
      p.fingerprint !== expected.fingerprint ||
      p.profileId !== expected.profileId ||
      (connection.model && !p.models.includes(connection.model))
    )
      throw new Problem(409, 'PROFILE_CHANGED')
  }
  if (!p.available || !p.executable) throw new Problem(409, p.reasons[0] ?? 'PROFILE_UNAVAILABLE')
  const js = provider === 'claude' && p.executable.endsWith('.js')
  if (!js && basename(p.executable).toLowerCase() !== provider + '.exe')
    throw new Problem(403, 'PTY_PROFILE_MISMATCH')
  const executable = js ? process.execPath : p.executable
  let args: string[]
  const env = provider === 'claude' ? environment('claude', process.env) : restrictedEnv(process.env)
  if (provider === 'ollama') {
    const model = connection?.model ?? defaultOllamaModel
    requireVerifiedLocal(p, model)
    delete env.CODEX_HOME
    env.OLLAMA_HOST = '127.0.0.1:11434'
    env.OLLAMA_NO_CLOUD = '1'
    env.OLLAMA_NOHISTORY = '1'
    args = ['run', model, '--hidethinking', '--think=false']
  } else if (provider === 'codex') {
    if (p.auth !== 'chatgpt') throw new Problem(403, 'CODEX_LOGIN_REQUIRED')
    args = [
      '--no-daemon',
      '--sandbox',
      'read-only',
      '--ask-for-approval',
      'never',
      ...featureArgs,
      '-c',
      'mcp_servers={}',
      '-c',
      'project_doc_max_bytes=0',
      '-c',
      'model_provider="openai"',
      '-c',
      'web_search="disabled"',
      '-c',
      'history.persistence="none"',
    ]
  } else {
    if (p.auth !== 'claude.ai') throw new Problem(403, 'CLAUDE_LOGIN_REQUIRED')
    args = [
      ...(js ? [p.executable] : []),
      '--safe-mode',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--permission-mode',
      'dontAsk',
      '--disable-slash-commands',
      '--tools',
      '',
    ]
  }
  if (provider === 'claude') env.CLAUDE_CODE_SKIP_PROMPT_HISTORY = '1'
  if (connection?.model && provider !== 'ollama') args.push('--model', connection.model)
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  return { args, executable, env }
}
export function registerStudio(
  app: FastifyInstance,
  home: string,
  backend = { open: openPty, spec: terminalSpec },
  engine?: Engine,
) {
  const pool = new Map<string, Entry>()
  let closing = false
  function pc(req: FastifyRequest) {
    if (
      closing ||
      requiresLocalInference() ||
      req.headers['sec-fetch-site'] !== 'same-origin' ||
      req.headers.origin !== 'http://127.0.0.1:' + port ||
      req.headers['x-canvas-recorded']
    )
      throw new Problem(403, 'STUDIO_PC_ONLY')
  }
  function get(b: { id: string; owner: string }) {
    const s = pool.get(b.id)
    if (!s || s.owner !== b.owner) throw new Problem(404, 'TERMINAL_GONE')
    s.last = Date.now()
    return s
  }
  function stop(s: Entry) {
    s.stop.abort()
    s.pty?.close()
    wake(s)
  }
  async function release(s: Entry) {
    stop(s)
    await s.done
    pool.delete(s.id)
    s.blocks.length = 0
    s.bytes = 0
  }
  async function run(s: Entry) {
    let cwd: string | undefined
    try {
      const spec = await backend.spec(s.role, s.connection)
      if (s.stop.signal.aborted) return
      cwd = await mkdtemp(join(home, 'ac-console-'))
      const { cols, rows } = s
      const finished = Promise.withResolvers<number>()
      s.pty = await backend.open({
        ...spec,
        cwd,
        cols: s.cols,
        rows: s.rows,
        signal: s.stop.signal,
        onData: (b) => append(s, b),
        onExit: finished.resolve,
      })
      if (s.stop.signal.aborted) s.pty.close()
      else if (s.cols !== cols || s.rows !== rows) s.pty.resize(s.cols, s.rows)
      s.state = 'running'
      wake(s)
      s.exit = await finished.promise
      if (s.exit !== 0 && !s.stop.signal.aborted) {
        s.reason = 'PTY_PROCESS_EXIT'
        s.state = 'failed'
      }
    } catch (e) {
      s.pty?.close()
      if (!s.stop.signal.aborted) {
        s.reason = safeError(e)
        s.state = 'failed'
      }
    } finally {
      if (s.state !== 'failed') s.state = 'exited'
      s.pty = undefined
      s.connection?.release()
      wake(s)
      if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    }
  }
  const timer = setInterval(() => {
    for (const s of pool.values()) if (Date.now() - s.last > 120000) void release(s)
  }, 15000)
  timer.unref()
  app.addHook('onClose', async () => {
    closing = true
    clearInterval(timer)
    await Promise.all([...pool.values()].map(release))
  })
  app.post('/api/studio/start', async (req) => {
    pc(req)
    const b = start.parse(req.body)
    const old = [...pool.values()].find((s) => !s.target && s.owner === b.owner && s.role === b.role)
    if (old) return describe(old)
    if (pool.size >= 8) throw new Problem(409, 'TERMINAL_LIMIT')
    const s: Entry = {
      ...b,
      id: randomUUID(),
      state: 'starting',
      last: Date.now(),
      stop: new AbortController(),
      input: 0,
      seq: 0,
      bytes: 0,
      blocks: [],
      notify: new Set(),
    }
    pool.set(s.id, s)
    s.done = run(s)
    return describe(s)
  })
  app.post('/api/studio/attach', async (req) => {
    pc(req)
    if (!engine) throw new Problem(403, 'LIVE_CONTROL_DENIED')
    const b = attach.parse(req.body)
    const existing = [...pool.values()].find(
      (s) => s.owner === b.owner && s.target?.call === b.target.call && live(s),
    )
    if (existing) {
      getOperator(engine, b.target.runId)
      if (
        existing.stop.signal.aborted ||
        existing.target?.role !== b.target.role ||
        existing.target?.runId !== b.target.runId ||
        existing.target?.attempt !== b.target.attempt
      )
        throw new Problem(409, 'TTY_CALL_CHANGED')
      return describe(existing)
    }
    if (pool.size >= 8) throw new Problem(409, 'TERMINAL_LIMIT')
    const s: Entry = {
      ...b,
      id: randomUUID(),
      role: 'code',
      last: Date.now(),
      state: 'starting',
      stop: new AbortController(),
      input: 0,
      seq: 0,
      blocks: [],
      bytes: 0,
      notify: new Set(),
    }
    s.connection = getOperator(engine, b.target.runId).tty.bind(b.target, s.id, () => stop(s))
    s.role =
      s.connection.profile.provider === 'ollama'
        ? 'plan'
        : s.connection.profile.provider === 'claude'
          ? 'test'
          : 'code'
    pool.set(s.id, s)
    s.done = run(s)
    return describe(s)
  })
  function linked(s: Entry) {
    if (!s.connection || !s.target || !s.pty || s.stop.signal.aborted || s.state !== 'running' || !engine)
      throw new Problem(409, 'TERMINAL_CLOSED')
    getOperator(engine, s.target.runId)
    return s.connection
  }
  app.post('/api/studio/preview', async (req) => {
    pc(req)
    const s = get(handle.parse(req.body))
    return { text: linked(s).preview() }
  })
  app.post('/api/studio/place', async (req) => {
    pc(req)
    const s = get(handle.parse(req.body)),
      c = linked(s)
    await backend.spec(s.role, c)
    await c.place((text) => {
      linked(s)
      // Single-line type-in only. Never inject Return or answer a trust prompt.
      const bytes = Buffer.from(text, 'utf8')
      try {
        for (let offset = 0; offset < bytes.length; offset += 32768)
          s.pty!.write(bytes.subarray(offset, offset + 32768))
      } catch (error) {
        stop(s)
        throw error
      }
      s.placed = true
    })
    return { placed: true }
  })
  app.post('/api/studio/adopt', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    pc(req)
    const b = adopt.parse(req.body),
      s = get(b),
      c = linked(s)
    if (!s.submitted) throw new Problem(409, 'TTY_TASK_REQUIRED')
    await backend.spec(s.role, c)
    linked(s).adopt(b.text)
    return { ok: true }
  })
  app.post('/api/studio/read', async (req) => {
    pc(req)
    const b = read.parse(req.body)
    const queries = b.cursors.map(({ id, after }) => ({ s: get({ id, owner: b.owner }), after }))
    if (queries.length && queries.every(({ s, after }) => live(s) && s.seq === after)) {
      if (queries.some(({ s }) => s.notify.size >= 3)) throw new Problem(429, 'TERMINAL_BUSY')
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(t)
          for (const { s } of queries) s.notify.delete(finish)
          resolve()
        }
        const t = setTimeout(finish, 950)
        for (const { s } of queries) s.notify.add(finish)
      })
    }
    return queries.map(({ s, after }) => frame(s, after))
  })
  app.post('/api/studio/input', async (req) => {
    pc(req)
    const b = send.parse(req.body),
      s = get(b)
    if (!s.pty || s.state !== 'running' || s.stop.signal.aborted) throw new Problem(409, 'TERMINAL_CLOSED')
    if (b.sequence === s.input) return { sequence: s.input }
    if (b.sequence !== s.input + 1) throw new Problem(409, 'TERMINAL_STALE')
    s.pty.write(Buffer.from(b.data, 'utf8'))
    if (s.placed && b.data === '\r') s.submitted = true
    s.input = b.sequence
    return { sequence: s.input }
  })
  app.post('/api/studio/resize', async (req) => {
    pc(req)
    const b = resize.parse(req.body),
      s = get(b)
    if (s.pty && s.state === 'running') s.pty.resize(b.cols, b.rows)
    s.cols = b.cols
    s.rows = b.rows
    return { ok: true }
  })
  app.post('/api/studio/close', async (req) => {
    pc(req)
    const s = get(handle.parse(req.body))
    await release(s)
    return { ok: true }
  })
}

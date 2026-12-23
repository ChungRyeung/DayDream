import { createHmac, timingSafeEqual } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { clean, host, looksSecret, Problem } from '../shared/contracts.ts'
import { z } from '../shared/flow.ts'
import { sha } from '../shared/local.ts'
import { runManaged } from './runner.ts'
import type { Store } from './store.ts'

const login = z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/)
export const githubRepo = z
  .string()
  .trim()
  .max(140)
  .refine((repo) => {
    const parts = repo.split('/')
    const name = parts[1] ?? ''
    return (
      parts.length === 2 &&
      login.safeParse(parts[0]).success &&
      /^[a-zA-Z0-9._-]{1,100}$/.test(name) &&
      !['.', '..'].includes(name) &&
      !/\.git$/i.test(name)
    )
  })
const positive = z.number().int().positive()
const account = z.object({ id: positive, login })
const repository = z.object({ id: positive, full_name: githubRepo })
const comment = z.object({
  id: positive,
  user: z.object({ id: positive }),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime().optional(),
  body: z.string().max(2 * 65536),
  html_url: z.string().max(512),
})
const created = z.object({
  action: z.literal('created'),
  sender: z.object({ id: positive }),
  repository,
  comment,
  issue: z.object({ number: positive }),
})

export type GithubSource = { repo: string; repositoryId: number; actorId: number; login: string }
export type BotEvent = {
  id: string
  repo: string
  repositoryId: number
  actorId: number
  at: string
  body: string
  url: string
}
type ReadApi = (endpoint: string) => Promise<unknown>

function unavailable(code = 'BOT_GITHUB_INVALID_RESPONSE'): never {
  throw new Problem(409, code)
}

async function ghExecutable() {
  const candidates = process.env.AC_GH_EXE
    ? [process.env.AC_GH_EXE]
    : [
        join(process.env.ProgramFiles ?? 'C:\\Program Files', 'GitHub CLI', 'gh.exe'),
        ...(process.env.LOCALAPPDATA
          ? [join(process.env.LOCALAPPDATA, 'Programs', 'GitHub CLI', 'gh.exe')]
          : []),
      ]
  for (const file of candidates) {
    if (!/^[a-z]:[\\/]/i.test(file) || basename(file).toLowerCase() !== 'gh.exe') continue
    const info = await lstat(file).catch(() => undefined)
    if (info?.isFile() && !relative(file, await realpath(file))) return file
  }
  return unavailable('BOT_GH_NOT_INSTALLED')
}

// Run only read-only, fixed github.com endpoints in the CLI installation directory.
// Never forward graph variables, the remote cookie, proxy settings or webhook secret.
async function readGithub(endpoint: string) {
  const exe = await ghExecutable()
  const env: NodeJS.ProcessEnv = {
    GH_HOST: 'github.com',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    GH_PAGER: '',
    NO_COLOR: '1',
  }
  for (const k of [
    'SystemRoot',
    'WINDIR',
    'USERPROFILE',
    'LOCALAPPDATA',
    'APPDATA',
    'HOMEDRIVE',
    'HOMEPATH',
    'TEMP',
    'TMP',
    'GH_CONFIG_DIR',
    'GH_TOKEN',
    'GITHUB_TOKEN',
  ]) {
    if (process.env[k]) env[k] = process.env[k]
  }
  env.PATH = join(env.SystemRoot ?? 'C:\\Windows', 'System32')
  const result = await runManaged(exe, ['api', '--hostname', 'github.com', '--method', 'GET', endpoint], {
    cwd: dirname(exe),
    env,
    timeoutMs: 12000,
    maxBytes: 16 * 1024 * 1024,
  }).catch(() => unavailable('BOT_GH_UNAVAILABLE'))
  if (result.code !== 0) unavailable('BOT_GH_LOGIN_OR_ACCESS')
  try {
    return JSON.parse(result.stdout) as unknown
  } catch {
    return unavailable()
  }
}

export async function connectGithub(repo: string, read: ReadApi = readGithub): Promise<GithubSource> {
  const path = githubRepo.parse(repo)
  const who = account.safeParse(await read('user'))
  if (!who.success) unavailable('BOT_GH_LOGIN_OR_ACCESS')
  const source = repository.safeParse(await read('repos/' + path))
  if (!source.success || source.data.full_name.toLowerCase() !== path.toLowerCase())
    unavailable('BOT_GITHUB_SOURCE_CHANGED')
  return {
    repo: source.data.full_name,
    repositoryId: source.data.id,
    actorId: who.data.id,
    login: who.data.login,
  }
}

export function matchesGithub(source: GithubSource, event: BotEvent) {
  return (
    source.repositoryId === event.repositoryId &&
    source.actorId === event.actorId &&
    source.repo.toLowerCase() === event.repo.toLowerCase()
  )
}

export function sanitizeEventBody(value: string) {
  // Strip private key blocks as a unit, including an incomplete final block.
  const content = clean(value.replace(/\r\n?/g, '\n').replaceAll('\t', ' '))
    .replace(/[\p{Cf}\u2028\u2029]/gu, '')
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi,
      '[redacted]',
    )
    .split('\n')
    .map((line) =>
      looksSecret(line) ||
      /(?:authorization|(?:token|pass(?:word)?|secret|api[-_]?key|credential)s?)["']?\s*[:=]|\bhttps?:\/\/[^\s/]+@|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[\w-]{8,}\.[\w-]+\.[\w-]+/i.test(
        line,
      )
        ? '[redacted]'
        : line,
    )
    .join('\n')
    .replaceAll('<', '‹')
    .replaceAll('>', '›')
  return '<<<\n' + content.trim().slice(0, 4088).toWellFormed() + '\n>>>'
}

function toEvent(repo: string, repositoryId: number, row: z.infer<typeof comment>, issue?: number): BotEvent {
  // Construct a canonical link only after verifying its repository and comment.
  const link =
    /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(issues|pull)\/([1-9]\d*)#issuecomment-([1-9]\d*)$/.exec(
      row.html_url,
    )
  if (
    !link ||
    link[1].toLowerCase() !== repo.toLowerCase() ||
    link[4] !== String(row.id) ||
    (issue !== undefined && String(issue) !== link[3])
  )
    unavailable()
  return {
    id: 'github:' + repositoryId + ':issue_comment:' + row.id,
    repo,
    repositoryId,
    actorId: row.user.id,
    at: new Date(row.created_at).toISOString(),
    url: 'https://github.com/' + repo + '/' + link[2] + '/' + link[3] + '#issuecomment-' + row.id,
    body: sanitizeEventBody(row.body),
  }
}

const pageSize = 50
const timestamp = z.iso.datetime()
function position(cursor: string) {
  const [start, page = '1', at = new Date().toISOString(), ...rest] = cursor.split('|')
  if (
    rest.length ||
    !timestamp.safeParse(start).success ||
    !timestamp.safeParse(at).success ||
    !/^[1-9]\d{0,7}$/.test(page)
  )
    unavailable('BOT_GITHUB_CURSOR_INVALID')
  return { start, page: Number(page), at }
}

export async function pollGithub(
  source: GithubSource,
  cursor: string,
  read: ReadApi = readGithub,
): Promise<{ events: BotEvent[]; cursor: string }> {
  const { start, page, at } = position(cursor)
  const verified = await connectGithub(source.repo, read)
  if (verified.actorId !== source.actorId || verified.repositoryId !== source.repositoryId)
    unavailable('BOT_GITHUB_SOURCE_CHANGED')
  // "since" is exclusive and compares updates. Keep a stable lower bound during
  // pagination, including when many comments share the same creation second.
  const floor = Date.parse(start)
  const since = new Date(Math.floor(floor / 1000) * 1000 - 1000).toISOString().replace('.000Z', 'Z')
  const query = new URLSearchParams({
    sort: 'created',
    direction: 'asc',
    since,
    per_page: String(pageSize),
    page: String(page),
  })
  const result = await read('repos/' + verified.repo + '/issues/comments?' + query)
  const rows = z
    .array(comment.extend({ user: comment.shape.user.nullable() }))
    .max(pageSize)
    .safeParse(result)
  if (!rows.success) unavailable()
  const events: BotEvent[] = []
  for (const row of rows.data) {
    if (row.user?.id !== source.actorId || Date.parse(row.created_at) < floor) continue
    // REST cannot prove that the original author was also the last editor.
    if (row.updated_at && Date.parse(row.updated_at) !== Date.parse(row.created_at)) continue
    events.push(toEvent(verified.repo, verified.repositoryId, { ...row, user: row.user }))
  }
  // The rule's durable event IDs absorb the small overlap and webhook races.
  const next =
    rows.data.length === pageSize
      ? [start, page + 1, at].join('|')
      : new Date(Math.max(floor, Date.parse(at) - 10000)).toISOString()
  return { events, cursor: next }
}

const maxBody = 256 * 1024
const freshnessMs = 5 * 60_000
const path = '/hooks/github'
const reject = (status: number): never => {
  throw new Problem(status, 'WEBHOOK_REJECTED')
}

export class BotWebhook {
  private store: Store
  private receive: (event: BotEvent) => void | Promise<void>
  private app?: FastifyInstance
  private pending = new Map<string, Promise<void>>()
  constructor(store: Store, receive: (event: BotEvent) => void | Promise<void>) {
    this.store = store
    this.receive = receive
  }
  get enabled() {
    return !!this.app?.server.listening
  }
  get port() {
    const addr = this.app?.server.address()
    return addr && typeof addr === 'object' ? addr.port : undefined
  }
  async start(env: NodeJS.ProcessEnv = process.env, port: 8767 | 0 = 8767) {
    if (env.AC_BOT_WEBHOOK !== '1') return
    if (this.app) throw new Problem(409, 'BOT_WEBHOOK_ACTIVE')
    const secret = env.AC_BOT_WEBHOOK_SECRET
    if (!secret || Buffer.byteLength(secret.trim()) < 32 || /[\r\n]/.test(secret))
      throw new Problem(400, 'BOT_WEBHOOK_SECRET_REQUIRED')
    const app = Fastify({
      logger: false,
      exposeHeadRoutes: false,
      trustProxy: false,
      bodyLimit: maxBody,
      requestTimeout: 10000,
      forceCloseConnections: 'idle',
    })
    app.removeAllContentTypeParsers()
    app.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: maxBody },
      (_req, bytes, done) => done(null, bytes),
    )
    app.addHook('onRequest', async (req, reply) => {
      reply.header('cache-control', 'no-store')
      if (req.method !== 'POST' || req.url !== path) reject(404)
      const h = req.headers
      if (
        ['cookie', 'origin', 'authorization', 'x-canvas', 'x-csrf-token', 'x-pair-claim'].some(
          (key) => h[key] !== undefined,
        )
      )
        reject(403)
      if (
        h['content-encoding'] ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'] ?? '')
      )
        reject(415)
    })
    app.setNotFoundHandler(async () => reject(404))
    app.setErrorHandler((e, _req, reply) => {
      const status = e instanceof Problem ? e.status : (e as { statusCode?: number }).statusCode
      return reply
        .code(status && [400, 401, 403, 404, 413, 415].includes(status) ? status : 503)
        .send({ ok: false })
    })
    app.post(path, async (req, reply) => {
      const h = req.headers
      const signature = h['x-hub-signature-256'],
        raw = req.body
      if (!Buffer.isBuffer(raw) || typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature))
        return reject(401)
      const expected = createHmac('sha256', secret).update(raw).digest()
      if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) reject(401)
      const delivery = h['x-github-delivery']
      if (typeof delivery !== 'string' || !z.uuid().safeParse(delivery).success) return reject(400)
      const ack = () => reply.code(202).send({ ok: true })
      if (h['x-github-event'] === 'ping') return ack()
      if (h['x-github-event'] !== 'issue_comment') return reject(400)
      let data: unknown
      try {
        data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
      } catch {
        return reject(400)
      }
      const action = z.object({ action: z.enum(['created', 'edited', 'deleted']) }).safeParse(data)
      if (!action.success) return reject(400)
      if (action.data.action !== 'created') return ack()
      const parsed = created.safeParse(data)
      if (!parsed.success) return reject(400)
      const { sender, repository, comment, issue } = parsed.data
      if (sender.id !== comment.user.id) reject(401)
      // GitHub does not sign a separate delivery timestamp. Only a freshly
      // created comment can trigger this route. Delayed ones are found by polling.
      if (Math.abs(Date.now() - Date.parse(comment.created_at)) > freshnessMs) reject(401)
      if (comment.updated_at && Date.parse(comment.updated_at) !== Date.parse(comment.created_at))
        return ack()
      let event: BotEvent
      try {
        event = toEvent(repository.full_name, repository.id, comment, issue.number)
      } catch {
        return reject(400)
      }
      await this.accept(delivery, event)
      return ack()
    })
    this.app = app
    try {
      await app.listen({ host, port })
    } catch {
      this.app = undefined
      await app.close()
      throw new Problem(409, 'BOT_WEBHOOK_LISTEN_FAILED')
    }
  }
  private async accept(delivery: string, event: BotEvent) {
    const kind = 'bot-github-receipt'
    const keys = ['delivery/' + sha(delivery.toLowerCase()), 'event/' + sha(event.id)]
    for (const key of keys) {
      if (this.store.find(kind, key)) return
      const receiving = this.pending.get(key)
      if (receiving) return receiving
    }
    // Join concurrent deliveries. Only acknowledge durable queueing, so a
    // transient receiver failure can be retried. Rule IDs guard restart races.
    const receiving = Promise.resolve()
      .then(() => this.receive(event))
      .then(() => {
        this.store.tx(() => {
          for (const key of keys) this.store.save(kind, key, { at: event.at })
        })
      })
    for (const key of keys) this.pending.set(key, receiving)
    try {
      await receiving
    } finally {
      for (const key of keys) this.pending.delete(key)
    }
  }
  async close() {
    const app = this.app
    this.app = undefined
    if (app) await app.close()
  }
}

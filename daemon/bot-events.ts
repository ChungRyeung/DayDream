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
const workflowRun = z.object({
  id: positive,
  run_attempt: positive,
  status: z.literal('completed'),
  conclusion: z.literal('failure'),
  updated_at: z.iso.datetime(),
  actor: z.object({ id: positive }),
  triggering_actor: z.object({ id: positive }),
  repository,
  head_repository: z.object({ id: positive }).nullable(),
})
const opened = z.object({
  id: positive,
  number: positive,
  user: z.object({ id: positive }).nullable(),
  created_at: z.iso.datetime(),
  html_url: z.string().max(512),
})
const issueOpened = opened.extend({ pull_request: z.undefined() })
const pullOpened = opened.extend({
  head: z.object({ repo: z.object({ id: positive }).nullable() }),
  base: z.object({ repo: z.object({ id: positive }) }),
})
export const eventKinds = ['issue_comment', 'workflow_failure', 'issue_opened', 'pull_opened','bitbucket_pr'] as const
export type GithubEventType = (typeof eventKinds)[number]

type BitbucketIdentity={repository:string;actor:string}
export type GithubSource = { repo: string; repositoryId: number; actorId: number; login: string; bitbucket?:BitbucketIdentity }
export type BotEvent = {
  bitbucket?:BitbucketIdentity
  eventType?: GithubEventType
  id: string
  repo: string
  repositoryId: number
  actorId: number
  at: string
  body: string
  url: string
}

// REST and signed deliveries use the immutable object ID for deduplication.
// Ignore titles, bodies, branch names and all PRs originating from a fork.
function openingEvent(repo: z.infer<typeof repository>, data: unknown, pull: boolean): BotEvent | undefined {
  const row = (pull ? pullOpened : issueOpened).safeParse(data)
  if (!row.success || !row.data.user) return
  const value = row.data
  if ('head' in value && (value.head.repo?.id !== repo.id || value.base.repo.id !== repo.id)) return
  const url = 'https://github.com/' + repo.full_name + (pull ? '/pull/' : '/issues/') + value.number
  if (value.html_url.toLowerCase() !== url.toLowerCase()) return
  const eventType = pull ? 'pull_opened' : 'issue_opened'
  return {
    eventType,
    id: 'github:' + repo.id + ':' + eventType + ':' + value.id,
    actorId: row.data.user.id,
    repo: repo.full_name,
    repositoryId: repo.id,
    at: new Date(value.created_at).toISOString(),
    body: sanitizeEventBody('GitHub ' + (pull ? 'pull request' : 'issue') + ' opened · #' + value.number),
    url,
  }
}

// Never pass a branch, commit message, job output, or GitHub-provided URL on to a model.
function failureEvent(
  repo: z.infer<typeof repository>,
  row: z.infer<typeof workflowRun>,
): BotEvent | undefined {
  if (
    repo.id !== row.repository.id ||
    repo.full_name.toLowerCase() !== row.repository.full_name.toLowerCase() ||
    row.head_repository?.id !== repo.id ||
    row.actor.id !== row.triggering_actor.id
  )
    return
  return {
    eventType: 'workflow_failure',
    id: 'github:' + repo.id + ':workflow_failure:' + row.id + ':' + row.run_attempt,
    actorId: row.actor.id,
    repo: repo.full_name,
    repositoryId: repo.id,
    at: new Date(row.updated_at).toISOString(),
    body: sanitizeEventBody('GitHub Actions CI failure · run ' + row.id + ' · attempt ' + row.run_attempt),
    url: 'https://github.com/' + repo.full_name + '/actions/runs/' + row.id + '/attempts/' + row.run_attempt,
  }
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
  if(source.bitbucket || event.bitbucket || event.eventType==='bitbucket_pr')
    return !!source.bitbucket && !!event.bitbucket && event.eventType==='bitbucket_pr' &&
      source.bitbucket.repository===event.bitbucket.repository && source.bitbucket.actor===event.bitbucket.actor &&
      source.repo.toLowerCase()===event.repo.toLowerCase()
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
  eventType: GithubEventType = 'issue_comment',
): Promise<{ events: BotEvent[]; cursor: string }> {
  if(source.bitbucket || eventType==='bitbucket_pr')unavailable('BOT_WEBHOOK_ONLY')
  const [positionKey,window,...extra]=cursor.split('~')
  if(extra.length || (window!==undefined && eventType!=='workflow_failure'))
    unavailable('BOT_GITHUB_CURSOR_INVALID')
  const { start, page, at } = position(positionKey)
  const verified = await connectGithub(source.repo, read)
  if (verified.actorId !== source.actorId || verified.repositoryId !== source.repositoryId)
    unavailable('BOT_GITHUB_SOURCE_CHANGED')
  // "since" is exclusive and compares updates. Keep a stable lower bound during
  // pagination, including when many comments share the same creation second.
  const floor = Date.parse(start)
  if (eventType === 'issue_opened' || eventType === 'pull_opened') {
    const pull = eventType === 'pull_opened'
    const params = new URLSearchParams({
      state: 'all', sort: 'created', direction: 'desc', per_page: String(pageSize), page: String(page),
    })
    if (!pull) params.set('creator', verified.login)
    const raw = await read('repos/' + verified.repo + (pull ? '/pulls?' : '/issues?') + params)
    const rows = z.array(z.unknown()).max(pageSize).safeParse(raw)
    if (!rows.success) unavailable()
    const events: BotEvent[] = []
    let exhausted = rows.data.length < pageSize
    for (const entry of rows.data) {
      const stamp = z.object({ created_at: timestamp }).safeParse(entry)
      if (!stamp.success) unavailable()
      if (Date.parse(stamp.data.created_at) < floor) {
        exhausted = true
        continue
      }
      const event = openingEvent({ id: verified.repositoryId, full_name: verified.repo }, entry, pull)
      if (event && matchesGithub(source, event)) events.push(event)
    }
    return {
      events: events.reverse(),
      cursor: exhausted
        ? new Date(Math.max(floor, Date.parse(at) - 10000)).toISOString()
        : [start, page + 1, at].join('|'),
    }
  }
  if (eventType === 'workflow_failure') {
    // A rerun keeps its original creation time. Traverse every creation page,
    // filtering freshness only by updated_at. Pin the lower watermark until
    // the whole sweep commits. The ordinary signed-webhook ledger also
    // deduplicates overlapping pages and concurrent reruns by run + attempt.
    const upper=Math.floor(Date.parse(at)/1000)
    if(window!==undefined && !/^\d{1,11},\d{1,11}$/.test(window))unavailable('BOT_GITHUB_CURSOR_INVALID')
    const [lo,hi]=window===undefined ? [0,upper] : window.split(',').map(Number)
    if(lo>hi||hi>upper||page>20)unavailable('BOT_GITHUB_CURSOR_INVALID')
    const next=(n:number,from:number,to:number)=>[start,n,at].join('|')+'~'+from+','+to
    const iso=(seconds:number)=>new Date(seconds*1000).toISOString().replace('.000Z','Z')
    const events=new Map<string,BotEvent>()
    const fetchPage=async(n:number,range?:string)=>{
      const params = new URLSearchParams({
        actor:verified.login,status:'failure',per_page:String(pageSize),page:String(n),
      })
      if(range)params.set('created',range)
      const data=await read('repos/'+verified.repo+'/actions/runs?'+params)
      const rows=z.object({
        total_count:z.number().int().nonnegative().optional(),
        workflow_runs:z.array(z.unknown()).max(pageSize),
      }).safeParse(data)
      if(!rows.success)unavailable()
      for(const raw of rows.data.workflow_runs) {
        const parsed=workflowRun.safeParse(raw)
        if(!parsed.success)continue
        const event=failureEvent({id:source.repositoryId,full_name:verified.repo},parsed.data)
        if(event && matchesGithub(source,event) && Date.parse(event.at)>=floor)events.set(event.id,event)
      }
      return rows.data
    }
    const rows=await fetchPage(page,iso(lo)+'..'+iso(hi))
    // Long catch-ups must not starve the head. One extra read at most.
    if(page>1 || hi!==upper)await fetchPage(1)
    const full=rows.workflow_runs.length===pageSize
    let continuation:string
    if((rows.total_count??0)>1000 || (page===20 && full && rows.total_count===undefined)) {
      // Never silently advance past a saturated filtered query.
      if(lo===hi)unavailable('BOT_GITHUB_WINDOW_FULL')
      const oldest=rows.workflow_runs.at(-1)
      const stamp=z.object({created_at:timestamp}).safeParse(oldest)
      const pivot=stamp.success ? Math.floor(Date.parse(stamp.data.created_at)/1000) : lo
      continuation=next(1,pivot>lo && pivot<=hi ? pivot : Math.floor((lo+hi)/2)+1,hi)
    } else if(full && (rows.total_count===undefined || rows.total_count>page*pageSize))
      continuation=next(page+1,lo,hi)
    else if(lo>0)continuation=next(1,0,lo-1)
    else continuation=new Date(Math.max(floor,Date.parse(at)-10000)).toISOString()
    return {events:[...events.values()].sort((a,b)=>a.at.localeCompare(b.at)||a.id.localeCompare(b.id)),
      cursor:continuation}
  }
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
const bitbucketPath='/hooks/bitbucket'
const uuid=z.string().regex(/^\{[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}\}$/).transform(v=>v.toLowerCase())
const accountRef=z.object({uuid})
const bbRepo=accountRef.extend({full_name:githubRepo})
const bbPayload=z.object({
  actor:accountRef,repository:bbRepo,
  pullrequest:z.object({
    id:positive,author:accountRef,state:z.literal('OPEN'),created_on:z.iso.datetime({offset:true}),
    source:z.object({repository:bbRepo}),destination:z.object({repository:bbRepo}),
  }),
})
export function bitbucketSource(repo:string,env:NodeJS.ProcessEnv=process.env):GithubSource {
  const account=uuid.safeParse(env.DAYDREAM_BITBUCKET_ACTOR)
  const repository=uuid.safeParse(env.DAYDREAM_BITBUCKET_REPOSITORY)
  const approved=githubRepo.safeParse(env.DAYDREAM_BITBUCKET_REPO)
  const secret=env.DAYDREAM_BITBUCKET_SECRET
  if(!account.success || !repository.success || !approved.success || !secret ||
    env.DAYDREAM_BITBUCKET_WEBHOOK!=='1'|| Buffer.byteLength(secret.trim())<32 ||
    /[\r\n]/.test(secret)||secret===env.AC_BOT_WEBHOOK_SECRET||approved.data.toLowerCase()!==repo.toLowerCase())
    throw new Problem(409,'BOT_BITBUCKET_SETUP')
  // The legacy numeric slots are unused for this service. UUIDs, not display
  // names, identify both the account and repository in signed payloads.
  return {repo:approved.data,login:'Bitbucket · '+account.data,repositoryId:0,actorId:0,
    bitbucket:{repository:repository.data,actor:account.data}}
}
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
    const github=env.AC_BOT_WEBHOOK==='1'
    const bitbucket=env.DAYDREAM_BITBUCKET_WEBHOOK==='1'?
      bitbucketSource(env.DAYDREAM_BITBUCKET_REPO??'',env):undefined
    if (!github && !bitbucket) return
    if (this.app) throw new Problem(409, 'BOT_WEBHOOK_ACTIVE')
    const secret = env.AC_BOT_WEBHOOK_SECRET??''
    if (github && (!secret || Buffer.byteLength(secret.trim()) < 32 || /[\r\n]/.test(secret)))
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
      if (req.method !== 'POST' || !(github && req.url===path || bitbucket && req.url===bitbucketPath)) reject(404)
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
    if(bitbucket)app.post(bitbucketPath,async(req,reply)=>{
      const raw=req.body
      const header=req.headers['x-hub-signature']
      if(!Buffer.isBuffer(raw)||typeof header!=='string'||!/^sha256=[a-f0-9]{64}$/.test(header))return reject(401)
      const signature=createHmac('sha256',env.DAYDREAM_BITBUCKET_SECRET!).update(raw).digest()
      if(!timingSafeEqual(signature,Buffer.from(header.slice(7),'hex')))return reject(401)
      if(req.headers['x-event-key']!=='pullrequest:created')return reject(400)
      const delivery=req.headers['x-request-uuid']
      if(typeof delivery!=='string' || !z.uuid().safeParse(delivery.replace(/^\{(.+)\}$/,'$1')).success)return reject(400)
      let data:unknown
      try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw))}catch{return reject(400)}
      const parsed=bbPayload.safeParse(data)
      if(!parsed.success)return reject(400)
      const {actor,repository,pullrequest:pull}=parsed.data
      const id=bitbucket.bitbucket!
      if(actor.uuid!==id.actor || pull.author.uuid!==id.actor ||
        [repository,pull.source.repository,pull.destination.repository].some(x=>
          x.uuid!==id.repository||x.full_name.toLowerCase()!==bitbucket.repo.toLowerCase()) ||
        !Number.isFinite(Date.parse(pull.created_on)) || Math.abs(Date.now()-Date.parse(pull.created_on))>freshnessMs)
        return reject(401)
      await this.accept('bitbucket/'+delivery,{
        bitbucket:id,eventType:'bitbucket_pr',repo:bitbucket.repo,repositoryId:0,actorId:0,
        id:'bitbucket:'+id.repository+':pull:'+pull.id,at:new Date(pull.created_on).toISOString(),
        body:sanitizeEventBody('Bitbucket pull request opened · #'+pull.id),
        url:'https://bitbucket.org/'+bitbucket.repo+'/pull-requests/'+pull.id,
      })
      return reply.code(202).send({ok:true})
    })
    if(github)app.post(path, async (req, reply) => {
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
      const kind = h['x-github-event']
      if (kind !== 'issue_comment' && kind !== 'workflow_run' && kind !== 'issues' && kind !== 'pull_request')
        return reject(400)
      let data: unknown
      try {
        data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
      } catch {
        return reject(400)
      }
      if (kind === 'issues' || kind === 'pull_request') {
        const result = z.object({
          action: z.string(), repository, sender: z.object({ id: positive }),
          issue: z.unknown().optional(), pull_request: z.unknown().optional(),
        }).safeParse(data)
        if (!result.success) return reject(400)
        const value = result.data
        if (value.action !== 'opened') return ack()
        const pull = kind === 'pull_request'
        const event = openingEvent(value.repository, pull ? value.pull_request : value.issue, pull)
        if (!event) return ack()
        if (event.actorId !== value.sender.id || Math.abs(Date.now() - Date.parse(event.at)) > freshnessMs)
          return reject(401)
        await this.accept(delivery, event)
        return ack()
      }
      if (kind === 'workflow_run') {
        const result = z
          .object({
            action: z.enum(['requested', 'in_progress', 'completed']),
            repository,
            sender: z.object({ id: positive }),
            workflow_run: z.object({ conclusion: z.string().nullable() }),
          })
          .safeParse(data)
        if (!result.success) return reject(400)
        if (result.data.action !== 'completed' || result.data.workflow_run.conclusion !== 'failure')
          return ack()
        const parsed = z.object({ workflow_run: workflowRun }).safeParse(data)
        if (!parsed.success) return reject(400)
        const event = failureEvent(result.data.repository, parsed.data.workflow_run)
        if (
          !event ||
          event.actorId !== result.data.sender.id ||
          Math.abs(Date.now() - Date.parse(event.at)) > freshnessMs
        )
          return reject(401)
        await this.accept(delivery, event)
        return ack()
      }
      const action = z.object({ action: z.enum(['created', 'edited', 'deleted']) }).safeParse(data)
      if (!action.success) return reject(400)
      if (action.data.action !== 'created') return ack()
      const parsed = created.safeParse(data)
      if (!parsed.success) return reject(400)
      const { sender, repository: issueRepo, comment, issue } = parsed.data
      if (sender.id !== comment.user.id) reject(401)
      // GitHub does not sign a separate delivery timestamp. Only a freshly
      // created comment can trigger this route. Delayed ones are found by polling.
      if (Math.abs(Date.now() - Date.parse(comment.created_at)) > freshnessMs) reject(401)
      if (comment.updated_at && Date.parse(comment.updated_at) !== Date.parse(comment.created_at))
        return ack()
      let event: BotEvent
      try {
        event = toEvent(issueRepo.full_name, issueRepo.id, comment, issue.number)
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

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from '../shared/flow.ts'
import { clean, id, looksSecret, port, Problem, type AgentRole } from '../shared/contracts.ts'
import type { Engine } from './engine.ts'
import type { Proposal, ProviderRequest, ProviderProgress, Profile } from './provider-types.ts'
import { requiresLocalInference, requireVerifiedLocal } from './provider-policy.ts'
import { interactivePrompt, interactiveProposal } from './interactive-format.ts'

const selected = new AsyncLocalStorage<string[]>()
const roleId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_.-]+$/)
export const binding = z.strictObject({ runId: id, role: roleId, attempt: id, call: id })
export type Binding = z.infer<typeof binding>
const ownedByPC = (req: FastifyRequest) =>
  !requiresLocalInference() &&
  req.headers.origin === 'http://127.0.0.1:' + port &&
  req.headers['sec-fetch-site'] === 'same-origin'
const supported = (provider: string) => ['codex', 'claude', 'ollama'].includes(provider)
function assertCurrent(value: unknown): asserts value {
  if (!value) throw new Problem(409, 'TTY_CALL_CHANGED')
}
function validateNote(text: string) {
  if (
    text.length > 2048 ||
    !text.isWellFormed() ||
    clean(text) !== text ||
    looksSecret(text) ||
    /-----BEGIN |(?:token|passwd|password|secret|api[_-]?key|cookie|authorization|비밀번호)["'\s]*[:=]|(?:[a-z\d_-]{12,128}\.){2}[a-z\d_-]{8,}|(?:^|\s)Bearer\s+\S+|<\/?(?:think|thinking|analysis|reasoning)(?:\s|>)/i.test(
      text,
    )
  )
    throw new Problem(400, 'SECRET_DETECTED')
}
function allowedModel(profile: Profile, model?: string) {
  if (
    !profile.available ||
    !supported(profile.provider) ||
    (model && (!profile.models.includes(model) || !model.match(/^[a-z0-9][a-z0-9._:/+-]{0,159}$/i)))
  )
    throw new Problem(409, 'TTY_PROFILE_UNSUPPORTED')
  if (profile.provider === 'ollama') requireVerifiedLocal(profile, model)
}

export class Reissue extends Error {
  text: string
  interactive: boolean
  constructor(text: string, interactive: boolean) {
    super('OPERATOR_REISSUE')
    this.text = text
    this.interactive = interactive
  }
}
type Line = ProviderProgress & { at: string }
type Turn = {
  id: string
  role: string
  attempt: string
  profile: Profile
  request: ProviderRequest
  interactive: boolean
  canRepeat: boolean
  lines: Line[]
  stop: AbortController
  answer: ReturnType<typeof Promise.withResolvers<Proposal>>
  change?: Reissue
  canRepeatNow: (interactive: boolean) => boolean
  claimed?: string
  detach?: () => void
  prompt?: string
  placed: boolean
  placing: boolean
  finished: boolean
  started: string
}
export type Connection = {
  profile: Profile
  model?: string
  preview: () => string
  place: (write: (value: string) => void) => Promise<void>
  adopt: (text: string) => void
  release: () => void
}
export class WorkflowTTY {
  private initial = new Set(selected.getStore() ?? [])
  private armed = new Map<string, string>()
  private turns = new Map<string, Turn>()
  private revision = 0
  private recent = new Map<string, Line[]>()
  private closed = false
  planned(r: AgentRole) {
    return this.initial.has(r.id) || this.armed.get(r.id) === r.attemptId
  }
  rearm(r: AgentRole, interactive: boolean) {
    this.initial.delete(r.id)
    if (interactive) this.armed.set(r.id, r.attemptId)
    else this.armed.delete(r.id)
    this.revision++
  }
  snapshot(allowed: boolean) {
    return {
      revision: this.revision,
      armed: allowed ? [...new Set([...this.initial, ...this.armed.keys()])] : [],
      recent: allowed ? Object.fromEntries(this.recent) : {},
      turns: !allowed
        ? []
        : [...this.turns.values()].map((t) => ({
            call: t.id,
            role: t.role,
            attempt: t.attempt,
            interactive: t.interactive,
            provider: t.profile.provider,
            model: t.request.model,
            review: t.request.task === 'review',
            canRepeat: t.canRepeat,
            canSwitch: t.canRepeat,
            attached: !!t.claimed,
            placed: t.placed,
            changing: !!t.change,
            started: t.started,
            lines: t.lines,
          })),
    }
  }
  private active(t: Turn) {
    assertCurrent(
      !this.closed && !t.finished && !t.change && this.turns.get(t.role) === t && !t.request.signal.aborted,
    )
  }
  private get(b: Binding) {
    const t = this.turns.get(b.role)
    assertCurrent(t && t.attempt === b.attempt && t.id === b.call)
    this.active(t)
    return t
  }
  private note(t: Turn, line: ProviderProgress) {
    if (t.finished || t.change || t.request.signal.aborted) return
    const text = clean(line.text)
    if (!text || looksSecret(text)) return
    t.lines.push({ ...line, text: text.slice(0, 1200), at: new Date().toISOString() })
    if (t.lines.length > 28) t.lines.shift()
    this.revision++
  }
  async invoke(
    role: AgentRole,
    request: ProviderRequest,
    dispatch: () => Promise<Proposal>,
    allowed: boolean,
    canRepeat: boolean,
    profile: Profile,
    canRepeatNow: (interactive: boolean) => boolean = () => canRepeat,
  ): Promise<Proposal> {
    const interactive = this.planned(role)
    if (!allowed || requiresLocalInference()) {
      if (interactive) throw new Problem(403, 'LIVE_CONTROL_DENIED')
      return dispatch()
    }
    assertCurrent(!this.closed && !this.turns.has(role.id))
    if (interactive) {
      allowedModel(profile, request.model)
      if (request.localOnly && profile.provider !== 'ollama') throw new Problem(403, 'LOCAL_ONLY_UNVERIFIED')
      if (request.task === 'review' && !canRepeat) throw new Problem(409, 'BUDGET_EXHAUSTED')
    }
    this.rearm(role, false)
    const stop = new AbortController()
    const parent = request.signal
    request.signal = AbortSignal.any([parent, stop.signal])
    request.signal.throwIfAborted()
    const t: Turn = {
      id: randomUUID(),
      role: role.id,
      attempt: role.attemptId,
      request,
      profile,
      interactive,
      canRepeat,
      canRepeatNow,
      lines: [],
      answer: Promise.withResolvers<Proposal>(),
      stop,
      placed: false,
      placing: false,
      finished: false,
      started: new Date().toISOString(),
    }
    this.turns.set(role.id, t)
    this.revision++
    const cancel = () => {
      if (interactive) t.answer.reject(request.signal.reason)
    }
    request.signal.addEventListener('abort', cancel, { once: true })
    try {
      if (interactive) {
        this.note(t, { kind: 'status', text: '이 노드의 CLI 연결 대기 · PC에서 직접 제출' })
        return await t.answer.promise
      }
      request.onProgress = (event) => this.note(t, event)
      const answer = await dispatch()
      request.signal.throwIfAborted()
      return answer
    } catch (err) {
      // Do not start a replacement until the existing provider actually unwound.
      if (
        t.change &&
        !parent.aborted &&
        !this.closed &&
        (err as Error)?.message !== 'JOB_UNKNOWN' &&
        (err as { code?: string })?.code !== 'JOB_UNKNOWN'
      )
        throw t.change
      throw err
    } finally {
      request.signal.removeEventListener('abort', cancel)
      request.onProgress = undefined
      t.finished = true
      t.detach?.()
      if (!this.closed && !interactive && !t.change) this.recent.set(t.role, t.lines.slice(-6))
      this.turns.delete(role.id)
      this.revision++
    }
  }
  restart(b: Binding, text: string, interactive: boolean) {
    const t = this.get(b)
    if (interactive) allowedModel(t.profile, t.request.model)
    validateNote(text)
    if (!t.canRepeatNow(interactive)) throw new Problem(409, 'BUDGET_EXHAUSTED')
    t.change = new Reissue(text.trim(), interactive)
    this.revision++
    t.stop.abort()
  }
  bind(b: Binding, session: string, detach: () => void): Connection {
    const t = this.get(b)
    if (!t.interactive || t.claimed) throw new Problem(409, 'TTY_IN_USE')
    const prompt = interactivePrompt(t.request)
    t.claimed = session
    t.detach = detach
    t.placed = false
    const check = () => {
      this.active(t)
      assertCurrent(t.claimed === session)
    }
    this.revision++
    return {
      profile: t.profile,
      model: t.request.model,
      preview: () => {
        check()
        return prompt
      },
      place: async (write) => {
        check()
        if (t.placing || t.placed) throw new Problem(409, 'TTY_ALREADY_STAGED')
        t.placing = true
        try {
          // Recheck permission and memory immediately before the sensitive write.
          await t.request.beforeSend?.()
          check()
          write(prompt)
          t.placed = true
          this.note(t, { kind: 'status', text: '작업 입력 완료 · CLI에서 직접 제출 및 결과 확인' })
        } finally {
          t.placing = false
        }
      },
      adopt: (text) => {
        check()
        if (!t.placed) throw new Problem(409, 'TTY_TASK_REQUIRED')
        if (t.request.task === 'review') {
          // A typed verdict must never satisfy an independent review.
          if (!text.trim()) throw new Problem(400, 'TTY_NOTE_REQUIRED')
          this.restart(b, text, false)
          return
        }
        const proposal = interactiveProposal(t.request, text)
        if (looksSecret(JSON.stringify(proposal))) throw new Problem(400, 'SECRET_DETECTED')
        t.finished = true
        t.answer.resolve(Object.assign(proposal, { operatorConfirmed: true }))
      },
      release: () => {
        if (t.claimed !== session || t.finished) return
        t.claimed = undefined
        t.detach = undefined
        t.placed = false
        this.note(t, { kind: 'status', text: '터미널 연결 종료 · 이 노드에서 다시 열 수 있습니다.' })
      },
    }
  }
  close() {
    this.closed = true
    for (const t of this.turns.values()) t.stop.abort()
    this.initial.clear()
    this.armed.clear()
    this.recent.clear()
  }
}

export function getOperator(engine: Engine, runId: string) {
  const live = engine.slots.get(runId)?.team?.live
  if (!live || !live.controllable(engine.store.get(runId))) throw new Problem(403, 'LIVE_CONTROL_DENIED')
  return live
}

export function registerWorkflowTTY(app: FastifyInstance, engine: Engine) {
  // One PC launch only. No automation entry point and no durable terminal grant.
  app.addHook('preHandler', (req, _, done) => {
    const raw = req.headers['x-canvas-interactive']
    if (raw === undefined) return done()
    if (
      !ownedByPC(req) ||
      req.method !== 'POST' ||
      !['/api/runs', '/api/flows/run'].includes(req.routeOptions.url ?? '') ||
      typeof raw !== 'string'
    )
      return done(new Problem(403, 'STUDIO_PC_ONLY'))
    let roles: string[]
    try {
      roles = z.array(roleId).min(1).max(32).parse(JSON.parse(raw))
    } catch {
      return done(new Problem(400, 'TTY_SELECTION_INVALID'))
    }
    const body = req.body as {
      team?: { roles?: Record<string, { provider: string }> }
      graph?: { nodes?: Array<{ kind: string; id: string; config?: { provider?: string } }> }
    }
    const records = req.routeOptions.url === '/api/runs' ? body?.team?.roles : undefined
    const nodes = req.routeOptions.url === '/api/flows/run' ? body?.graph?.nodes : undefined
    for (const key of roles) {
      const provider =
        records && Object.hasOwn(records, key)
          ? records[key]?.provider
          : Array.isArray(nodes)
            ? nodes.find((n) => n?.id === key && n.kind === 'Agent')?.config?.provider
            : undefined
      if (!provider || !supported(provider)) return done(new Problem(409, 'TTY_SELECTION_INVALID'))
    }
    selected.run(roles, done)
  })
  const request = z.discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('schedule'),
      role: roleId,
      attempt: id,
      interactive: z.boolean(),
      revision: z.number().int().nonnegative(),
    }),
    z.strictObject({
      action: z.literal('restart'),
      role: roleId,
      attempt: id,
      call: id,
      interactive: z.boolean(),
      text: z.string().max(2048),
    }),
  ])
  app.post('/api/runs/:id/console', { bodyLimit: 16384 }, async (req) => {
    if (!ownedByPC(req) || req.headers['x-canvas-recorded']) throw new Problem(403, 'STUDIO_PC_ONLY')
    const runId = id.parse((req.params as { id: string }).id)
    const live = getOperator(engine, runId)
    const body = request.parse(req.body)
    if (body.action === 'schedule') {
      const current = engine.store.get(runId)
      const state = live.view(current)
      const r = current.team?.roles[body.role]
      assertCurrent(
        r &&
          state.editable.includes(body.role) &&
          r.attemptId === body.attempt &&
          state.console.revision === body.revision,
      )
      if (body.interactive && !supported(r.provider)) throw new Problem(409, 'TTY_PROFILE_UNSUPPORTED')
      live.tty.rearm(r, body.interactive)
    } else live.tty.restart({ ...body, runId }, body.text, body.interactive)
    return { ok: true }
  })
}

import { rememberBindings } from './run-evidence.ts'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { join } from 'node:path'
import {
  active,
  cancel,
  hookDecision,
  id,
  memoryInput,
  retryInput,
  lineComment,
  type Retry,
  messageInput,
  Problem,
  runInput,
  view,
  type Run,
  type RunInput,
} from '../shared/contracts.ts'
import { recipient } from './providers.ts'
import { codeOf, Engine, validateRun, inspectInput } from './engine.ts'
import { ensure, newTeam, teamPlan, comment, retryRequest, type TeamPlan } from './team-plan.ts'
import type { Plan } from './sessions.ts'

type Message = ReturnType<typeof messageInput.parse>
type Queued = { key: string; status: string; body: Message; revision: number }
type Reader = (req: FastifyRequest) => string
export function conversation(app: FastifyInstance, engine: Engine, key: Reader, param: Reader) {
  const { store, home, sessions } = engine
  async function planFor(input: RunInput) {
    validateRun(home, input)
    return sessions.plan(input, !!engine.model)
  }
  const printable = ({ context, instruction, sent, resources, preview }: Plan) => ({
    context,
    instruction,
    files: sent,
    skills: resources.skills,
    hooks: resources.hooks,
    preview,
  })
  function create(key: string, input: RunInput, plan: Plan) {
    if (engine.stopped || engine.slots.size >= 4) throw new Problem(409, 'ENGINE_BUSY')
    if (input.scope === 'applicable') engine.writer.registry.check(input.dir)
    return sessions.create(key, input, plan)
  }
  async function submit(
    requestKey: string,
    action: string,
    target: string,
    body: object,
    prepare: () => Promise<RunInput>,
  ) {
    const input = store.receipt(requestKey) ? undefined : await prepare()
    const plan = input ? await planFor(input) : undefined
    if (
      plan?.context.source &&
      store.get(plan.context.source).editLease?.status === 'collected' &&
      !input?.planHash
    )
      throw new Problem(409, 'PLAN_REQUIRED')
    if (plan && action === 'message') {
      const msg = body as Message
      if (plan.context.mode === 'sanitized' && !msg.planHash) throw new Problem(409, 'PLAN_REQUIRED')
      if (plan.context.source !== msg.parentId || plan.context.parentVersion !== msg.stateVersion)
        throw new Problem(409, 'STALE_TURN')
    }
    const { fresh, receipt } = store.claim(requestKey, action, target, body, () =>
      create(requestKey, input!, plan!),
    )
    const run = store.get(receipt.runId)
    if (fresh) engine.start(run, undefined, plan)
    return view(run)
  }
  async function previewTeam(input: RunInput, parent?: Run, retry?: Retry) {
    validateRun(home, input)
    return teamPlan(input, !!engine.model, parent, retry, engine.store)
  }
  async function submitTeam(requestKey: string, target: string, body: RunInput | Retry, parent?: Run) {
    const retry = parent ? (body as Retry) : undefined
    let plan: TeamPlan | undefined
    if (!store.receipt(requestKey)) {
      ensure(body.planHash, 'PLAN_REQUIRED')
      const input = parent ? retryRequest(parent, retry!) : (body as RunInput)
      plan = await previewTeam(input, parent, retry)
    }
    const { fresh, receipt } = store.claim(requestKey, parent ? 'retry' : 'run', target, body, () => {
      ensure(plan && !engine.stopped && engine.slots.size < 4, 'ENGINE_BUSY')
      if (plan.input.scope === 'applicable') engine.writer.registry.check(plan.input.dir)
      if (parent) {
        const current = store.get(parent.id)
        ensure(!engine.slots.has(current.id), 'ENGINE_BUSY')
        retryRequest(current, retry!)
        store.updateTeam(current.id, {
          team: current.team,
          state: 'superseded',
          phase: 'superseded',
          review: undefined,
          decisionHash: undefined,
        })
      }
      const run = store.create(requestKey, plan.input, { parentId: parent?.id, team: newTeam(plan) })
      rememberBindings(store, run, plan.choices)
      if (plan.summary.feedback) store.save('role-feedback', run.id, plan.summary.feedback)
      return run
    })
    const run = store.get(receipt.runId)
    if (fresh) engine.start(run, undefined, undefined, { plan })
    return view(run)
  }
  app.post('/api/runs/:id/retry/preview', async (req) => {
    const parent = store.get(param(req)),
      body = retryInput.parse(req.body)
    return (await previewTeam(retryRequest(parent, body), parent, body)).summary
  })
  app.post('/api/runs/:id/retry', async (req) => {
    const parent = store.get(param(req))
    return submitTeam(key(req), parent.id, retryInput.parse(req.body), parent)
  })
  app.post('/api/runs/:id/comments', async (req) => {
    const id = param(req),
      body = lineComment.parse(req.body)
    store.claim(key(req), 'comment', id, body, () => comment(store, store.get(id), body))
    return view(store.get(id))
  })
  app.post('/api/runs/:id/proceed', async (req) => {
    const id = param(req),
      body = cancel.parse(req.body)
    const { fresh } = store.claim(key(req), 'proceed', id, body, () => {
      const r = store.get(id)
      ensure(
        r.stateVersion === body.stateVersion &&
          ['running', 'waiting_tool_approval'].includes(r.state) &&
          r.team?.canProceed &&
          engine.slots.get(id)?.team,
        'STALE_RUN',
      )
      return store.step(id, {
        state: 'running',
        tool: r.state === 'waiting_tool_approval' ? undefined : r.tool,
        team: { ...r.team, canProceed: false, proceed: true },
        phase: 'proceed_requested',
      })
    })
    if (fresh) {
      engine.slots.get(id)!.team!.proceed()
      engine.signalDecision(id, 'cancelled')
    }
    return view(store.get(id))
  })
  app.post('/api/plan', async (req) => {
    const input = runInput.parse(req.body)
    if (input.team) return (await previewTeam(input)).summary
    return printable(await planFor(input))
  })
  app.post('/api/runs', async (req) => {
    const { allowPaid, ...fields } = req.body as Record<string, unknown>
    const input = runInput.parse(fields)
    const paid = input.recipe === 'single' && recipient(input) === 'openai-api'
    if (paid) ensure(allowPaid === true && input.planHash, 'DIRECT_CONSENT_REQUIRED', 403)
    else ensure(allowPaid === undefined, 'INVALID_INPUT', 400)
    if (input.team) return submitTeam(key(req), input.dir, input)
    if (input.session && !input.planHash) throw new Problem(409, 'PLAN_REQUIRED')
    return submit(key(req), 'run', input.dir, paid ? { ...input, allowPaid: true } : input, async () => input)
  })
  app.get('/api/runs/:id/context', async (req) => sessions.describeRun(store.get(param(req))))
  app.get('/api/runs/:id/hooks', async (req) => engine.hookInfo(store.get(param(req))))
  app.post('/api/runs/:id/hooks', async (req) => {
    const runId = param(req),
      body = hookDecision.parse(req.body)
    const { fresh } = store.claim(key(req), 'hook', runId, body, () => engine.hookDecision(runId, body))
    if (fresh) {
      if (body.decision === 'cancel') engine.signalCancel(runId)
      else engine.signalDecision(runId, body.decision)
    }
    return view(store.get(runId))
  })
  app.post('/api/runs/:id/hooks/revoke', async (req) => {
    const runId = param(req),
      body = cancel.parse(req.body)
    store.claim(key(req), 'hook_revoke', runId, body, () => {
      const r = store.get(runId),
        context = sessions.context(r)
      if (r.stateVersion !== body.stateVersion || !context.hooks.length) throw new Problem(409, 'STALE_RUN')
      sessions.trust(context, false)
      return r
    })
    return engine.hookInfo(store.get(runId))
  })
  app.post('/api/runs/:id/takeover', async (req) => {
    const runId = param(req),
      body = cancel.parse(req.body)
    store.claim(key(req), 'takeover', runId, body, () => {
      const r = store.get(runId)
      ensure(
        engine.slots.has(runId) &&
          r.stateVersion === body.stateVersion &&
          view(r).allowedActions.includes('takeover'),
        'STALE_RUN',
      )
      ensure(store.find<Queued>('pending-turn', runId)?.status !== 'queued', 'NEXT_TURN_PENDING')
      sessions.validateDispatch(r)
      return store.step(runId, {
        phase: 'handoff_requested',
        editLease: { status: 'requested', epoch: r.stateVersion + 1 },
      })
    })
    return view(store.get(runId))
  })
  for (const action of ['pause', 'resume', 'handoff'] as const) {
    app.post('/api/runs/:id/' + action, async (req) => {
      const runId = param(req),
        body = cancel.parse(req.body)
      const { fresh } = store.claim(key(req), action, runId, body, () =>
        engine.control(runId, body.stateVersion, action),
      )
      if (fresh && action !== 'pause') engine.signalDecision(runId, action)
      return view(store.get(runId))
    })
  }
  app.get('/api/runs/:id/open', async (req) => {
    const r = store.get(param(req))
    if (r.state !== 'waiting_handoff') throw new Problem(409, 'NOT_IN_HANDOFF')
    sessions.validateDispatch(r)
    return {
      folder: join(home, 'attempts', r.attemptId, 'handoff'),
      attemptId: r.attemptId,
      epoch: r.editLease?.epoch ?? r.stateVersion,
      owner: 'pc',
      stateVersion: r.stateVersion,
      files: r.input.files,
      create: r.input.create,
      remove: r.input.remove,
      moves: r.input.moves,
    }
  })
  app.get('/api/sessions/:id', async (req) => {
    const s = sessions.describe(param(req)),
      pending = store.find<Queued>('pending-turn', s.head)
    return { ...s, pending: pending ? { key: pending.key, status: pending.status } : undefined }
  })
  app.post('/api/sessions/:id/context', async (req) => {
    const session = param(req),
      body = memoryInput.parse(req.body)
    store.claim(key(req), 'memory', session, body, () => sessions.memory(session, body))
    return sessions.describe(session)
  })
  app.get('/api/questions/:id', async (req) => {
    const ref = param(req)
    const run = store.list().find((r) => r.questionId === ref)
    if (
      !run ||
      !run.hostSessionId ||
      Date.parse(run.questionExpiresAt ?? '') <= Date.now() ||
      sessions.get(run.hostSessionId).head !== run.id
    )
      throw new Problem(409, 'STALE_QUESTION')
    return view(run)
  })
  async function followup(session: string, body: Message) {
    const input = sessions.message(session, body)
    if (
      sessions.needsRefresh(input, store.get(body.parentId)) ||
      ['applied', 'partially_undone', 'undone', 'recovered_with_changes'].includes(
        store.get(body.parentId).state,
      )
    ) {
      input.expectedHash = (await inspectInput(home, input)).baseHash
    }
    return input
  }
  app.post('/api/sessions/:id/preview', async (req) => {
    const session = param(req),
      body = messageInput.parse(req.body)
    const plan = await planFor(await followup(session, body))
    if (plan.context.source !== body.parentId || plan.context.parentVersion !== body.stateVersion)
      throw new Problem(409, 'STALE_TURN')
    return printable(plan)
  })
  app.post('/api/sessions/:id/messages', async (req) => {
    const session = param(req),
      body = messageInput.parse(req.body),
      k = key(req)
    if (!body.next) return submit(k, 'message', session, body, () => followup(session, body))
    const { receipt } = store.claim(k, 'next', session, body, () => {
      sessions.message(session, body)
      const r = store.get(body.parentId)
      if (
        body.planHash ||
        body.questionId ||
        !r.route ||
        r.state !== 'running' ||
        !['dispatching', 'accepted'].includes(r.delivery ?? '') ||
        r.paused ||
        r.editLease ||
        r.route.provider === 'manual' ||
        r.route.provider === 'openai-api' ||
        store.find<Queued>('pending-turn', r.id)?.status === 'queued'
      )
        throw new Problem(409, 'NEXT_TURN_UNAVAILABLE')
      store.save('pending-turn', r.id, {
        key: k,
        body,
        status: 'queued',
        revision: sessions.get(session).revision,
      })
      return r
    })
    return {
      requestKey: k,
      session,
      runId: receipt.runId,
      status: store.read<Queued>('pending-turn', body.parentId).status,
    }
  })
  app.get('/api/sessions/:id/messages/:submissionId', async (req) => {
    const session = param(req),
      ref = id.parse((req.params as { submissionId: string }).submissionId)
    const run = store
      .list()
      .find((r) => r.hostSessionId === session && (r.submissionId === ref || r.requestKey === ref))
    if (run) return view(run)
    const receipt = store.receipt(ref)
    if (!receipt || receipt.target !== session || receipt.action !== 'next')
      throw new Problem(404, 'SUBMISSION_NOT_FOUND')
    return { requestKey: ref, status: store.read<Queued>('pending-turn', receipt.runId).status }
  })
  // Only the explicit next-turn request can be scheduled here. A crash,
  // changed authority, an unanswered question or a competing approval stops it.
  engine.onSettled = async (parent: Run) => {
    const p = store.find<Queued>('pending-turn', parent.id)
    if (p?.status !== 'queued') return
    const session = parent.hostSessionId!
    try {
      if (
        sessions.needsRefresh({ ...parent.input, session }, parent) ||
        parent.questionId ||
        !['proposal_ready', 'waiting_approval', 'review_blocked'].includes(parent.state) ||
        sessions.get(session).revision !== p.revision
      )
        throw new Problem(409, 'NEXT_TURN_BLOCKED')
      const body = { ...p.body, stateVersion: parent.stateVersion }
      const input = await followup(session, body)
      const plan = await planFor(input)
      if (plan.context.source !== parent.id || plan.context.parentVersion !== parent.stateVersion)
        throw new Problem(409, 'STALE_TURN')
      const child = store.tx(() => {
        if (sessions.get(session).revision !== p.revision) throw new Problem(409, 'STALE_SESSION')
        const result = create(p.key, input, plan)
        store.finishQueued(parent.id, p.key, 'accepted', result)
        return result
      })
      engine.start(child, undefined, plan)
    } catch (error) {
      store.tx(() =>
        store.finishQueued(
          parent.id,
          p.key,
          parent.state === 'cancelled' ? 'cancelled' : 'blocked',
          undefined,
          codeOf(error),
        ),
      )
    }
  }
}

import { revokeTeamHooks } from './team-hooks.ts'
import { attemptRoot } from './attempt-space.ts'
import { handoffPaths, isPaid } from '../shared/contracts.ts'
import { rememberBindings } from './run-evidence.ts'
import { projectFor as handoffPolicy } from './project-policy.ts'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { join } from 'node:path'
import {
  active,
  cancel,
  hookDecision,
  id,
  memoryInput,
  retryInput,
  pcLineComment,canvasLineComment,resolveComment,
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
import { ensure, newTeam, teamPlan, comment, changeComment, retryRequest, type TeamPlan } from './team-plan.ts'
import { bindRuleReplay } from './rule-replay.ts'
import type { Plan } from './sessions.ts'
import { changePoint, pointInput } from './session-points.ts'
import { features } from './edition.ts'
import { z } from '../shared/flow.ts'

const lifecycleInput=z.strictObject({
  head:id,revision:z.number().int().positive(),stateVersion:z.number().int().positive(),
  action:z.enum(['close','archive','reopen','delete']),confirm:id.optional(),
})

type Message = ReturnType<typeof messageInput.parse>
type Reader = (req: FastifyRequest) => string
export function conversation(app: FastifyInstance, engine: Engine, key: Reader, param: Reader) {
  const { store, home, sessions } = engine
  async function planFor(input: RunInput, reviseVersion?: number) {
    validateRun(home, input)
    return sessions.plan(input, !!engine.model, reviseVersion)
  }
  const printable = ({ context, instruction, sent, resources, preview, host }: Plan) => ({
    context,
    hostPlan:host,
    instruction,
    files: sent,
    skills: resources.skills,
    hooks: resources.hooks,
    preview,
  })
  function create(key: string, input: RunInput, plan: Plan) {
    const replacing = plan.context.revisionOf && plan.context.source
    if (replacing && !engine.slots.has(replacing)) throw new Problem(409, 'STALE_TURN')
    if (engine.stopped || (!replacing && engine.slots.size >= 4)) throw new Problem(409, 'ENGINE_BUSY')
    const pending = input.session && plan.context.source && store.pending(plan.context.source)
    if (pending && pending.key !== key) throw new Problem(409, 'NEXT_TURN_PENDING')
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
    const plan = input ? await planFor(input, action === 'message' ? (body as Message).reviseVersion : undefined) : undefined
    if (plan && input?.checkpoint && (plan.carriedOperations || !store.get(input.checkpoint).patchHash) && !input.planHash)
      throw new Problem(409, 'PLAN_REQUIRED')
    if (
      plan?.context.source &&
      store.get(plan.context.source).editLease?.status === 'collected' &&
      !input?.planHash
    )
      throw new Problem(409, 'PLAN_REQUIRED')
    if (plan && action === 'message') {
      const msg = body as Message
      if ((plan.context.revisionOf || plan.context.mode === 'sanitized' || plan.carriedOperations || msg.sourceTurn || input?.nativeCodex) && !msg.planHash)
        throw new Problem(409, 'PLAN_REQUIRED')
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
      }
      const run=bindRuleReplay(store,store.create(requestKey,plan.input,{
        parentId:parent?.id,team:newTeam(plan),
      }),parent,plan.summary.sharedInstructions)
      if(parent){
        store.updateTeam(parent.id, {
          team: parent.team,
          supersededBy: run.id,
          state: 'superseded',
          phase: 'superseded',
          review: undefined,
          decisionHash: undefined,
        })
      }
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
      body = (store.get(id).input.recipe==='canvas'?canvasLineComment:pcLineComment).parse(req.body)
    store.claim(key(req), 'comment', id, body, () => comment(store, store.get(id), body))
    return view(store.get(id))
  })
  app.post('/api/runs/:id/comments/status', async (req) => {
    const id=param(req),body=resolveComment.parse(req.body)
    store.claim(key(req),'comment-status',id,body,()=>changeComment(store,store.get(id),body))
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
          !engine.slots.get(id)?.team?.live.paused &&
          !engine.slots.get(id)?.team?.live.revising &&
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
    const paid = input.recipe === 'single' && isPaid(recipient(input))
    if (input.nativeCodex || input.restorePoint || input.localSteps) ensure(input.planHash, 'PLAN_REQUIRED', 409)
    if (paid) ensure(allowPaid === true && input.planHash, 'DIRECT_CONSENT_REQUIRED', 403)
    else ensure(allowPaid === undefined, 'INVALID_INPUT', 400)
    if (input.team) return submitTeam(key(req), input.dir, input)
    if (input.session && !input.planHash) throw new Problem(409, 'PLAN_REQUIRED')
    return submit(key(req), 'run', input.dir, paid ? { ...input, allowPaid: true } : input, async () => input)
  })
  app.get('/api/runs/:id/context', async (req) => sessions.describeRun(store.get(param(req))))
  app.post('/api/runs/:id/restore-points', {bodyLimit:32768}, async req => {
    if (!features.pc || !features.teams) throw new Problem(403,'EDITION_UNAVAILABLE')
    const runId=param(req), body=pointInput.parse(req.body)
    store.claim(key(req),'restore-point',runId,body,()=>changePoint(sessions,store.get(runId),body))
    return {id:runId}
  })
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
      const r = store.get(runId)
      if(r.team){
        if(r.stateVersion!==body.stateVersion)throw new Problem(409,'STALE_RUN')
        revokeTeamHooks(store,r)
        return r
      }
      const context = sessions.context(r)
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
      ensure(!store.pending(runId), 'NEXT_TURN_PENDING')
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
    const project=handoffPolicy(r.input.dir,store)
    const candidates=r.input.files.filter(p=>!project?.enabled||!project.sendPaths||project.sendPaths.includes(p.replaceAll('\\','/')))
    return {
      external:r.input.localOnly||r.input.localInference||r.input.automation||project?.localOnly?[]:candidates,
      writable:project?.enabled?project.writePaths:undefined,
      projectRevision:project?.revision,
      folder: join(attemptRoot(store,r.attemptId), 'handoff'),
      attemptId: r.attemptId,
      epoch: r.editLease?.epoch ?? r.stateVersion,
      owner: 'pc',
      stateVersion: r.stateVersion,
      files: r.editLease?.status==='editing' || (r.hostSessionId && sessions.context(r).candidateSource && (r.input.moves?.length||r.input.create?.length||r.input.remove?.length))
        ? handoffPaths(r.input) : [...r.input.files,...(r.input.create??[])],
      create: r.input.create,
      remove: r.input.remove,
      moves: r.input.moves,
    }
  })
  app.get('/api/sessions/:id', async (req) => sessions.describe(param(req)))
  app.post('/api/sessions/:id/lifecycle',async(req)=>{
    const session=param(req)
    const body=lifecycleInput.parse(req.body)
    store.claim(key(req),'session-lifecycle',session,body,()=>{
      if([...engine.slots.keys()].some(runId=>store.get(runId).hostSessionId===session))
        throw new Problem(409,'TURN_BUSY')
      return sessions.lifecycle(session,body)
    })
    return sessions.describe(session)
  })
  app.post('/api/sessions/:id/context', async (req) => {
    const session = param(req),
      body = memoryInput.parse(req.body)
    store.claim(key(req), 'memory', session, body, () => {
      const result = sessions.memory(session, body)
      store.stopQueue(result.id, 'blocked', 'CONTEXT_CHANGED')
      return result
    })
    return sessions.describe(session)
  })
  app.get('/api/questions/:id', async (req) => {
    const ref = param(req)
    const run = store.list().find((r) => r.questionId === ref)
    if (
      !run ||
      !run.hostSessionId ||
      Date.parse(run.questionExpiresAt ?? '') <= Date.now() ||
      sessions.assertOpen(run.hostSessionId).head !== run.id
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
    const plan = await planFor(await followup(session, body), body.reviseVersion)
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
        body.reviseVersion ||
        body.sourceTurn ||
        body.questionId ||
        !r.route ||
        r.state !== 'running' ||
        !['dispatching', 'accepted'].includes(r.delivery ?? '') ||
        r.input.automation ||
        r.input.nativeCodex ||
        r.input.localInference ||
        r.paused ||
        r.editLease ||
        r.route.provider === 'manual' ||
        isPaid(r.route.provider)
      )
        throw new Problem(409, 'NEXT_TURN_UNAVAILABLE')
      sessions.validateDispatch(r)
      const pending = store.pending(r.id)
      const items = pending?.items ?? []
      const s = sessions.get(session)
      ensure(!pending || pending.revision === s.revision, 'STALE_SESSION')
      ensure(items.length < 8, 'NEXT_TURN_FULL')
      ensure(!items.some((p) => p.body.goal === body.goal), 'NEXT_TURN_DUPLICATE')
      const sequence = (s.submissions ?? 0) + 1
      const submittedAt = new Date().toISOString()
      store.save('session', session, { ...s, submissions: sequence })
      store.saveQueue(r.id, s.revision, [
        ...items,
        { key: k, body, sequence, submittedAt, recipient: r.route.identity },
      ])
      return { id: r.id, actionResult: { sequence, submittedAt, origin: r.id } }
    })
    return {
      requestKey: k,
      session,
      runId: receipt.runId,
      status: receipt.status,
      result: receipt.result,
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
    return { requestKey: ref, status: receipt.status, runId: receipt.runId, result: receipt.result }
  })
  app.post('/api/sessions/:id/messages/:submissionId/cancel', async (req) => {
    const session = param(req)
    const ref = id.parse((req.params as { submissionId: string }).submissionId)
    const body = cancel.parse(req.body)
    store.claim(key(req), 'withdraw-next', session, { ref, ...body }, () => {
      const run = store.get(sessions.get(session).head)
      const pending = store.pending(run.id)
      const items = pending?.items ?? []
      ensure(run.stateVersion === body.stateVersion && active.includes(run.state), 'STALE_TURN')
      ensure(pending && items.some((p) => p.key === ref), 'NEXT_TURN_UNAVAILABLE')
      store.finishQueued(run.id, ref, 'cancelled', undefined, 'WITHDRAWN')
      store.saveQueue(
        run.id,
        pending.revision,
        items.filter((p) => p.key !== ref),
      )
      return run
    })
    return sessions.describe(session)
  })
  // Only the explicit next-turn request can be scheduled here. A crash,
  // changed authority, an unanswered question or a competing approval stops it.
  engine.onSettled = async (parent: Run) => {
    const pending = store.pending(parent.id)
    const p = pending?.items?.[0]
    if (!p || !pending) return
    const session = parent.hostSessionId!
    try {
      if (
        sessions.needsRefresh({ ...parent.input, session }, parent) ||
        parent.questionId ||
        !['proposal_ready', 'waiting_approval', 'review_blocked'].includes(parent.state) ||
        sessions.get(session).revision !== pending.revision ||
        parent.delivery !== 'completed' ||
        parent.route?.identity !== p.recipient ||
        parent.input.automation ||
        parent.input.localInference ||
        isPaid(parent.route.provider)
      )
        throw new Problem(409, 'NEXT_TURN_BLOCKED')
      sessions.validateDispatch(parent)
      const body = { ...p.body, parentId: parent.id, stateVersion: parent.stateVersion }
      const input = await followup(session, body)
      const plan = await planFor(input)
      if (plan.context.source !== parent.id || plan.context.parentVersion !== parent.stateVersion)
        throw new Problem(409, 'STALE_TURN')
      const child = store.tx(() => {
        if (sessions.get(session).revision !== pending.revision || store.pending(parent.id)?.key !== p.key)
          throw new Problem(409, 'STALE_SESSION')
        sessions.validateDispatch(parent)
        const result = create(p.key, input, plan)
        store.finishQueued(parent.id, p.key, 'accepted', result)
        store.saveQueue(result.id, sessions.get(session).revision, pending.items!.slice(1))
        return result
      })
      engine.start(child, undefined, plan)
    } catch (error) {
      store.tx(() =>
        store.stopQueue(parent.id, parent.state === 'cancelled' ? 'cancelled' : 'blocked', codeOf(error)),
      )
    }
  }
}

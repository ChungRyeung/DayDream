import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  cancel,
  host,
  id,
  lineComment,
  looksSecret,
  port,
  Problem,
  roleId,
  type Run,
} from '../shared/contracts.ts'
import { flowInput, z } from '../shared/flow.ts'
import { hashBody } from '../shared/local.ts'
import { launchCanvas, planCanvas } from './flow-plan.ts'
import { readPrepared } from './review.ts'
import { testRunner } from '../web/graph.js'
import { denied, RemoteScope } from './remote-scope.ts'
import { summary, profiles, observation, retryable, mobileHumanQuestions } from './remote-view.ts'
import { requireLocalModel, withLocalInference } from './provider-policy.ts'
import type { RemoteAuth } from './remote-auth.ts'
import type { BotService } from './bots.ts'

const positive = z.number().int().positive()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const launch = z.strictObject({
  id,
  version: positive,
  answers: flowInput.shape.answers.default({}),
  allowSend: z.literal(true),
})
const base = cancel.extend({ cursor: digest })
const restore = base.extend({ version: positive, observation: digest })
const schemas = {
  cancel: base,
  proceed: base,
  decide: base.extend({ fingerprint: digest, decision: z.enum(['allow_once', 'deny']) }),
  prepare: base.extend({
    candidate: z.string().min(1).max(40).optional(),
    allGroups: z.literal(true).optional(),
  }),
  approve: base.extend({ generation: positive, reviewHash: digest, postTest: z.boolean() }),
  reject: base.extend({ generation: z.number().int().min(0) }),
  withdraw: base.extend({ decisionId: id }),
  human: base.extend({
    questionId: id,
    node: z.string().min(1).max(64),
    answer: z.string().trim().min(1).max(1024),
    allowSend: z.literal(true),
  }),
  answer: base.extend({
    questionId: id,
    answer: z.string().trim().min(1).max(8192),
    allowSend: z.literal(true),
  }),
  retry: base.extend({
    role: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/),
    profile: digest,
    memo: z.string().trim().min(1).max(4096).optional(),
    answerId: id.optional(),
    allowSend: z.literal(true),
  }),
  comment: lineComment.extend({ cursor: digest }),
  undo: restore,
  recover: restore,
}
type RecordOfCommand = { hash: string; runId: string; action: string; at: string }
const namespace = 'remote-command'
const botNamespace = 'remote-bot-command'
export class RemoteCommands {
  private pc: FastifyInstance
  private token: string
  private scope: RemoteScope
  private auth: RemoteAuth
  private bots: BotService
  private busy = new Set<string>()
  constructor(pc: FastifyInstance, token: string, scope: RemoteScope, auth: RemoteAuth, bots: BotService) {
    this.pc = pc
    this.token = token
    this.scope = scope
    this.auth = auth
    this.bots = bots
  }
  lookup(device: string, key: string) {
    this.auth.assertActive(device)
    const ref = device + '/' + key
    if (this.bots.mobileReceipt(ref)) return { ok: true }
    const row = this.scope.store.find<RecordOfCommand>(namespace, ref)
    if (!row || !this.scope.access().runs[row.runId]) throw new Problem(404, 'REQUEST_NOT_FOUND')
    const run = this.scope.visible(row.runId)
    return { runId: run.id }
  }
  async executeBot(
    device: string,
    req: FastifyRequest,
    target: string,
    action: 'reply' | 'retract' | 'toggle',
  ) {
    const key = id.parse(req.headers['idempotency-key'])
    const ref = device + '/' + key
    if (this.scope.store.find(namespace, ref)) throw new Problem(409, 'REQUEST_KEY_CONFLICT')
    if (this.busy.has(ref)) throw new Problem(409, 'REQUEST_IN_PROGRESS')
    const epoch = this.scope.access().epoch
    const check = () => {
      this.auth.assertActive(device)
      if (this.scope.engine.stopped || this.scope.access().epoch !== epoch) denied()
    }
    check()
    this.busy.add(ref)
    try {
      return await withLocalInference(() =>
        this.bots.mobileAction(action, target, req.body, device, key, check),
      )
    } finally {
      this.busy.delete(ref)
    }
  }
  // No caller-provided URL, credentials, forwarding headers or extra fields cross this boundary.
  private async invoke(path: string, body: object, key: string) {
    const res = await this.pc.inject({
      url: '/api/' + path,
      method: 'POST',
      payload: body,
      headers: { host: host + ':' + port, 'x-canvas': this.token, 'idempotency-key': key },
    })
    if (res.statusCode !== 200) {
      const reason = res.json().error
      throw new Problem(res.statusCode, /^[A-Z_0-9]{2,80}$/.test(reason) ? reason : 'REQUEST_FAILED')
    }
    return res.json()
  }
  async execute(device: string, req: FastifyRequest, runId?: string, action = 'launch') {
    const { scope, auth } = this
    const { store, engine } = scope
    const key = id.parse(req.headers['idempotency-key'])
    const ref = device + '/' + key
    const hash = hashBody([runId, action, req.body])
    if (store.find(botNamespace, ref)) throw new Problem(409, 'REQUEST_KEY_CONFLICT')
    const prior = store.find<RecordOfCommand>(namespace, ref)
    if (prior) {
      const result = this.lookup(device, key)
      if (hash !== prior.hash) throw new Problem(409, 'REQUEST_KEY_CONFLICT')
      return result
    }
    if (this.busy.has(ref)) throw new Problem(409, 'REQUEST_IN_PROGRESS')
    const internal = randomUUID(),
      epoch = scope.access().epoch
    let flow: string | undefined
    const check = () => {
      auth.assertActive(device)
      if (engine.stopped || scope.access().epoch !== epoch) denied()
      if (!runId) return
      const r = scope.visible(runId)
      const v = summary(scope, device, epoch, r)
      const body = req.body as { cursor: string; stateVersion: number }
      if (body.cursor !== v.cursor || body.stateVersion !== v.stateVersion)
        throw new Problem(409, 'STALE_RUN')
      if (!v.allowedActions.includes(action)) denied()
    }
    const commit = (created: string) => {
      if (!runId || ['retry', 'answer'].includes(action)) scope.inherit(created, flow)
      else if (created !== runId) denied()
      if (action === 'retry' && flow && runId) {
        const parent = store.get(runId)
        // A canvas reply has already closed the question inside launchCanvas.
        if (parent.state !== 'superseded')
          store.updateTeam(runId, {
            team: parent.team,
            state: 'superseded',
            phase: 'superseded',
            review: undefined,
            decisionHash: undefined,
          })
      }
      if (action === 'reject') {
        const decision = store.get(created).rejection
        if (!decision || decision.status !== 'pending') denied()
        store.save('remote-rejection', decision.id, { device, grant: scope.access().runs[created].grant })
      }
      store.save(namespace, ref, { hash, runId: created, action, at: new Date().toISOString() })
    }
    if (runId && !Object.hasOwn(schemas, action)) denied()
    this.busy.add(ref)
    try {
      await withLocalInference(() =>
        store.withClaimGuard(internal, check, commit, async () => {
          if (!runId) {
            const b = launch.parse(req.body)
            const f = scope.flow(b.id, b.version)
            const input = { graph: f.graph, flowId: b.id, version: b.version, answers: b.answers }
            const plan = await planCanvas(engine, input, {mobileHuman:true})
            check()
            flow = scope.validate(plan)
            plan.input.localInference = true
            launchCanvas(
              engine,
              internal,
              { ...input, planHash: plan.summary.planHash, allowSend: true },
              plan,
            )
          } else {
            schemas[action as keyof typeof schemas].parse(req.body)
            check()
            const run = scope.visible(runId)
            if (action === 'retry' && run.input.graph) {
              const b = schemas.retry.parse(req.body)
              if (!retryable(run, b.role)) denied()
              const role = Object.hasOwn(run.team!.roles, b.role) ? run.team!.roles[b.role] : undefined
              if (
                !role?.identity ||
                role.reason === 'BRANCH_NOT_SELECTED' ||
                b.profile !== hashBody([role.provider, role.model, role.identity]) ||
                b.answerId !== role.questionId ||
                (role.questionId && (!b.memo || Date.parse(role.questionExpiresAt!) <= Date.now()))
              )
                denied()
              const { flowId, flowVersion: version, answers } = run.input
              const f = scope.flow(flowId!, version!)
              if (run.graphHash !== f.graphHash) denied()
              const input = {
                graph: f.graph,
                flowId,
                version,
                answers,
                rerun: { parentId: run.id, from: [role.id] },
                reply: role.questionId
                  ? {
                      role: role.id,
                      questionId: role.questionId,
                      stateVersion: run.stateVersion,
                      memo: b.memo!,
                    }
                  : undefined,
              }
              const feedback = b.memo ? { role: role.id, question: role.question, memo: b.memo } : undefined
              const plan = await planCanvas(engine, input, { feedback, mobileHuman:true })
              check()
              if (engine.slots.has(run.id)) throw new Problem(409, 'ENGINE_BUSY')
              flow = scope.validate(plan)
              plan.input.localInference = true
              launchCanvas(
                engine,
                internal,
                { ...input, planHash: plan.summary.planHash, allowSend: true },
                plan,
              )
              return
            }
            await this.command(run, action, req.body, internal, check)
          }
        }),
      )
      return this.lookup(device, key)
    } finally {
      this.busy.delete(ref)
    }
  }
  private async command(r: Run, action: string, raw: unknown, key: string, check: () => void) {
    const path = 'runs/' + r.id + '/'
    const send = (url: string, body: object) => {
      check()
      return this.invoke(url, body, key)
    }
    switch (action) {
      case 'human': {
        const {node,questionId,answer}=schemas.human.parse(raw)
        const q=mobileHumanQuestions(this.scope,r).find(q=>q.node===node&&q.questionId===questionId)
        if (!q || looksSecret(answer) || (q.choices.length && !q.choices.includes(answer))) denied()
        const flow=this.scope.flow(r.input.flowId!,r.input.flowVersion!)
        if(flow.graphHash!==r.graphHash) denied()
        return send(path+'human',{node,questionId,answer})
      }
      case 'answer': {
        const b = schemas.answer.parse(raw)
        if (!r.hostSessionId || b.questionId !== r.questionId || looksSecret(b.answer)) denied()
        requireLocalModel(r.route?.provider, r.route?.model)
        const url = 'sessions/' + id.parse(r.hostSessionId) + '/'
        const body = {
          stateVersion: b.stateVersion,
          parentId: r.id,
          questionId: b.questionId,
          goal: b.answer,
          allowSend: true,
        }
        const { context } = await send(url + 'preview', body)
        requireLocalModel(context.route.provider, context.route.model)
        const prior = this.scope.engine.sessions.context(r)
        if (context.route.identity !== r.route?.identity || context.resourceHash !== prior.resourceHash)
          denied()
        return send(url + 'messages', { ...body, planHash: context.planHash })
      }
      case 'retry': {
        const b = schemas.retry.parse(raw)
        roleId.parse(b.role)
        const profile = profiles(r).find((p) => p.id === b.profile)
        const role = r.team?.roles[b.role]
        if (!profile || !role || !retryable(r, b.role)) denied()
        requireLocalModel(profile.provider, profile.model)
        const assignment = {
          provider: profile.provider,
          model: profile.model,
          skills: role.skills,
          hooks: role.hooks,
          effort: role.effort,
          outputTokens: role.outputTokens,
          required: role.required,
        }
        const body = {
          stateVersion: b.stateVersion,
          role: b.role,
          assignment,
          memo: b.memo,
          answerId: b.answerId,
        }
        const plan = await send(path + 'retry/preview', body)
        for (const member of plan.roles) requireLocalModel(member.provider, member.model)
        const target = plan.roles.find((t: { id: string }) => t.id === b.role)
        if (!target?.identity || hashBody([target.provider, target.model, target.identity]) !== profile.id)
          denied()
        if ((role.skills?.length || role.hooks?.length) && role.resourceHash !== target.resourceHash) denied()
        return send(path + 'retry', { ...body, planHash: plan.planHash })
      }
      case 'decide': {
        const { cursor, ...body } = schemas.decide.parse(raw)
        if (!r.tool || r.tool.fingerprint !== body.fingerprint) denied()
        if (body.decision === 'allow_once' && (r.tool.sensitive || looksSecret(r.tool.reviewPatch ?? '')))
          denied()
        return send('tool-requests/' + id.parse(r.tool.id) + '/decision', body)
      }
      case 'undo':
      case 'recover': {
        const b = restore.parse(raw)
        if (!r.receiptId) denied()
        const status = await observation(this.scope, r.receiptId)
        if (status.version !== b.version || status.observation !== b.observation)
          throw new Problem(409, 'STALE_OBSERVATION')
        const safe = status.actual.filter((a) => a.restorable)
        if (!safe.length) throw new Problem(409, 'NO_CONFIRMED_FILES')
        const body =
          action === 'undo'
            ? { version: b.version, groups: [...new Set(safe.map((a) => a.group))] }
            : { version: b.version, observation: b.observation }
        return send('receipts/' + id.parse(r.receiptId) + '/' + action, body)
      }
      case 'approve':
      case 'comment':
      case 'prepare':
      case 'reject':
      case 'withdraw':
      case 'cancel':
      case 'proceed': {
        const { cursor, ...body } = schemas[action].parse(raw)
        if (action === 'approve') {
          const prepared=readPrepared(this.scope.store, r)
          if(looksSecret(prepared.patch))denied()
          if(prepared.tests.some(p=>testRunner(p)!=='node') &&
            (!prepared.review.isolatedPcCheck || schemas.approve.parse(raw).postTest))denied()
        }
        return send(
          path + (action === 'approve' ? 'apply' : action === 'comment' ? 'comments' : action),
          body,
        )
      }
      default:
        denied()
    }
  }
}

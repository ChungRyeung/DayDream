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
import { previewSelection } from './candidate-selection.ts'
import { testRunner } from '../web/graph.js'
import { denied, label, RemoteScope } from './remote-scope.ts'
import type { TeamPlan } from './team-plan.ts'
import { summary, profiles, observation, retryable, mobileHumanQuestions } from './remote-view.ts'
import { requireLocalModel, withLocalInference } from './provider-policy.ts'
import { pendingMobileKind, type RemoteAuth } from './remote-auth.ts'
import type { BotService } from './bots.ts'
import {m8} from './rust-host.ts'
import {mobile,mobileRule,mobileNow} from './rust-remote.ts'

const positive = z.number().int().positive()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const launch = z.strictObject({
  id,
  version: positive,
  publication: id.optional(),
  answers: flowInput.shape.answers.default({}),
  allowSend: z.literal(true),
})
const base = cancel.extend({ cursor: digest })
const restore = base.extend({ version: positive, observation: digest })
const retryDraft = base.extend({
  role: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/),
  profile: digest,
  memo: z.string().trim().min(1).max(4096).optional(),
  answerId: id.optional(),
})
const schemas = {
  cancel: base,
  proceed: base,
  decide: base.extend({ fingerprint: digest, decision: z.enum(['allow_once', 'deny']) }),
  prepare: base.extend({
    candidate: z.string().min(1).max(40).optional(),
    allGroups: z.literal(true).optional(),
    groupIds: z.array(id).min(1).max(32).optional(),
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
  retry: retryDraft.extend({ ticket:id, allowSend:z.literal(true) }),
  comment: lineComment.extend({ cursor: digest }),
  undo: restore.extend({ groups: z.array(id).min(1).max(32).optional() }),
  recover: restore,
}
type RecordOfCommand = { hash: string; runId: string; action: string; at: string; grant?: string }
type PendingMobile = { key: string; at: number; action: string }
const pendingLifetime = 7 * 86400000
const namespace = 'remote-command'
const botNamespace = 'remote-bot-command'
export class RemoteCommands {
  private pc: FastifyInstance
  private token: string
  private scope: RemoteScope
  private auth: RemoteAuth
  private bots: BotService
  private busy = new Set<string>()
  // A preview holds no request text, code or credentials. A completed command
  // is always resolved from its device receipt before consulting this map.
  private retryTickets = new Map<string,{device:string;digest:string;expires:number}>()
  private readonly listener=randomUUID()
  private issued=false
  // An unchanged list has the same live indices until the oldest item expires.
  // Re-read the actual records and grants on every refresh, including SSE.
  private delivery?:{hash:string;at:number;until:number;indices:number[]}
  dropPreviews(device?:string){
    if(m8){
      if(this.issued)void mobile('retry',{scope:this.listener,action:'disconnect',device:device??'',now:Date.now()})
        .catch(()=>{/* Device authentication remains authoritative if the host has exited. */})
      return
    }
    for(const [ticket,v] of this.retryTickets)if(!device||device===v.device)this.retryTickets.delete(ticket)
  }
  constructor(pc: FastifyInstance, token: string, scope: RemoteScope, auth: RemoteAuth, bots: BotService) {
    this.pc = pc
    this.token = token
    this.scope = scope
    this.auth = auth
    this.bots = bots
  }
  // Keep just a bounded, device-specific index on the PC. The original
  // command, its inputs and the device credential never enter app storage.
  private pending(device: string) {
    const oldest = Date.now() - pendingLifetime
    const list = this.scope.store.find<PendingMobile[]>(pendingMobileKind, device) ?? []
    if(m8&&list.length){
      const items=list.map(({key,at})=>({key,at}))
      const hash=hashBody(items),now=Date.now()
      const cache=this.delivery
      if(cache&&cache.hash===hash&&cache.at<=now&&now<cache.until)return cache.indices.map(i=>list[i])
      const indices=mobileNow<number[]>('pending',{now,items})
      this.delivery={hash,at:now,until:Math.min(...indices.map(i=>list[i].at+pendingLifetime)),indices}
      return indices.map(i=>list[i])
    }
    return list.filter(row => row.at > oldest)
  }
  private track(device: string, key: string, action: string, req: FastifyRequest) {
    if (req.headers['x-daydream-receipt'] !== '1') return
    // Invoked inside the same transaction as the command receipt.
    const next = [{ key, action, at: Date.now() }, ...this.pending(device)].slice(0, 24)
    this.scope.store.save(pendingMobileKind, device, next)
  }
  unconfirmed(device: string) {
    const pending = this.pending(device)
    const rows: (PendingMobile & { runId?: string; botId?: string })[] = []
    if (!pending.length) return rows
    const access = this.scope.access()
    for (const item of pending) {
      const ref = device + '/' + item.key
      if (item.action.startsWith('bot-')) {
        const bot = this.bots.mobileReceipt(ref)
        if (bot && this.scope.sharedBot(bot.botId)) rows.push({ ...item, botId: bot.botId })
      } else {
        const row = this.scope.store.find<RecordOfCommand>(namespace, ref)
        if (row?.grant && row.grant === access.runs[row.runId]?.grant &&
            this.scope.ordinary(this.scope.store.get(row.runId), access))
          rows.push({ ...item, runId: row.runId })
      }
    }
    return rows
  }
  acknowledge(device: string, key: string) {
    this.auth.assertActive(device)
    const rows = this.pending(device)
    if (rows.some(row => row.key === key))
      this.scope.store.save(pendingMobileKind, device, rows.filter(row => row.key !== key))
    // Nothing in this path can send, retry, approve or cancel a command.
    return { ok: true }
  }
  lookup(device: string, key: string,hash?:string) {
    this.auth.assertActive(device)
    const ref = device + '/' + key
    const bot=this.bots.mobileReceipt(ref)
    if (bot) {
      if(m8&&!this.scope.sharedBot(bot.botId))throw new Problem(404,'REQUEST_NOT_FOUND')
      return { ok: true }
    }
    const row = this.scope.store.find<RecordOfCommand>(namespace, ref)
    const grant = row && this.scope.access().runs[row.runId]?.grant
    if(m8)mobileRule('receipt',{active:true,found:!!row,sameGrant:!!grant&&row?.grant===grant,
      sameRequest:!hash||hash===row?.hash})
    if (!row || !grant || row.grant !== grant) throw new Problem(404, 'REQUEST_NOT_FOUND')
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
      if(m8)mobileRule('command',{action:'bot-'+action,active:!this.scope.engine.stopped,
        sameEpoch:this.scope.access().epoch===epoch})
      else if (this.scope.engine.stopped || this.scope.access().epoch !== epoch) denied()
    }
    check()
    this.busy.add(ref)
    try {
      return await withLocalInference(() =>
        this.bots.mobileAction(action, target, req.body, device, key, check,
          () => this.track(device, key, 'bot-' + action, req)),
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
  private async retryPlan(run:Run,b:z.infer<typeof retryDraft>,key:string,check:()=>void) {
    const {scope}=this,{engine}=scope
    const role=run.team&&Object.hasOwn(run.team.roles,b.role)?run.team.roles[b.role]:undefined
    if(!role||!retryable(run,b.role)||role.questionId!==b.answerId||
      (role.questionId&&!b.memo)||(b.memo&&looksSecret(b.memo)))denied()
    if(run.input.graph){
      if(!role.identity||b.profile!==hashBody([role.provider,role.model,role.identity]))denied()
      const {flowId,flowVersion:version,answers}=run.input
      const f=scope.flow(flowId!,version!)
      if(run.graphHash!==f.graphHash)denied()
      const input={graph:f.graph,flowId,version,answers,
        rerun:{parentId:run.id,from:[role.id],intent:'replace' as const,stateVersion:run.stateVersion},
        reply:role.questionId?{role:role.id,questionId:role.questionId,stateVersion:run.stateVersion,memo:b.memo!}:undefined}
      const feedback=b.memo?{role:role.id,question:role.question,memo:b.memo}:undefined
      const plan=await planCanvas(engine,input,{feedback,mobileHuman:true})
      check()
      if(engine.slots.has(run.id))throw new Problem(409,'ENGINE_BUSY')
      const flow=scope.validate(plan)
      return {summary:plan.summary,flow,submit:()=>{
        plan.input.localInference=true
        launchCanvas(engine,key,{...input,planHash:plan.summary.planHash,allowSend:true},plan)
      }}
    }
    const profile=profiles(run).find(p=>p.id===b.profile)
    if(!profile)denied()
    requireLocalModel(profile.provider,profile.model)
    const assignment={provider:profile.provider,model:profile.model,skills:role.skills,
      hooks:role.hooks,effort:role.effort,outputTokens:role.outputTokens,required:role.required}
    const body={stateVersion:b.stateVersion,role:roleId.parse(b.role),assignment,memo:b.memo,answerId:b.answerId}
    const path='runs/'+run.id+'/retry'
    const plan:TeamPlan['summary']=await this.invoke(path+'/preview',body,key)
    check()
    for(const member of plan.roles)requireLocalModel(member.provider,member.model)
    const target=plan.roles.find(t=>t.id===b.role)
    if(!target||!('identity' in target)||!target.identity||
      hashBody([target.provider,target.model,target.identity])!==profile.id)denied()
    if((role.skills?.length||role.hooks?.length)&&role.resourceHash!==target.resourceHash)denied()
    return {summary:plan,flow:undefined,submit:()=>this.invoke(path,{...body,planHash:plan.planHash},key)}
  }
  async previewRetry(device:string,runId:string,raw:unknown) {
    const b=retryDraft.parse(raw)
    const {scope,auth}=this,epoch=scope.access().epoch
    const check=()=>{
      auth.assertActive(device)
      if(scope.engine.stopped||scope.access().epoch!==epoch)denied()
      const current=scope.visible(runId),v=summary(scope,device,epoch,current)
      if(!v.allowedActions.includes('retry'))denied()
      if(b.stateVersion!==v.stateVersion||b.cursor!==v.cursor)throw new Problem(409,'STALE_RUN')
      return current
    }
    const run=check()
    const {summary:plan}=await withLocalInference(()=>this.retryPlan(run,b,randomUUID(),check))
    check()
    const now=Date.now(),ticket=randomUUID(),digest=hashBody([device,epoch,runId,b,plan.planHash])
    let expires:number
    if(m8){
      this.issued=true
      expires=await mobile<number>('retry',{scope:this.listener,action:'issue',ticket,device,digest,now})
      check()
    }else{
      for(const [k,v] of this.retryTickets)if(v.expires<=now)this.retryTickets.delete(k)
      if(this.retryTickets.size>=128)throw new Problem(429,'PREVIEW_BUSY')
      expires=now+120000
      this.retryTickets.set(ticket,{device,expires,digest})
    }
    const reuse=new Set<string>('reuse' in plan?plan.reuse:plan.roles.filter(r=>r.reuse).map(r=>r.id))
    // Return the same projection used on the phone, never the internal plan,
    // host paths, full instructions, agent identities or local configuration.
    return {ticket,expires,role:b.role,approval:run.state==='waiting_approval',
      calls:'plannedCalls' in plan?plan.plannedCalls:plan.estimatedCalls,maxCalls:plan.maxCalls,
      timeoutSec:plan.timeoutSec,
      comments:'lineComments' in plan?plan.lineComments.map(c=>({
        path:label(c.path),line:c.line,side:c.side,text:label(c.text),
      })):[],
      previousPatch:'feedback' in plan&&!!plan.feedback?.previousPatch,
      failures:'feedback' in plan?plan.feedback?.failedTests?.length??0:0,
      findings:'feedback' in plan?plan.feedback?.findings?.length??0:0,
      roles:plan.roles.map(r=>({
        id:r.id,model:r.model&&label(r.model),provider:r.provider,
        reuse:reuse.has(r.id),reason:r.reason&&label(r.reason),
        attempt:reuse.has(r.id)?run.team?.roles[r.id]?.attemptId:undefined,
        files:reuse.has(r.id)||r.reason?[]:r.files.map(label),
        skills:r.skills?.length??0,hooks:r.hooks?.length??0,
        memories:'memories' in r?(r.memories?.length??0):0,
      }))}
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
      const result = this.lookup(device, key,hash)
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
      if (!runId) {
        if(m8)mobileRule('command',{action,active:!engine.stopped,sameEpoch:scope.access().epoch===epoch})
        return
      }
      const r = scope.visible(runId)
      const v = summary(scope, device, epoch, r)
      const body = req.body as { cursor: string; stateVersion: number }
      if(m8){
        mobileRule('command',{action,active:!engine.stopped,sameEpoch:scope.access().epoch===epoch,
          cursor:body.cursor===v.cursor,version:body.stateVersion===v.stateVersion,allowed:v.allowedActions})
        return
      }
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
      const grant = scope.access().runs[created]?.grant
      if (!grant) denied()
      store.save(namespace, ref, { hash, runId: created, action, grant, at: new Date().toISOString() })
      this.track(device, key, action, req)
    }
    if (runId && !Object.hasOwn(schemas, action)) denied()
    this.busy.add(ref)
    try {
      await withLocalInference(() =>
        store.withClaimGuard(internal, check, commit, async () => {
          if (!runId) {
            const b = launch.parse(req.body)
            const f = scope.flow(b.id, b.version)
            if (scope.access().flowRevisions?.[b.id + '/' + b.version] !== b.publication) denied()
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
            if(action==='retry'){
              const {ticket,allowSend,...b}=schemas.retry.parse(req.body)
              if(m8){
                if(!allowSend)denied()
                const facts={scope:this.listener,device,ticket}
                await mobile('retry',{...facts,action:'check',now:Date.now()})
                check()
                const ready=await this.retryPlan(run,b,internal,check)
                check()
                await mobile('retry',{...facts,action:'consume',now:Date.now(),
                  digest:hashBody([device,epoch,run.id,b,ready.summary.planHash])})
                check()
                flow=ready.flow
                await ready.submit()
                return
              }
              const granted=this.retryTickets.get(ticket)
              if(!allowSend||!granted||granted.device!==device||granted.expires<=Date.now())
                throw new Problem(409,'RETRY_PREVIEW_EXPIRED')
              const ready=await this.retryPlan(run,b,internal,check)
              check()
              if(this.retryTickets.get(ticket)!==granted||granted.expires<=Date.now()||
                granted.digest!==hashBody([device,epoch,run.id,b,ready.summary.planHash]))
                throw new Problem(409,'PLAN_CHANGED')
              this.retryTickets.delete(ticket)
              flow=ready.flow
              await ready.submit()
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
        if (!q)denied()
        const flow=this.scope.flow(r.input.flowId!,r.input.flowVersion!)
        if(m8)mobileRule('confirm',{action,current:!!q,safe:!looksSecret(answer),
          choice:!q.choices.length||q.choices.includes(answer),graph:flow.graphHash===r.graphHash})
        else if(looksSecret(answer)||(q.choices.length&&!q.choices.includes(answer))||flow.graphHash!==r.graphHash)denied()
        return send(path+'human',{node,questionId,answer})
      }
      case 'answer': {
        const b = schemas.answer.parse(raw)
        if(m8)mobileRule('confirm',{action,current:!!r.hostSessionId&&b.questionId===r.questionId,
          safe:!looksSecret(b.answer)})
        else if (!r.hostSessionId || b.questionId !== r.questionId || looksSecret(b.answer)) denied()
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
      case 'decide': {
        const { cursor, ...body } = schemas.decide.parse(raw)
        if (!r.tool) denied()
        if(m8)mobileRule('confirm',{action,current:r.tool.fingerprint===body.fingerprint,
          decision:body.decision,paid:r.tool.command[0]==='paid.node',sensitive:!!r.tool.sensitive,
          safe:!looksSecret(r.tool.reviewPatch??'')})
        else if (r.tool.fingerprint!==body.fingerprint||
          (body.decision === 'allow_once' && (r.tool.command[0]==='paid.node'||r.tool.sensitive || looksSecret(r.tool.reviewPatch ?? ''))))
          denied()
        return send('tool-requests/' + id.parse(r.tool.id) + '/decision', body)
      }
      case 'undo':
      case 'recover': {
        const b = schemas[action].parse(raw)
        if (!r.receiptId) denied()
        const status = await observation(this.scope, r.receiptId)
        if(m8){
          const groups=mobileNow<string[]>('restore',{action,
            observation:b.observation===status.observation,version:b.version===status.version,
            actual:status.actual.map(({group,matches,restorable})=>({group,matches,restorable})),
            groups:action==='undo'?schemas.undo.parse(raw).groups:undefined})
          return send('receipts/'+id.parse(r.receiptId)+'/'+action,action==='recover'
            ?{version:b.version,observation:b.observation}:{version:b.version,groups})
        }
        if (status.version !== b.version || status.observation !== b.observation)
          throw new Problem(409, 'STALE_OBSERVATION')
        const safe = status.actual.filter((a) => a.restorable)
        if (!safe.length) throw new Problem(409, 'NO_CONFIRMED_FILES')
        const target = 'receipts/' + id.parse(r.receiptId) + '/' + action
        if (action === 'recover')
          return send(target, { version: b.version, observation: b.observation })
        const eligible = new Set(safe.map(f => f.group))
        const groups = schemas.undo.parse(raw).groups ?? [...eligible]
        if (new Set(groups).size !== groups.length || groups.some(group => !eligible.has(group)))
          throw new Problem(409,'INVALID_GROUP')
        return send(target, { version: b.version, groups })
      }
      case 'prepare': {
        const {cursor, ...body} = schemas.prepare.parse(raw)
        if (body.groupIds && (!body.candidate || body.allGroups || !r.team)) denied()
        if (r.team) {
          const candidate = r.team.candidates.find(c => c.id === (body.candidate ?? r.team!.selected))
          if (!candidate || !candidate.patch || looksSecret(candidate.patch)) denied()
          // Rebuild the dependencies from the same sealed bytes as on the PC.
          // The client can select known IDs but cannot define file paths or dependencies.
          const preview = previewSelection(this.scope.store, r, { ...body, full: false })
          if (!preview.selectionAllowed) throw new Problem(409,preview.blocker ?? 'STALE_GROUP')
        }
        return send(path + 'prepare', body)
      }
      case 'approve':
      case 'comment':
      case 'reject':
      case 'withdraw':
      case 'cancel':
      case 'proceed': {
        const { cursor, ...body } = schemas[action].parse(raw)
        if (action === 'approve') {
          const prepared=readPrepared(this.scope.store, r)
          const externalCheck=prepared.tests.some(p=>testRunner(p)!=='node')
          if(m8)mobileRule('confirm',{action,safe:!looksSecret(prepared.patch),externalCheck,
            isolated:!!prepared.review.isolatedPcCheck,postTest:schemas.approve.parse(raw).postTest})
          else if(looksSecret(prepared.patch)||(externalCheck&&
            (!prepared.review.isolatedPcCheck || schemas.approve.parse(raw).postTest)))denied()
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

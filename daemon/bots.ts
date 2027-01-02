import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { id, looksSecret } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { z } from '../shared/flow.ts'
import { ensure, errorCode } from './team-plan.ts'
import { botMemory, botRole, botSkill } from './bot-files.ts'
import { BotQueue, queue, suspend } from './bot-queue.ts'
import { decide,m8,tzdb,wakeAt } from './rust-automation.ts'
import {botRoadmap,reviseRoadmap} from './bot-roadmap.ts'
import { configSchema, inspect, nextAt, day } from './bot-plan.ts'
import { space } from './flow-memory.ts'
import { label } from './remote-scope.ts'
import { skillCopies } from './resources.ts'
import { defaultOllamaModel } from '../web/graph.js'
import { isAllowedLocalModel, requireLocalModel } from './provider-policy.ts'
import type { Store } from './store.ts'
import {
  bot,
  rule,
  item,
  botKind,
  ruleKind,
  itemKind,
  items,
  bots,
  rules,
  saveBot,
  saveRule,
  saveItem,
  iso,
  itemState,
  visibleItem,quietReport,
  projectRoot,
  projectPin,
  newItem,
  assertBot,
  assertRuleModels,
  settings,
  identity,
  text,
  positive,
  type Rule,
  type Item,
  reopenQuestion,
  type Bot,
} from './bot-state.ts'

const files = { role: botRole, memory: botMemory.default(''), skills: z.array(botSkill).max(12).default([]) }
const create = settings.extend(files)
const update = create.extend({ version: positive, filesVersion: positive })
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const logReview = z.strictObject({ date: z.iso.date(), version: positive, targetVersion: positive })
const folder = identity.shape.dir
const importInput = identity.extend({
  from: folder,
  digest,
  selected: z.array(z.string().min(1).max(512)).min(1).max(128),
})
const preview = z.strictObject({ config: configSchema })
const activate = preview.extend({
  consentHash: digest,
  allowFutureSend: z.literal(true),
  ruleId: id.optional(),
  version: positive.optional(),
})
const toggle = z.strictObject({ version: positive, enabled: z.boolean() })
const run = z.strictObject({ botId: id, version: positive })
const replay = run.extend({ eventId: id, confirmed: z.literal(true) })
const task = z.strictObject({
  title: text(160),
  text: text(4096),
  criteria: z.union([text(1024), z.literal('')]).default(''),
  askModel: z.boolean().optional(),
  question: text(1024).optional(),
  choices: z.array(text(256)).max(8).optional(),
  guidance:z.strictObject({blocked:text(512),impacts:z.array(text(256)).max(8)}).optional(),
  ruleId: id.optional(),
})
const target = z.strictObject({ itemId: id, version: positive })
const memoryDraft = z.strictObject({filesVersion:positive,memory:botMemory})
const acceptMemory = target.extend({
  merge:memoryDraft.extend({digest:z.string().length(64),approved:z.literal(true)}).optional(),
})
const ok = { ok: true }
const visible = (b: Bot) => b.shared && !b.localOnly && isAllowedLocalModel(b.provider, b.model)
const mobileEpoch = (s: Store, id: string) => s.find<number>('remote-bot-receipt-epoch', id) ?? 0
function publication(s: Store, id: string) {
  const epoch = mobileEpoch(s, id)
  return epoch ? hashBody(['bot-publication', id, epoch]) : undefined
}
function visibleRule(s: Store, b: Bot, r?: Rule) {
  if (!r || r.botId !== b.id || r.localOnly || !visible(b)) return false
  try {
    assertRuleModels(s, b, r.config)
    return true
  } catch {
    return false
  }
}
const current = (value: { version: number }, version: number) =>
  ensure(value.version === version, 'STALE_BOT_VERSION')
const publicRule = (r: Rule, b: Bot) => ({
  id: r.id,
  version: r.version,
  name: r.name,
  enabled: r.enabled,
  nextAt: r.enabled && !b.paused && r.config.eventType!=='bitbucket_pr' ? iso(r.nextAt) : undefined,
})
function reset(r: Rule, at: number) {
  if(m8)r.tzdb=tzdb
  r.start = at
  r.nextAt = nextAt(r.config, at)
  r.reason = undefined
  if (r.source) r.cursor = iso(at)
}
export class BotService extends BotQueue {
  prune = () => {}
  runVisible = (_id:string) => false
  private viewItem(i: Item, mobile = false, shared = false) {
    const s = this.store
    const runId = i.runId && (!mobile || shared) ? i.runId : undefined
    const run = runId ? s.get(runId) : undefined
    // Sharing a bot grants access to its own items, not to the state of
    // a linked run. Do not leak changes through counts or the mobile cursor.
    const status = i.runId && !runId ? 'waiting' : itemState(s, i)
    const { id, title, text, criteria, createdAt, version, ruleId, answer, response, question, reason } = i
    const safe = (value: string) => (mobile ? label(value) : value)
    // Never move the recommendation badge to a different alternative by
    // dropping one row. Suppress all generated options if any are private.
    const guide = question?.guidance
    const hideGuide = mobile && question &&
      [question.text,...question.choices,...(guide ? [guide.blocked,...guide.impacts] : [])].some(v=>
        safe(v)!==v || /(?:^|[\s(])(?:\/[^/\s]|~\/)|[\w.-]+@[\w.-]+\.\w+/.test(v))
    return {
      id,
      title: safe(title),
      text: safe(text),
      criteria: safe(criteria),
      createdAt,
      version,
      status,
      runId,
      ruleId,
      answer: answer && safe(answer),
      response: response && safe(response),
      state: run?.state,
      reason: mobile ? undefined : reason,
      question: question && {
        choiceOnly: !!question.node && !!question.choices.length,
        pcOnly:hideGuide ? true : undefined,
        text: hideGuide ? 'PC에서 질문 원문과 선택지를 확인하세요.' : safe(question.text),
        choices: hideGuide ? [] : question.choices.map(safe),
        guidance: guide && !hideGuide ? {
          blocked:safe(guide.blocked),
          impacts:guide.impacts.map(safe),
        } : undefined,
        deadline: question.deadline,
        decisionId: question.decisionId,
      },
      ...(!mobile
        ? {
            proposal: i.proposal,
            filesVersion:i.filesVersion,
            ...(run?.team ? { activity: { calls: run.team.calls, usage: run.team.usage } } : {}),
            files: i.files,
            source: i.source,
            conversationIds: i.conversationIds,
            turns: i.turns,
          }
        : {}),
    }
  }
  private card(b: Bot, rows = items(this.store, b.id).filter(i=>visibleItem(this.store,i)).map((i) => this.viewItem(i))) {
    const { project, sequence, ...head } = b
    return {
      ...head,
      inferenceBlocked: !isAllowedLocalModel(b.provider, b.model),
      pending: rows.filter((i) => i.status === 'needs_response').length,
      active: rows.filter((i) => i.status === 'running').length,
    }
  }
  detail(b: Bot) {
    const f = this.files.read(b.id),
      s = this.store
    const rows = items(s, b.id).filter(i=>visibleItem(s,i)).map((i) => this.viewItem(i))
    const list = rules(s, b.id).map((r) => ({
      ...publicRule(r, b),
      botId: r.botId,
      config: r.config,
      localOnly: r.localOnly,
      today: r.day === day(r.config, Date.now()) ? r.count : 0,
      todayCalls: r.day === day(r.config,Date.now()) ? r.reservedCalls??0 : 0,
      reason: r.reason,
      logs: r.logs.map(({ launchKey, ...e }) => {
        const run = e.runId ? s.get(e.runId) : undefined
        let status: string = e.status
        if (run && e.itemId) {
          const state = itemState(s, item(s, b.id, e.itemId))
          status =
            state === 'running'
              ? 'launched'
              : state === 'done'
                ? 'success'
                : state === 'needs_response'
                  ? state
                  : run.state === 'unknown'
                    ? 'unknown'
                    : 'failed'
        }
        const roleMs = Object.values(run?.team?.roles??{}).reduce((sum,role)=>sum+
          (role.sourceAttempt?0:role.elapsedMs??0),0)
        return {
          ...e,
          status,
          calls:run?.team?.calls,
          usage:run?.team?.usage,
          roleMs,
          estimatedWon:e.wonPerHour!==undefined && roleMs>0?e.wonPerHour*roleMs/3600000:undefined,
          reason: run&&quietReport(run)?'새 발견 없음 · 실행 이력만 보관':e.reason ?? run?.reason,
          state: run?.state,
          replayable:
            !!e.event &&
            !e.replayOf &&
            e.definition === r.definition &&
            e.status !== 'pending' &&
            e.status !== 'queued',
        }
      }),
    }))
    return {
      ...this.card(b, rows),
      resourceLimits:this.resourceLimits(),
      role: f.role,
      memory: f.memory,
      skills: f.skills,
      files: f,
      folder: f.folder,
      conflict: !!f.conflicts.length,
      history: f.history,
      roadmap: botRoadmap(s,b.id),
      items: rows,
      rules: list,
    }
  }
  mobileDetail(key: string) {
    const s = this.store,
      b = bot(s, key)
    ensure(visible(b), 'REMOTE_DENIED', 403)
    const available = rules(s, key).filter((r) => visibleRule(s, b, r))
    const list = available.map((r) => ({ ...publicRule(r, b), name: label(r.name) }))
    const rows = items(s, key)
      .filter((i) => !i.private && (!i.ruleId || available.some((r) => r.id === i.ruleId)))
      // An unshared launch retains the same neutral bot row regardless
      // of its outcome. Do not even consult quietReport for that run.
      .flatMap(i => {
        const shared=!!i.runId&&this.runVisible(i.runId)
        return shared&&!visibleItem(s,i)?[]:[this.viewItem(i,true,shared)]
      })
    const { id, name, slug, paused, pending, active } = this.card(b, rows)
    const revision = publication(s,id)
    return {
      id,
      name: label(name),
      slug,
      paused,
      pending,
      active,
      // Opaque per-question revisions let the phone distinguish two new
      // questions even when the aggregate pending count does not change.
      questions: rows
        .filter((i) => i.status === 'needs_response' && i.question && !i.question.decisionId)
        .map((i) => hashBody([i.id, i.version])),
      publication: revision,
      cursor: hashBody([id, name, slug, paused, list, rows, revision]),
      items: rows,
      rules: list,
    }
  }
  mobileList() {
    return bots(this.store)
      .filter(visible)
      .map((b) => {
        const { items, rules, ...head } = this.mobileDetail(b.id)
        return {...head,linkedAttention:items.flatMap(i=>i.status==='needs_response'&&!i.question&&i.runId?[i.runId]:[])}
      })
  }
  mobileReceipt(ref: string) {
    const s = this.store
    const receipt = s.find<{ botId: string; ruleId?: string; definition?: number; hash: string; epoch?:number }>('remote-bot-command', ref)
    if (!receipt) return
    if ((receipt.epoch ?? 0) !== mobileEpoch(s, receipt.botId)) return
    const owner = s.find<Bot>(botKind, receipt.botId)
    if (!owner || !visible(owner)) return
    if (receipt.ruleId) {
      const r = s.find<Rule>(ruleKind, receipt.ruleId)
      if (!visibleRule(s, owner, r) || (receipt.definition ?? 1) !== (r?.definition ?? 1)) return
    }
    return receipt
  }
  private claim(req: FastifyRequest, action: string, key: string, work: () => unknown) {
    const k = id.parse(req.headers['idempotency-key'])
    return this.store.claim(k, 'bot-' + action, key, req.body, () => ({ id: '', actionResult: work() ?? ok }))
      .receipt.result
  }
  private async profile(req: FastifyRequest, mode: 'create' | 'update' | 'import', key?: string) {
    const s = this.store
    // Default new profiles only. Never silently replace a stored provider.
    const raw = req.body as Record<string, unknown> | undefined
    const initial =
      mode !== 'update' &&
      raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      (raw.provider === undefined || raw.provider === 'ollama')
        ? { provider: 'ollama', model: defaultOllamaModel, ...raw }
        : raw
    const data =
      mode === 'import'
        ? importInput.parse(initial)
        : mode === 'update'
          ? update.parse(req.body)
          : create.parse(initial)
    const fields = settings.parse(
      Object.fromEntries(
        Object.keys(settings.shape)
          .filter((k) => k in data)
          .map((k) => [k, (data as Record<string, unknown>)[k]]),
      ),
    )
    requireLocalModel(fields.provider, fields.model)
    ensure(fields.model, 'MODEL_REQUIRED', 400)
    ensure(!fields.localOnly || !fields.shared, 'LOCAL_ONLY', 400)
    ensure(!fields.model || !looksSecret(fields.model), 'SECRET_DETECTED', 400)
    fields.dir = await projectRoot(this.engine.home, data.dir)
    const result = this.claim(req, mode, key ?? '', () => {
      ensure(!bots(s).some((b) => b.slug === fields.slug && b.id !== key), 'BOT_SLUG_TAKEN')
      const project = projectPin(fields.dir)
      if (key) {
        const data = update.parse(req.body)
        const prior = bot(s, key)
        current(prior, data.version)
        ensure(!prior.localOnly || fields.localOnly, 'LOCAL_ONLY')
        const b = {
          ...prior,
          ...fields,
          project,
          version: prior.version + 1,
          generation: prior.generation + 1,
        }
        const { role, memory, skills } = data
        const existing = this.files.load(key)
        const changed =
          fields.dir !== prior.dir ||
          project !== prior.project ||
          fields.mode !== prior.mode ||
          fields.localOnly !== prior.localOnly ||
          fields.provider !== prior.provider ||
          fields.model !== prior.model ||
          role !== existing.role ||
          hashBody(skills) !== hashBody(existing.skills)
        if (changed) {
          suspend(s, b, 'BOT_AUTHORITY_CHANGED')
          for (const r of rules(s, key)) {
            r.enabled = false
            r.version++
            r.reason = 'BOT_AUTHORITY_CHANGED'
            saveRule(s, r)
          }
        } else b.generation = prior.generation
        if (!b.shared && prior.shared) {
          this.clearMobileDecisions(prior)
          const previous = mobileEpoch(s,key)
          s.save('remote-bot-receipt-epoch', key, previous + 1)
        }
        this.files.edit(key, data.filesVersion, {
          role,
          memory,
          skills,
          source: 'PC',
          reason: '봇 설정 저장',
        })
        saveBot(s, b)
        return this.card(b)
      }
      const b: Bot = {
        ...fields,
        project,
        id: randomUUID(),
        version: 1,
        generation: 1,
        paused: false,
        sequence: 0,
        createdAt: iso(),
      }
      const content =
        'from' in data
          ? this.files.selectImport(data.from, data.digest, data.selected)
          : { role: data.role, memory: data.memory, skills: data.skills }
      this.files.create(b.id, content)
      saveBot(s, b)
      return this.card(b)
    })
    if (key) this.prune()
    return result
  }
  private clearMobileDecisions(b: Bot) {
    for (const i of items(this.store, b.id)) {
      const q = i.question
      if (q?.device) {
        i.question = reopenQuestion(q)
        i.answer = undefined
        saveItem(this.store, i)
      }
    }
  }
  private async checkRule(b: Bot, r: Rule) {
    ensure(!['BOT_AUTHORITY_CHANGED', 'DELIVERY_UNKNOWN'].includes(r.reason ?? ''), 'BOT_AUTHORITY_CHANGED')
    const f = this.files.load(b.id)
    const info = await inspect(this.engine, b, f, r.config)
    ensure(info.pin === r.pin, 'BOT_AUTHORITY_CHANGED')
    return () => {
      current(bot(this.store, b.id), b.version)
      current(rule(this.store, r.id), r.version)
      current(this.files.load(b.id), f.version)
    }
  }
  private async state(req: FastifyRequest, key: string, pause: boolean) {
    const s = this.store,
      b = bot(s, key)
    const input = pause
      ? z.strictObject({ version: positive, cancelRuns: z.boolean() }).parse(req.body)
      : z.strictObject({ version: positive }).parse(req.body)
    const enabled = rules(s, key).filter((r) => r.enabled)
    if (!pause) requireLocalModel(b.provider, b.model)
    const checks = pause ? [] : await Promise.all(enabled.map((r) => this.checkRule(b, r)))
    const cancel: string[] = []
    const result = this.claim(req, pause ? 'pause' : 'resume', key, () => {
      const fresh = bot(s, key)
      current(fresh, input.version)
      ensure(fresh.paused !== pause, 'STALE_BOT_VERSION')
      for (const check of checks) check()
      fresh.version=m8?decide<number>('toggle',{version:fresh.version,expected:input.version,before:fresh.paused,
        after:pause,rule:false,paused:fresh.paused}):fresh.version+1
      fresh.paused = pause
      fresh.generation++
      saveBot(s, fresh)
      if (pause) {
        suspend(s, fresh, 'BOT_PAUSED')
        if ('cancelRuns' in input && input.cancelRuns) {
          for (const id of this.engine.slots.keys()) {
            const r = s.get(id)
            if (r.input.automation?.botId === key && r.state !== 'cancelling') {
              this.engine.cancel(id, r.stateVersion)
              cancel.push(id)
            }
          }
        }
      } else {
        ensure(projectPin(fresh.dir) === fresh.project, 'BOT_PROJECT_CHANGED')
        for (const r of rules(s, key).filter((r) => r.enabled)) {
          reset(r, Date.now())
          saveRule(s, r)
        }
      }
    })
    for (const id of cancel) this.engine.signalCancel(id)
    return result
  }
  private answer(key: string, action: 'reply' | 'retract', raw: unknown, device?: string) {
    const s = this.store,
      b = bot(s, key)
    const input =
      action === 'reply'
        ? target.extend({ answer: text(2048) }).parse(raw)
        : target.extend({ decisionId: id }).parse(raw)
    const i = item(s, key, input.itemId),
      q = i.question
    if (device)
      ensure(
        !i.private && visible(b) && (!i.ruleId || visibleRule(s, b, rule(s, i.ruleId))),
        'REMOTE_DENIED',
        403,
      )
    current(i, input.version)
    assertBot(s, key, i.generation, i.ruleId, i.ruleVersion)
    ensure(q && i.status === 'needs_response', 'BOT_QUESTION_CLOSED')
    if ('answer' in input) {
      if(device && this.viewItem(i,true).question?.pcOnly)ensure(false,'REMOTE_DENIED',403)
      ensure(!q.decisionId, 'BOT_ANSWER_PENDING')
      if (q.node && q.choices.length) ensure(q.choices.includes(input.answer), 'INVALID_ANSWER', 400)
      q.decisionId = randomUUID()
      q.deadline = iso(Date.now() + 10000)
      q.device = device
      i.answer = input.answer
    } else {
      ensure(q.decisionId === input.decisionId && Date.parse(q.deadline!) > Date.now(), 'BOT_ANSWER_FINAL')
      i.question = reopenQuestion(q)
      i.answer = undefined
    }
    saveItem(s, i)
  }
  private async change(key: string, raw: unknown, mobile = false) {
    const s = this.store,
      input = toggle.parse(raw),
      r = rule(s, key),
      b = bot(s, r.botId)
    if (mobile) ensure(visibleRule(s, b, r), 'REMOTE_DENIED', 403)
    if (input.enabled) ensure(!b.paused, 'BOT_PAUSED')
    const revalidate = input.enabled ? await this.checkRule(b, r) : undefined
    return () => {
      revalidate?.()
      const live = rule(s, key),
        owner = bot(s, live.botId)
      if (mobile) ensure(visibleRule(s, owner, live), 'REMOTE_DENIED', 403)
      current(live, input.version)
      ensure(live.enabled !== input.enabled, 'STALE_BOT_VERSION')
      live.version=m8?decide<number>('toggle',{version:live.version,expected:input.version,
        before:live.enabled,after:input.enabled,rule:true,paused:owner.paused}):live.version+1
      live.enabled = input.enabled
      if (input.enabled) {
        ensure(!owner.paused, 'BOT_PAUSED')
        reset(live, Date.now())
      } else suspend(s, owner, 'BOT_RULE_PAUSED', live)
      saveRule(s, live)
    }
  }
  async mobileAction(
    action: 'reply' | 'retract' | 'toggle',
    key: string,
    raw: unknown,
    device: string,
    request: string,
    active: () => void,
    onAccepted?: () => void,
  ) {
    const s = this.store,
      ref = device + '/' + request,
      ns = 'remote-bot-command'
    const targetRule = action === 'toggle' ? s.find<Rule>(ruleKind, key) : undefined
    let ruleId = targetRule?.id
    if (action === 'toggle') ensure(targetRule && !targetRule.localOnly, 'REMOTE_DENIED', 403)
    const botId = targetRule?.botId ?? key
    const hash = hashBody([action, key, raw])
    active()
    const owner = s.find<Bot>(botKind, botId)
    ensure(owner && visible(owner), 'REMOTE_DENIED', 403)
    // Revoking and later sharing a bot can preserve item/rule versions.
    // A decision created under the old publication must stay invalid.
    const {publication: revision, ...body} = raw as Record<string,unknown>
    ensure(revision === publication(s,botId), 'REMOTE_DENIED', 403)
    if (targetRule) ensure(visibleRule(s, owner, targetRule), 'REMOTE_DENIED', 403)
    if (action !== 'toggle') {
      const itemId = id.parse((raw as { itemId?: string }).itemId)
      const entry = s.find<Item>(itemKind, itemId)
      ensure(
        entry &&
          entry.botId === botId &&
          !entry.private &&
          (!entry.ruleId || visibleRule(s, owner, s.find<Rule>(ruleKind, entry.ruleId))),
        'REMOTE_DENIED',
        403,
      )
      ruleId = entry.ruleId
    }
    const prior = s.find<{ hash: string }>(ns, ref)
    if (prior) {
      ensure(this.mobileReceipt(ref), 'REMOTE_DENIED', 403)
      ensure(prior.hash === hash, 'REQUEST_KEY_CONFLICT')
      return ok
    }
    const apply =
      action === 'toggle' ? await this.change(key, body, true) : () => this.answer(key, action, body, device)
    return s.tx(() => {
      active()
      ensure(revision === publication(s,botId), 'REMOTE_DENIED', 403)
      ensure(!s.find(ns, ref) && !s.find('remote-command', ref), 'REQUEST_KEY_CONFLICT')
      apply()
      const epoch = mobileEpoch(s,botId)
      const definition = ruleId ? rule(s,ruleId).definition : undefined
      s.save(ns, ref, { botId, ruleId, definition, hash, epoch })
      onAccepted?.()
      return ok
    })
  }

  private addItem(key: string, raw: unknown) {
    const s = this.store,
      b = bot(s, key),
      x = task.parse(raw)
    ensure(!x.askModel || (!x.ruleId && !x.question), 'INVALID_BOT_TASK', 400)
    ensure(!x.choices?.length || !!x.question, 'QUESTION_REQUIRED', 400)
    ensure(!x.guidance||(!!x.question&&x.guidance.impacts.length===(x.choices?.length??0)),'INVALID_BOT_GUIDANCE',400)
    const r = x.ruleId ? rule(s, x.ruleId) : undefined
    assertBot(s, key, b.generation, r?.id, r?.version)
    ensure(!r || (!['event', 'memory'].includes(r.config.kind) && !r.waiting), 'BOT_RULE_UNAVAILABLE')
    const i = newItem(b, {
      title: x.title,
      text: x.text,
      criteria: x.criteria,
      type: x.askModel ? 'chat' : 'task',
      pending: !!x.askModel || (!!r && !x.question),
      private: b.localOnly || !!r?.localOnly,
      ruleId: r?.id,
      ruleVersion: r?.version,
      status: x.question ? 'needs_response' : x.askModel || r ? 'running' : 'waiting',
      question: x.question ? { text: x.question, choices: x.choices ?? [],guidance:x.guidance } : undefined,
    })
    if (r) {
      if (x.question) {
        ensure(!r.logs.some((e) => e.status === 'pending' || e.status === 'queued'), 'BOT_RULE_BUSY')
        r.waiting = i.id
        saveRule(s, r)
      } else queue(s, b, r, 'manual', Date.now(), { itemId: i.id })
    }
    this.files.appendLog(key, x.title + ' · ' + x.text)
    saveItem(s, i, !i.pending && !x.question)
    return i
  }
  private previewMemory(key:string,raw:unknown) {
    const x=target.extend({filesVersion:positive,memory:botMemory.optional()}).parse(raw)
    const i=item(this.store,key,x.itemId)
    current(i,x.version)
    ensure(i.type==='memory' && i.status==='needs_response' && i.proposal && i.filesVersion,'BOT_PROPOSAL_REQUIRED')
    const compare=this.files.compareMemory(key,i.filesVersion,x.filesVersion,x.memory)
    return {...compare,digest:hashBody([key,i.id,i.version,i.filesVersion,i.proposal,
      i.conversationIds,i.proposalThroughSeq,x.filesVersion,compare.base,compare.current,x.memory])}
  }
  private finishItem(key: string, raw: unknown, accept: boolean) {
    const s = this.store,
      x = accept ? acceptMemory.parse(raw) : {...target.parse(raw),merge:undefined},
      i = item(s, key, x.itemId)
    current(i, x.version)
    ensure(
      !i.runId && !i.pending && i.status !== 'running' && !i.question?.deadline && i.status !== 'done',
      'BOT_ITEM_BUSY',
    )
    if (accept) {
      ensure(i.proposal && i.filesVersion, 'BOT_PROPOSAL_REQUIRED')
      const merge=x.merge
      if (merge) {
        const preview=this.previewMemory(key,{itemId:i.id,version:i.version,filesVersion:merge.filesVersion,memory:merge.memory})
        ensure(preview.digest===merge.digest,'BOT_FILES_STALE')
      } else ensure(i.reason!=='BOT_FILES_STALE','BOT_FILES_STALE')
      this.files.edit(key, merge?.filesVersion ?? i.filesVersion, {
        memory: merge?.memory ?? i.proposal,
        source: i.text,
        conversationIds: i.conversationIds,
        reason: merge ? 'PC 재승인 · 제안 기준 v'+i.filesVersion+' · 병합 기준 v'+merge.filesVersion+' · '+i.id :
          'PC 검토 후 기억 반영',
      })
    }
    if (i.ruleId) {
      const r = rule(s, i.ruleId)
      if (i.type==='memory' && i.proposalThroughSeq && r.config.kind==='memory')
        r.memorySeq=Math.max(r.memorySeq??0,i.proposalThroughSeq)
      if (r.waiting === i.id) r.waiting = undefined
      for (const e of r.logs)
        if (e.itemId === i.id && e.status === 'needs_response') e.status = accept ? 'success' : 'skipped'
      saveRule(s, r)
    }
    i.status = 'done'
    i.question = undefined
    i.proposal = undefined
    saveItem(s, i)
  }
  private async activate(req: FastifyRequest, key: string, body: unknown) {
    const s = this.store,
      b = bot(s, key),
      f = this.files.load(key),
      x = activate.parse(body)
    ensure(!!x.ruleId === !!x.version, 'RULE_ID_REQUIRED', 400)
    assertBot(s, key, b.generation)
    const info = await inspect(this.engine, b, f, x.config)
    return this.claim(req, 'activate', key, () => {
      assertBot(s, key, b.generation)
      current(this.files.load(key), f.version)
      current(bot(s, key), b.version)
      ensure(info.summary.consentHash === x.consentHash, 'BOT_CONSENT_CHANGED')
      const prior = x.ruleId ? rule(s, x.ruleId) : undefined
      if (prior) {
        ensure(prior.botId === key, 'BOT_RULE_MISMATCH')
        current(prior, x.version!)
        suspend(s, b, 'BOT_RULE_CHANGED', prior)
      }
      ensure(
        !rules(s, key).some(
          (r) =>
            r.id !== x.ruleId &&
            (hashBody(r.config) === hashBody(x.config) ||
              (x.config.kind === 'memory' && r.config.kind === 'memory')),
        ),
        'BOT_RULE_DUPLICATE',
      )
      const at = Date.now(),
        today = day(x.config, at)
      const r: Rule = {
        id: x.ruleId ?? randomUUID(),
        botId: key,
        config: x.config,
        name: info.summary.name,
        pin: info.pin,
        digest: info.digest,
        localOnly: info.localOnly,
        start: at,
        day: m8&&prior&&prior.day>today?prior.day:today,
        count: prior&&(m8?prior.day>=today:prior.day===today) ? prior.count : 0,
        reservedCalls:prior&&(m8?prior.day>=today:prior.day===today) ? prior.reservedCalls??0 : 0,
        nextAt: nextAt(x.config, at),
        ...(m8?{tzdb}:{}),
        enabled: true,
        version: (prior?.version ?? 0) + 1,
        definition: (prior?.definition ?? 0) + 1,
        logs: prior?.logs ?? [],
        lastRun: prior?.lastRun && s.get(prior.lastRun).state !== 'unknown' ? prior.lastRun : undefined,
        memorySeq: prior?.memorySeq,
        source: info.source,
        cursor: info.source ? iso(at) : undefined,
      }
      saveRule(s, r)
    })
  }
  private manual(key: string, raw: unknown, reuse: boolean) {
    const s = this.store,
      r = rule(s, key),
      x = reuse ? replay.parse(raw) : run.parse(raw)
    ensure(r.botId === x.botId, 'BOT_RULE_MISMATCH')
    current(r, x.version)
    const b = bot(s, x.botId)
    if ('eventId' in x) {
      const e = r.logs.find((l) => l.id === x.eventId)
      if(m8)decide('manual',{bot:x.botId,ruleBot:r.botId,version:r.version,expected:x.version,
        replay:true,event:!!e?.event,copy:!!e?.replayOf,sameDefinition:e?.definition===r.definition,status:e?.status??''})
      ensure(
        e?.event && !e.replayOf && e.definition === r.definition && !['pending', 'queued'].includes(e.status),
        'BOT_EVENT_NOT_REPLAYABLE',
      )
      queue(s, b, r, 'replay', Date.now(), { event: e.event, replayOf: e.id })
    } else {
      if(m8)decide('manual',{bot:x.botId,ruleBot:r.botId,version:r.version,expected:x.version,
        replay:false,hookOnly:r.config.eventType==='bitbucket_pr'})
      else ensure(r.config.eventType!=='bitbucket_pr','BOT_WEBHOOK_ONLY')
      queue(s, b, r, 'manual', Date.now())
    }
  }
  register(app: FastifyInstance) {
    const s = this.store
    const param = (req: FastifyRequest) => id.parse((req.params as { id: string }).id)
    const pc = (path: string, act: (key: string, input: unknown) => unknown) => {
      app.post('/api/bots/:id/' + path, async (req) =>
        this.claim(req, path, param(req), () => act(param(req), req.body)),
      )
    }
    app.get('/api/bots', async () => ({
      bots: bots(s).map((b) => this.card(b)),
      webhook: this.hooks.enabled,
    }))
    app.get('/api/bots/:id', async (req) => this.detail(bot(s, param(req))))
    // A confirmation poll must not reread the bot's files, answers or logs.
    app.get('/api/bots/:id/decision-state',async req=>{
      const b=bot(s,param(req))
      return {id:b.id,generation:b.generation,paused:b.paused,
        items:items(s,b.id).filter(i=>i.question&&i.status==='needs_response'&&
          visibleItem(s,i)&&i.generation===b.generation).map(i=>({
          id:i.id,version:i.version,decisionId:i.question?.decisionId,deadline:i.question?.deadline,
        })),
        rules:rules(s,b.id).map(r=>({id:r.id,version:r.version,enabled:r.enabled}))}
    })
    app.get('/api/bots/:id/items', async (req) => ({ items: this.detail(bot(s, param(req))).items }))
    app.get('/api/bots/:id/automations', async (req) => ({ rules: this.detail(bot(s, param(req))).rules }))
    app.post('/api/bots', async (req) => this.profile(req, 'create'))
    app.post('/api/bots/import/preview', async (req) =>
      this.files.previewImport(z.strictObject({ dir: folder }).parse(req.body).dir),
    )
    app.post('/api/bots/import', async (req) => this.profile(req, 'import'))
    app.post('/api/bots/skills/preview', async (req) => {
      const { dir, provider } = identity.pick({ dir: true, provider: true }).parse(req.body)
      const root = await projectRoot(this.engine.home, dir)
      const skills = (await skillCopies(root, provider, s)).flatMap((skill) => {
        const parsed = botSkill.safeParse(skill)
        return parsed.success ? [parsed.data] : []
      })
      return { skills }
    })
    app.post('/api/bots/:id/update', async (req) => this.profile(req, 'update', param(req)))
    app.put('/api/bots/:id', async (req) => this.profile(req, 'update', param(req)))
    for (const mode of ['pause', 'resume'])
      app.post('/api/bots/:id/' + mode, async (req) => this.state(req, param(req), mode === 'pause'))
    for (const action of ['reply', 'retract'] as const) pc(action, (k, x) => this.answer(k, action, x))
    pc('items', (k, x) => {this.addItem(k, x)})
    pc('roadmap', (k, x) => reviseRoadmap(this.store,k,x,data=>this.addItem(k,data)))
    pc('complete', (k, x) => this.finishItem(k, x, false))
    app.post('/api/bots/:id/memory/preview',async req=>this.previewMemory(param(req),req.body))
    pc('memory/accept', (k, x) => this.finishItem(k, x, true))
    pc('memory/undo', (k, raw) => {
      const x = z.strictObject({ filesVersion: positive, targetVersion: positive }).parse(raw)
      this.files.restore(k, x.filesVersion, x.targetVersion)
    })
    app.post('/api/bots/:id/files/record', async (req) => {
      const key = z
        .union([z.strictObject({ version: positive }), z.strictObject({ date: z.iso.date() })])
        .parse(req.body)
      return this.files.archived(param(req), key)
    })
    app.post('/api/bots/:id/logs/preview', async (req) => {
      const x = logReview.parse(req.body)
      return this.files.previewLog(param(req), x.date, x.version, x.targetVersion)
    })
    pc('logs/restore', (k, raw) => {
      const x = logReview.extend({ digest }).parse(raw)
      this.files.restoreLog(k, x.date, x.version, x.targetVersion, x.digest)
    })
    pc('adopt', (k, raw) => {
      const x = z.strictObject({ filesVersion: positive, digest }).parse(raw)
      this.files.adopt(k, x.filesVersion, x.digest)
      const b = bot(s, k)
      b.generation++
      b.version++
      saveBot(s, b)
      suspend(s, b, 'BOT_AUTHORITY_CHANGED')
      for (const r of rules(s, k)) {
        r.enabled = false
        r.version++
        r.reason = 'BOT_AUTHORITY_CHANGED'
        saveRule(s, r)
      }
    })
    pc('memory/project', (k, raw) => {
      const x = z
        .strictObject({
          filesVersion: positive,
          text: z.string().min(1).max(2048),
          roles: z
            .array(z.enum(['plan', 'code', 'test', 'review']))
            .min(1)
            .max(4),
          days: positive.max(365),
        })
        .parse(raw)
      const b = bot(s, k),
        f = this.files.load(k)
      current(f, x.filesVersion)
      ensure(
        !b.localOnly &&
          projectPin(b.dir) === b.project &&
          x.text.trim() &&
          f.memory.includes(x.text) &&
          !looksSecret(x.text),
        'BOT_MEMORY_SCOPE',
      )
      const id = randomUUID()
      s.save(space(b.dir), id, {
        id,
        text: x.text,
        source: '봇 ' + b.name + ' · v' + f.version,
        roles: x.roles,
        expiresAt: iso(Date.now() + x.days * 86400000),
      })
    })
    app.post('/api/bots/:id/automations/preview', async (req) => {
      const b = bot(s, param(req))
      return (await inspect(this.engine, b, this.files.load(b.id), preview.parse(req.body).config)).summary
    })
    app.post('/api/bots/:id/automations', async (req) => this.activate(req, param(req), req.body))
    app.put('/api/bot-automations/:id', async (req) => {
      const { botId, ...fields } = activate.omit({ ruleId: true }).extend({ botId: id }).parse(req.body)
      return this.activate(req, botId, { ...fields, ruleId: param(req) })
    })
    app.route({
      url: '/api/bot-automations/:id/toggle',
      method: ['POST', 'PATCH'],
      handler: async (req) => {
        const change = await this.change(param(req), req.body)
        return this.claim(req, 'toggle', param(req), change)
      },
    })
    for (const action of ['run', 'replay'])
      app.post('/api/bot-automations/:id/' + action, async (req) =>
        this.claim(req, action, param(req), () => this.manual(param(req), req.body, action === 'replay')),
      )
    let timer: NodeJS.Timeout | undefined
    let stopWake:(()=>void)|undefined
    app.addHook('onListen', async () => {
      const wake = () => {
        void this.tick().catch((err) => console.warn('bot-scheduler', errorCode(err)))
      }
      if(m8){
        stopWake=wakeAt(s,'bot',async()=>wake(),()=>this.nextWake(),err=>console.warn('bot-scheduler',errorCode(err)))
        return
      }
      timer = setInterval(wake, 1000)
      timer.unref()
      wake()
    })
    app.addHook('onClose', async () => {
      stopWake?.()
      clearInterval(timer)
      await this.close()
    })
  }
}

import { randomUUID } from 'node:crypto'
import {automationEnabled} from './native-cutover.ts'
import { join } from 'node:path'
import { hashBody } from '../shared/local.ts'
import { type Engine } from './engine.ts'
import { type Store } from './store.ts'
import { registered } from './remote-auth.ts'
import { ensure, errorCode } from './team-plan.ts'
import { BotFiles, botMemory } from './bot-files.ts'
import { BotWebhook, pollGithub, matchesGithub, type BotEvent } from './bot-events.ts'
import { decide,m8,notify,tzdb } from './rust-automation.ts'
import { day, flowFor, memoryProfile, nextAt, prepare } from './bot-plan.ts'
import { askBot, instructions } from './bot-model.ts'
import { launchCanvas } from './flow-plan.ts'
import { withLocalInference } from './provider-policy.ts'
import { collectSelection } from './workspace.ts'
import { checkSlot } from './checks.ts'
import { runCondition,registeredCondition } from './bot-conditions.ts'
import {
  bot,
  rule,
  item,
  items,
  saveRule,
  saveItem,
  ruleKind,
  itemKind,
  assertBot,
  assertRuleModels,
  newItem,
  busy,
  iso,
  type Bot,
  type Item,
  type Entry,
  reopenQuestion,
  type Rule,
} from './bot-state.ts'

export function queue(
  s: Store,
  b: Bot,
  r: Rule,
  source: string,
  at: number,
  options: { itemId?: string; event?: BotEvent; replayOf?: string; scheduledAt?: string } = {},
) {
  assertBot(s, b.id, b.generation, r.id, r.version)
  const e: Entry = {
    id: randomUUID(),
    version: r.version,
    generation: b.generation,
    definition: r.definition,
    at: iso(at),
    scheduledAt: iso(at),
    source,
    status: 'queued',
    ...options,
  }
  const live = r.logs.filter((l) => l.status === 'queued' || l.status === 'pending')
  if(m8)decide('enqueue',{logs:r.logs.map(l=>l.status)},true)
  ensure(live.length < 256, 'BOT_QUEUE_LIMIT')
  r.logs = [e, ...r.logs.filter((l, index) => index < 99 || live.includes(l))]
  saveRule(s, r)
  return e
}
export function suspend(s: Store, b: Bot, reason: string, only?: Rule) {
  for (const r of only
    ? [only]
    : s
        .keys(ruleKind)
        .map((k) => rule(s, k))
        .filter((r) => r.botId === b.id)) {
    r.waiting = undefined
    const states=m8?decide<Entry['status'][]>('suspend',{live:r.logs
      .filter(l=>['queued','pending','needs_response'].includes(l.status))
      .map(l=>({state:l.status,sent:!!l.launchKey}))}):undefined
    let index=0
    for (const e of r.logs)
      if (e.status === 'queued' || e.status === 'pending' || e.status === 'needs_response') {
        e.status = states?states[index++]:e.status === 'pending' && e.launchKey ? 'unknown' : 'skipped'
        e.reason = reason
      }
    saveRule(s, r)
  }
  for (const i of items(s, b.id)) {
    if ((only && i.ruleId !== only.id) || i.runId || i.status === 'done' || i.proposal) continue
    i.pending = false
    i.reason = reason
    i.status = 'waiting'
    i.question = undefined
    i.answer = undefined
    saveItem(s, i)
  }
}
export class BotQueue {
  engine: Engine
  store: Store
  files: BotFiles
  hooks: BotWebhook
  poll = pollGithub
  check = checkSlot
  private stop = new AbortController()
  private work = new Set<Promise<void>>()
  private running = new Set<string>()
  private owners = new Map<string,string>()
  private lastRule?:string
  protected resourceLimits() {
    const count=(value:string|undefined,fallback:number)=>!value?fallback:/^[1-4]$/.test(value)?Number(value):1
    const total=count(process.env.DAYDREAM_BOT_PARALLEL,4)
    return {total,perBot:Math.min(total,count(process.env.DAYDREAM_BOT_PER_BOT,2))}
  }
  private room(botId:string) {
    const {total,perBot}=this.resourceLimits()
    const active=[...this.owners.values()]
    for(const key of this.engine.slots.keys()) {
      const owner=this.store.get(key).input.automation?.botId
      if(owner)active.push(owner)
    }
    return active.length<total && active.filter(id=>id===botId).length<perBot
  }
  constructor(engine: Engine) {
    this.engine = engine
    const s = (this.store = engine.store)
    this.files = new BotFiles(engine)
    this.hooks = new BotWebhook(s, (event) => this.receive(event))
    // Only unclaimed work and still-retractable decisions survive a reboot.
    s.tx(() => {
      for (const id of s.keys(ruleKind)) {
        const r = rule(s, id)
        for (const e of r.logs)
          if (e.status === 'pending') {
            const linked = e.launchKey && s.receipt(e.launchKey)?.runId
            if (linked) {
              e.runId = r.lastRun = linked
              e.status = 'launched'
              if (e.itemId) {
                const i = item(s, r.botId, e.itemId)
                i.runId = linked
                i.pending = false
                saveItem(s, i)
              }
            } else {
              e.status = 'unknown'
              r.reason = e.reason = 'DELIVERY_UNKNOWN'
              r.enabled = false
              r.version++
            }
            if (!r.enabled) suspend(s, bot(s, r.botId), 'DELIVERY_UNKNOWN', r)
            else saveRule(s, r)
          }
        if (r.enabled) {
          const b = bot(s, r.botId)
          try {
            assertRuleModels(s, b, r.config)
            if(m8&&r.tzdb!==tzdb){
              if((r.config.kind==='cron'||r.config.kind==='memory')&&r.nextAt>Date.now())r.nextAt=nextAt(r.config,Date.now())
              r.tzdb=tzdb
              saveRule(s,r)
            }
          } catch (err) {
            r.enabled = false
            r.version++
            r.reason = errorCode(err)
            suspend(s, b, r.reason, r)
          }
        }
      }
      for (const id of s.keys(itemKind)) {
        const i = s.read<Item>(itemKind, id)
        if (i.status === 'running' && !i.pending && !i.runId) {
          i.status = 'waiting'
          i.reason = 'DELIVERY_UNKNOWN'
          saveItem(s, i)
        }
      }
    })
  }
  async close() {
    this.stop.abort()
    await this.hooks.close()
    await Promise.allSettled([...this.work])
  }
  private accept(r: Rule, event: BotEvent, source: string) {
    if(!automationEnabled)return false
    const s = this.store,
      b = bot(s, r.botId)
    const key = hashBody([r.id, r.definition, event.id])
    if(m8){
      const binding=r.source,at=Date.parse(event.at)
      if(!binding||!Number.isSafeInteger(at)||at<0)return false
      const project=(x:typeof binding|BotEvent)=>({repo:x.repo,bitbucket:!!x.bitbucket,
        repository:x.bitbucket?.repository??String(x.repositoryId),actor:x.bitbucket?.actor??String(x.actorId)})
      if(!decide<boolean>('event',{enabled:r.enabled,paused:b.paused,private:b.localOnly,seen:!!s.find('bot-event',key),
        source:{...project(binding),kind:r.config.eventType??'issue_comment',start:r.start},
        event:{...project(event),kind:event.eventType??'issue_comment',at}}))return false
    }
    if (
      !r.enabled ||
      b.paused ||
      b.localOnly ||
      !r.source ||
      !matchesGithub(r.source, event) ||
      (r.config.eventType ?? 'issue_comment') !== (event.eventType ?? 'issue_comment') ||
      !(Date.parse(event.at) >= r.start)
    )
      return false
    // Reject obsolete rules independently so one cannot starve another bot.
    try {
      assertRuleModels(s, b, r.config)
    } catch {
      return false
    }
    if (s.find('bot-event', key)) return false
    const entry = queue(s, b, r, source, Date.now(), { event, scheduledAt: event.at })
    s.save('bot-event', key, { id: entry.id })
    return true
  }
  receive(event: BotEvent) {
    const s = this.store
    s.tx(() => {
      for (const id of s.keys(ruleKind)) this.accept(rule(s, id), event, 'webhook')
    })
  }
  private finish(r: Rule, e: Entry, status: Entry['status'], reason?: string) {
    const s = this.store
    e.status = status
    e.reason = reason
    if(e.startedAt)e.elapsedMs=Math.max(0,Date.now()-Date.parse(e.startedAt))
    if (e.itemId && (status === 'skipped' || status === 'failed' || status === 'unknown')) {
      const i = item(s, r.botId, e.itemId)
      if (!i.runId) {
        i.status = 'waiting'
        i.pending = false
        i.reason = reason
        saveItem(s, i)
      }
      if (r.waiting === i.id) r.waiting = undefined
    }
    if (
      m8?decide<boolean>('result',{reason:reason??''},true):[
        'BOT_AUTHORITY_CHANGED',
        'BOT_BITBUCKET_SETUP',
        'BOT_CONDITION_CHANGED',
        'BOT_CONDITION_REQUIRED',
        'BOT_GH_LOGIN_OR_ACCESS',
        'BOT_GITHUB_SOURCE_CHANGED',
        'BOT_PROJECT_CHANGED',
        'BOT_FILE_CONFLICT',
        'DELIVERY_UNKNOWN',
        'PROFILE_CHANGED',
        'MEMORY_CHANGED',
        'SECRET_DETECTED',
        'LOCAL_INFERENCE_REQUIRED',
        'RESEARCH_MODEL_RESTRICTED',
        'LOCAL_ONLY_UNVERIFIED',
      ].includes(reason ?? '')
    ) {
      r.enabled = false
      r.reason = reason
      r.version++
      suspend(s, bot(s, r.botId), reason!, r)
      return
    }
    saveRule(s, r)
  }
  private confirm(i: Item, at: number) {
    const s = this.store,
      q = i.question
    if (!q?.deadline || Date.parse(q.deadline) > at || !i.answer) return
    s.tx(() => {
      const b = bot(s, i.botId)
      if (q.device && !registered(s, q.device)) {
        i.question = reopenQuestion(q)
        i.answer = undefined
        i.reason = 'DEVICE_REVOKED'
        saveItem(s, i)
        return
      }
      try {
        assertBot(s, b.id, i.generation, i.ruleId, i.ruleVersion)
      } catch (err) {
        i.status = 'waiting'
        i.reason = errorCode(err)
        i.question = undefined
        i.answer = undefined
        saveItem(s, i)
        return
      }
      i.lastDecision = q.decisionId
      i.question = undefined
      i.turns = [...(i.turns ?? []), { question: q.text, answer: i.answer! }].slice(-12)
      if (q.node) i.answers = { ...i.answers, [q.node]: i.answer! }
      if (i.ruleId) {
        const r = rule(s, i.ruleId)
        ensure(r.waiting === i.id, 'STALE_BOT_ITEM')
        for (const e of r.logs)
          if (e.itemId === i.id && e.status === 'needs_response') {
            e.status = 'success'
            e.reason = 'ANSWERED'
          }
        queue(s, b, r, 'answer', at, { itemId: i.id, event: i.event })
      }
      i.pending = true
      i.status = 'running'
      i.reason = undefined
      if (i.type === 'task' && !i.ruleId) {
        i.pending = false
        i.status = 'done'
      }
      saveItem(s, i, i.type !== 'flow' && !i.pending)
      this.files.appendLog(b.id, '답변 · ' + i.answer, at)
    })
  }
  private async chat(i: Item) {
    const s = this.store,
      b = bot(s, i.botId)
    i.pending = false
    saveItem(s, i)
    try {
      const f = this.files.load(b.id)
      const guard = () => {
        this.stop.signal.throwIfAborted()
        ensure(!this.engine.stopped, 'STOPPING')
        assertBot(s, b.id, i.generation)
        ensure(this.files.load(b.id).version === f.version, 'BOT_FILES_STALE')
      }
      const result = await askBot(
        this.engine,
        b,
        'bot-chat',
        [
          instructions(f, true),
          i.criteria && '완료 조건 · ' + i.criteria,
          '사용자 요청 · ' + i.text,
          ...(i.turns ?? []).map((t) => '확인 질문 · ' + t.question + '\n사용자 답변 · ' + t.answer),
        ]
          .filter(Boolean)
          .join('\n'),
        guard,
        this.stop.signal,
      )
      guard()
      s.tx(() => {
        i.response = result.summary
        i.answer = undefined
        i.status = result.question ? 'needs_response' : 'done'
        if (result.question) i.question = { text: result.question, choices: result.choices, guidance:result.guidance }
        this.files.appendLog(b.id, '봇 · ' + (result.question ?? result.summary))
        saveItem(s, i, true)
      })
    } catch (err) {
      const current = item(s, b.id, i.id)
      if (current.version === i.version) {
        current.status = 'waiting'
        current.reason = errorCode(err)
        saveItem(s, current)
      }
    }
  }
  private reserve(r: Rule, e:Entry, calls:number) {
    const today = day(r.config, Date.now())
    if(m8){
      const next=decide<{count:number;reservedCalls:number}>('quota',{today,day:r.day,count:r.count,
        reserved:r.reservedCalls??0,limit:r.config.dailyLimit,allowed:r.config.dailyCalls??0,calls})
      r.day=today
      r.count=next.count
      r.reservedCalls=next.reservedCalls
      e.reservedCalls=calls
      return
    }
    if (today !== r.day) {
      r.day = today
      r.count = 0
      r.reservedCalls=0
    }
    ensure(r.count < r.config.dailyLimit, 'DAILY_LIMIT')
    ensure(!r.config.dailyCalls || (r.reservedCalls??0)+calls<=r.config.dailyCalls,'BOT_DAILY_CALLS')
    r.reservedCalls=(r.reservedCalls??0)+calls
    e.reservedCalls=calls
    r.count++
  }
  private async memory(b: Bot, r: Rule, e: Entry, guard: () => void) {
    const s = this.store,
      c = r.config,
      f = this.files.load(b.id)
    const previous = r.memorySeq ?? 0
    const entries = items(s, b.id)
    if (entries.some((i) => i.type === 'memory' && i.status === 'needs_response' && i.proposal))
      return this.finish(r, e, 'skipped', 'BOT_MEMORY_REVIEW_PENDING')
    const candidates = entries
      .filter(
        (i) =>
          i.seq &&
          i.seq > previous &&
          (e.source !== 'memory' || Date.parse(i.recordedAt ?? i.createdAt) <= Date.parse(e.scheduledAt)) &&
          (b.localOnly || !i.private) &&
          !i.pending &&
          !i.question &&
          ['chat', 'task'].includes(i.type) &&
          !i.event,
      )
      .sort((a, b) => a.seq! - b.seq!)
      .slice(0, 12)
    if (!candidates.length) return this.finish(r, e, 'skipped', 'NO_NEW_CONVERSATIONS')
    const profile = await memoryProfile(this.engine, b, f, c)
    guard()
    ensure(profile.pin === r.pin, 'BOT_AUTHORITY_CHANGED')
    const from = candidates.map((i) => ({ at: i.createdAt, task: i.text, turns: i.turns, reply: i.response }))
    const instruction = JSON.stringify({ prior: f.memory, conversations: from })
    const result = await askBot(
      this.engine,
      b,
      'bot-memory',
      instruction,
      guard,
      this.stop.signal,
      profile.identity,
      () => {
        ensure(this.files.load(b.id).version === f.version, 'BOT_FILES_STALE')
        ensure(!e.launchKey, 'DELIVERY_UNKNOWN')
        this.reserve(r,e,1)
        e.launchKey = randomUUID()
        saveRule(s, r)
      },
    )
    guard()
    ensure(!result.question && (!!result.summary || !f.memory), 'BOT_INVALID_PROPOSAL')
    const memory = botMemory.parse(result.summary)
    s.tx(() => {
      const current = this.files.read(b.id)
      const conflict = current.version !== f.version || !!current.conflicts.length
      const conversationIds = candidates.map((i) => i.id)
      const source = '기억 정리 · ' + e.at + ' · ' + e.id
      const through = candidates.at(-1)!.seq!
      if (!conflict && f.memory === memory) {
        r.memorySeq = through
        this.finish(r, e, 'success', 'NO_CHANGES')
        return
      }
      if (b.mode === 'allow_bot_edit' && !conflict) {
        this.files.edit(b.id, f.version, {
          memory,
          source,
          conversationIds,
          reason: '새 대화 ' + from.length + '건 요약',
        })
        r.memorySeq = through
        this.finish(r, e, 'success')
      } else {
        const i = newItem(b, {
          type: 'memory',
          ruleId: r.id,
          private: true,
          status: 'needs_response',
          proposal: memory,
          proposalThroughSeq: through,
          conversationIds,
          filesVersion: f.version,
          title: '기억 정리 제안',
          text: source,
          criteria: 'PC에서 변경 내용 검토',
          reason: conflict ? 'BOT_FILES_STALE' : undefined,
        })
        saveItem(s, i)
        e.itemId = i.id
        this.finish(r, e, 'needs_response', i.reason)
      }
    })
  }

  private async process(r: Rule, e: Entry) {
    e.startedAt=iso()
    e.wonPerHour=r.config.wonPerHour
    const s = this.store,
      c = r.config,
      b = bot(s, r.botId)
    const guard = () => {
      ensure(!this.stop.signal.aborted && !this.engine.stopped, 'STOPPING')
      assertBot(s, r.botId, e.generation, r.id, e.version)
      // A webhook can enqueue while the provider or a test is in flight.
      const current = rule(s, r.id)
      ensure(
        current.logs.some((l) => l.id === e.id && l.status === 'pending'),
        'BOT_RULE_PAUSED',
      )
      r.logs = current.logs.map((l) => (l.id === e.id ? e : l))
    }
    try {
      guard()
      if (c.kind === 'event' && !e.event) {
        const result = await this.poll(r.source!, r.cursor!, undefined, c.eventType)
        guard()
        s.tx(() => {
          let count = 0
          for (const event of result.events) if (this.accept(r, event, 'poll')) count++
          r.cursor = result.cursor
          this.finish(r, e, count ? 'success' : 'skipped', count ? undefined : 'NO_NEW_EVENTS')
        })
        return
      }
      const today = day(c, Date.now())
      if(m8&&today<r.day)return this.finish(r,e,'skipped','CLOCK_MOVED_BACK')
      if (today !== r.day) {
        r.count = 0
        r.day = today
        r.reservedCalls=0
      }
      if (r.count >= c.dailyLimit) return this.finish(r, e, 'skipped', 'DAILY_LIMIT')
      if ((r.waiting && r.waiting !== e.itemId) || (r.lastRun && busy(s.get(r.lastRun))))
        return this.finish(r, e, 'skipped', 'BOT_RULE_BUSY')
      if (c.kind === 'memory') return await this.memory(b, r, e, guard)
      const { source, questions, graph } = flowFor(this.engine, b, c)
      if(c.dailyCalls && (r.reservedCalls??0)+graph.maxCalls>c.dailyCalls)
        return this.finish(r,e,'skipped','BOT_DAILY_CALLS')
      const { files, preview } = await collectSelection(source)
      guard()
      const digest = hashBody(preview.files)
      if (c.precheck === 'changed' && digest === r.digest) return this.finish(r, e, 'skipped', 'NO_CHANGES')
      const f = this.files.load(b.id)
      const i = e.itemId
        ? item(s, b.id, e.itemId)
        : newItem(b, {
            type: 'flow',
            private: r.localOnly,
            title: r.name,
            text: e.event?.body ?? graph.nodes.find((n) => n.kind === 'Input')?.config.goal ?? r.name,
            criteria: '워크플로우 결과 확인',
            ruleId: r.id,
            ruleVersion: r.version,
            event: e.event,
            source: e.source,
          })
      const { input, plan, pin, approvedSuite, precheck } = await prepare(this.engine, b, f, c, r.source, i, { files, preview })
      guard()
      ensure(pin === r.pin, 'BOT_AUTHORITY_CHANGED')
      ensure(plan.input.expectedHash === preview.baseHash, 'BASE_CHANGED')
      if(c.precheck==='registered'){
        ensure(precheck?.source,'BOT_CONDITION_REQUIRED')
        const proceed=await runCondition(c.condition,b.dir,precheck.fingerprint,files,digest!==r.digest,
          e.source,guard,AbortSignal.any([this.stop.signal,AbortSignal.timeout(60000)]))
        guard()
        if(!proceed)return this.finish(r,e,'skipped','BOT_CONDITION_FALSE')
      }
      if (c.precheck === 'tests' || c.precheck === 'failed_tests') {
        ensure(approvedSuite, 'PRECHECK_FAILED')
        const deadline = AbortSignal.timeout(60000)
        try {
          const cases = await this.check(
            join(this.engine.home, 'bot-check-' + randomUUID()),
            files,
            plan.input.tests,
            AbortSignal.any([deadline, this.stop.signal]),
            undefined,
            'bot-precheck',
            this.store,
            approvedSuite,
          )
          guard()
          ensure(!deadline.aborted, 'PRECHECK_TIMEOUT')
          ensure(cases?.length && cases.every((v) => v.status !== 'skipped'), 'PRECHECK_FAILED')
          const failed = cases.some((v) => v.status === 'failed')
          if (c.precheck === 'failed_tests') {
            if (!failed) return this.finish(r, e, 'skipped', 'NO_FAILED_TESTS')
          } else ensure(!failed, 'PRECHECK_FAILED')
        } catch (err) {
          ensure(!deadline.aborted && !/TIMEOUT|TIMED_OUT/.test(errorCode(err)), 'PRECHECK_TIMEOUT')
          throw err
        }
      }
      guard()
      ensure(f.version === this.files.load(b.id).version, 'BOT_FILES_STALE')
      ensure(!i.ruleVersion || i.ruleVersion === r.version, 'BOT_RULE_PAUSED')
      i.files = source.files
      const next = questions.find((n) => !i.answers?.[n.id])
      if (next) {
        s.tx(() => {
          i.status = 'needs_response'
          i.pending = false
          i.answer = undefined
          i.question = { node: next.id, text: next.config.question!, choices: next.config.choices ?? [] }
          r.waiting = e.itemId = i.id
          saveItem(s, i)
          this.finish(r, e, 'needs_response')
        })
        return
      }
      ensure(this.engine.slots.size < 4, 'ENGINE_BUSY')
      const prior=c.kind==='checkup'&&r.lastRun?s.get(r.lastRun):undefined
      plan.automation = {
        ...(c.kind==='checkup'?{checkup:true,
          previousReport:prior?.state==='report_ready' && prior.input.automation?.revision===r.version &&
            prior.summary ? hashBody(prior.summary.trim().replace(/\s+/g,' ')):undefined}:{}),
        id: r.id,
        revision: r.version,
        eventId: e.id,
        source: e.source,
        scheduledAt: e.scheduledAt,
        botId: b.id,
        generation: b.generation,
        itemId: i.id,
      }
      const key = randomUUID()
      s.tx(() => {
        if(c.precheck==='registered')ensure(precheck?.fingerprint===registeredCondition(c.condition,b.dir).fingerprint,
          'BOT_AUTHORITY_CHANGED')
        this.reserve(r,e,graph.maxCalls)
        r.waiting = undefined
        e.launchKey = key
        e.itemId = i.id
        i.status = 'running'
        i.pending = false
        saveItem(s, i)
        saveRule(s, r)
      })
      guard()
      const run = withLocalInference(() =>
        launchCanvas(this.engine, key, { ...input, planHash: plan.summary.planHash, allowSend: true }, plan),
      )
      s.tx(() => {
        i.runId = r.lastRun = e.runId = run.id
        r.digest = digest
        saveItem(s, i)
        this.finish(r, e, 'launched')
      })
    } catch (err) {
      const current = rule(s, r.id)
      const entry = current.logs.find((x) => x.id === e.id)
      if (!entry || entry.status !== 'pending') return
      const unknown = !!entry.launchKey && (c.kind === 'memory' || !!s.receipt(entry.launchKey))
      this.finish(
        current,
        entry,
        unknown ? 'unknown' : 'failed',
        unknown ? 'DELIVERY_UNKNOWN' : errorCode(err),
      )
    }
  }
  private start(key: string, job: () => Promise<void>, botId=key) {
    this.running.add(key)
    this.owners.set(key,botId)
    if(botId!==key)this.lastRule=key
    const work = job().finally(() => {
      this.work.delete(work)
      this.running.delete(key)
      this.owners.delete(key)
      if(m8)notify(this.store,'bot')
    })
    this.work.add(work)
    return work
  }
  protected nextWake(){
    const s=this.store
    if(this.engine.stopped||this.stop.signal.aborted)return
    let due=Infinity
    const retry=Date.now()+1000
    for(const key of s.keys(itemKind)){
      const i=s.read<Item>(itemKind,key)
      if(i.question?.deadline)due=Math.min(due,Date.parse(i.question.deadline))
      if(i.type==='chat'&&i.pending&&!this.running.has(i.botId))due=Math.min(due,retry)
    }
    for(const key of s.keys(ruleKind)){
      const r=rule(s,key)
      if(!r.enabled||this.running.has(key)||bot(s,r.botId).paused)continue
      if(automationEnabled&&r.config.eventType!=='bitbucket_pr')due=Math.min(due,r.nextAt)
      if(r.logs.some(l=>l.status==='queued'&&(automationEnabled||['manual','replay','answer'].includes(l.source))))due=Math.min(due,retry)
    }
    if(Number.isFinite(due))return due
  }
  async tick(at = Date.now()) {
    const s = this.store
    if (this.stop.signal.aborted || this.engine.stopped) return
    const jobs: Promise<void>[] = []
    for (const key of s.keys(itemKind)) {
      const i = s.read<Item>(itemKind, key)
      if (i.question?.deadline) {
        try {
          this.confirm(i, at)
        } catch (err) {
          // A conflicting diary file must not block other bots or cause endless retries.
          const persisted = item(s, i.botId, i.id)
          const q = persisted.question
          if (q?.deadline) {
            persisted.question = reopenQuestion(q)
            persisted.answer = undefined
            persisted.reason = errorCode(err)
            saveItem(s, persisted)
          }
          continue
        }
      }
      if (i.type === 'chat' && i.pending && !this.running.has(i.botId) && this.room(i.botId))
        jobs.push(this.start(i.botId, () => this.chat(i)))
    }
    const candidates=s.keys(ruleKind)
    const offset=this.lastRule ? candidates.indexOf(this.lastRule)+1 : 0
    for (const key of [...candidates.slice(offset),...candidates.slice(0,offset)]) {
      const r = rule(s, key),
        b = bot(s, r.botId)
      if (!r.enabled || b.paused || this.running.has(key)) continue
      if (r.lastRun && s.get(r.lastRun).state === 'unknown') {
        r.enabled = false
        r.version++
        r.reason = 'DELIVERY_UNKNOWN'
        suspend(s, b, r.reason, r)
        continue
      }
      if (automationEnabled && at >= r.nextAt && r.config.eventType!=='bitbucket_pr') {
        try {
          s.tx(() => {
            let due = r.nextAt
            if (r.config.kind === 'memory') {
              // A wake after a long sleep processes only one batch, up to
              // the most recent 03:00 slot. Newer turns belong to tomorrow.
              due = Math.max(due, nextAt(r.config, at - 72 * 3600000))
              for (let next = nextAt(r.config, due); next <= at; next = nextAt(r.config, due)) due = next
            }
            const scheduledAt = iso(due)
            r.nextAt = nextAt(r.config, at, r.nextAt)
            if (r.logs.some((l) => l.status === 'queued' && l.source === r.config.kind)) saveRule(s, r)
            else queue(s, b, r, r.config.kind, at, { scheduledAt })
          })
        } catch (err) {
          r.enabled = false
          r.version++
          r.reason = errorCode(err)
          saveRule(s, r)
          continue
        }
      }
      if (!this.room(r.botId)) continue
      const queued=r.logs.filter(l=>l.status==='queued'&&(automationEnabled||['manual','replay','answer'].includes(l.source)))
      if(!queued.length)continue
      const recent=r.lastRun?s.get(r.lastRun):undefined
      const selected=m8?decide<string|null>('take',{waiting:r.waiting??'',last:recent?.state??'idle',
        busy:!!recent&&busy(recent),logs:queued.map(l=>({id:l.id,item:l.itemId??'',event:!!l.event}))}):undefined
      const e = m8?queued.find(l=>l.id===selected):queued.at(-1)
      if (!e) continue
      // Defer distinct events while the prior run or Human decision is outstanding.
      if (!m8&&e.event && ((r.waiting && r.waiting !== e.itemId) || (r.lastRun && busy(s.get(r.lastRun))))) {
        const answer = r.logs.find((l) => l.status === 'queued' && l.itemId && l.itemId === r.waiting)
        if (!answer) continue
        answer.status = 'pending'
        saveRule(s, r)
        jobs.push(this.start(key, () => this.process(r, answer),r.botId))
        continue
      }
      e.status = 'pending'
      saveRule(s, r)
      jobs.push(this.start(key, () => this.process(r, e),r.botId))
    }
    await Promise.all(jobs)
  }
}

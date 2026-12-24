import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BotService } from '../daemon/bots.ts'
import { bot, rule, saveBot, saveRule } from '../daemon/bot-state.ts'
import { mobileFixture, model, fixed, original } from './fixtures/mobile.ts'

async function setup(t: TestContext, mode = 'ask') {
  const fx = await mobileFixture()
  t.after(fx.close)
  const { api, dir, saved, pc } = fx
  const profile = {
    name: '주문 봇',
    slug: 'orders',
    dir,
    role: '주문 금액 검토',
    provider: 'ollama',
    model,
    memory: '금액은 원 단위',
    mode,
    skills: [
      { name: '복합 주문', text: '묶음 배송을 점검합니다.', enabled: true },
      { name: '제외', text: '폐기한 설명', enabled: false },
    ],
  }
  const b = await api('bots', profile)
  const path = 'bots/' + b.id
  const detail = () => api(path)
  async function activate(config: object) {
    const existing = (await detail()).rules.map((r: { id: string }) => r.id)
    const review = await api(path + '/automations/preview', { config })
    assert.equal(review.nextSlots.length, 3)
    await api(path + '/automations', { config, consentHash: review.consentHash, allowFutureSend: true })
    return (await detail()).rules.find((r: { id: string }) => !existing.includes(r.id)) as {
      id: string
      version: number
      nextAt: string
    }
  }
  const interval = {
    kind: 'interval',
    flowId: saved.id,
    version: saved.version,
    precheck: 'always',
    minutes: 15,
    dailyLimit: 2,
  }
  const memory = { kind: 'memory', precheck: 'always', dailyLimit: 8 }
  const run = (r: { id: string; version: number }) =>
    api('bot-automations/' + r.id + '/run', { botId: b.id, version: r.version })
  const next = async (r: { id: string; version: number }) => {
    await run(r)
    await pc.bots.tick()
  }
  return { ...fx, b, profile, path, detail, activate, interval, memory, run, next }
}
test('V79 · bot creation defaults to Gemma, rejects subscription and research models, and keeps old settings readable', async (t) => {
  const { api, dir, profile, engine, path, activate, memory, store, b, pc, detail } = await setup(t)
  const created = await api('bots', { name: '기본 봇', slug: 'gemma', role: '리뷰', dir })
  assert.deepEqual(
    [created.provider, created.model, created.inferenceBlocked],
    ['ollama', 'gemma4:12b', false],
  )
  for (const provider of ['claude', 'codex', 'gemini']) {
    const rejected = await api('bots', { ...profile, slug: 'blocked', provider }, 403)
    assert.equal(rejected.error, 'LOCAL_INFERENCE_REQUIRED')
  }
  const restricted = await api(
    'bots',
    { ...profile, slug: 'restricted', model: 'qwen2.5:3b-instruct-q4_0' },
    403,
  )
  assert.equal(restricted.error, 'RESEARCH_MODEL_RESTRICTED')
  await api(path + '/update', { ...profile, provider: 'claude', version: b.version, filesVersion: 1 }, 403)
  const ruleRef = await activate(memory)
  const task = { title: 'test', text: 'hello', askModel: true }
  await api(path + '/items', task)
  const prior = bot(store, b.id)
  saveBot(store, { ...prior, shared: true, provider: 'claude', model: 'sonnet' })
  let calls = 0
  engine.model = async () => {
    calls++
    return { summary: 'unsafe', edits: [] }
  }
  await api(path + '/items', task, 403)
  await api(path + '/automations/preview', { config: memory }, 403)
  await api('bot-automations/' + ruleRef.id + '/run', { botId: b.id, version: ruleRef.version }, 403)
  assert.deepEqual(pc.bots.mobileList(), [])
  assert.throws(() => pc.bots.mobileDetail(b.id), /REMOTE_DENIED/)
  const rebooted = new BotService(engine)
  try {
    await rebooted.tick()
    assert.equal(rule(store, ruleRef.id).enabled, false)
    const legacy = await detail()
    assert.equal(legacy.inferenceBlocked, true)
    assert.equal(legacy.provider, 'claude')
    assert.equal(legacy.model, 'sonnet')
    assert.equal(legacy.memory, profile.memory)
    assert.equal(legacy.items[0].reason, 'LOCAL_INFERENCE_REQUIRED')
    assert.equal(calls, 0)
  } finally {
    await rebooted.close()
  }
})
test('V34 · bot rules guard all branches before GitHub resolution, probes, replay and mobile publication', async (t) => {
  const { api, make, path, interval, store, b, pc, activate } = await setup(t)
  const g = make('branch')
  const agents = g.nodes.filter((n) => n.kind === 'Agent')
  Object.assign(agents.at(-1)!.config, { provider: 'codex', model: '' })
  const foreign = await api('flows', { graph: g })
  const config = { ...interval, flowId: foreign.id, version: foreign.version }
  for (const change of [{}, { kind: 'event', repo: 'Example/Board' }]) {
    const error = await api(path + '/automations/preview', { config: { ...config, ...change } }, 403)
    assert.equal(error.error, 'LOCAL_INFERENCE_REQUIRED')
  }
  const { id } = await activate(interval)
  const r = rule(store, id)
  r.config = { ...r.config, flowId: foreign.id, version: foreign.version }
  saveRule(store, r)
  saveBot(store, { ...bot(store, b.id), shared: true })
  assert.deepEqual(pc.bots.mobileDetail(b.id).rules, [])
  await api('bot-automations/' + id + '/run', { botId: b.id, version: r.version }, 403)
  await pc.bots.tick(r.nextAt)
  assert.equal(rule(store, id).enabled, false)
  assert.equal(rule(store, id).reason, 'LOCAL_INFERENCE_REQUIRED')
  assert.equal(store.list().length, 0)
})
test('V79 · PC alone, stable identity, independent role, skills, memory and project pin', async (t) => {
  const { pc, api, path, profile, detail, dir, activate, interval, engine } = await setup(t)
  assert.deepEqual((await api('bots')).webhook, false)
  assert.equal(pc.remote.status().enabled, false)
  await api('bots', profile, 409)
  await api('bots', { ...profile, slug: 'unsafe', localOnly: true, shared: true }, 400)
  await api('bots', { ...profile, slug: 'internal', dir: engine.home }, 403)
  const initial = await detail()
  await api(path + '/memory/project', { filesVersion: 1, text: '원 단위', roles: ['code'], days: 7 })
  const pin = (await api('flows/memory/list', { dir })).items[0]
  assert.deepEqual(pin.roles, ['code'])
  assert.equal(pin.text, '원 단위')
  await api(path + '/memory/project', { filesVersion: 1, text: '없는 문자열', roles: ['test'], days: 1 }, 409)
  const r = await activate(interval)
  await api(path + '/update', {
    ...profile,
    slug: 'new-orders',
    name: '새 이름',
    version: 1,
    filesVersion: 1,
  })
  const b = await detail()
  assert.equal(b.folder, initial.folder)
  assert.equal(b.rules[0].enabled, true)
  await api(path + '/update', {
    ...profile,
    version: b.version,
    filesVersion: b.files.version,
    role: '역할 변경',
  })
  assert.equal((await detail()).rules[0].enabled, false)
  await api('bot-automations/' + r.id + '/toggle', { version: 2, enabled: true }, 409)
})
test('V32 · one reply claim, retract, durable 10s hold and at most one follow-up across queue restarts', async (t) => {
  const { api, pc, engine, detail, path, activate, interval, store } = await setup(t)
  const r = await activate({ ...interval, useMemory: true })
  await api(path + '/items', {
    title: '교정',
    text: '배송비 확인',
    criteria: '테스트',
    question: '진행할까요?',
    ruleId: r.id,
  })
  const current = async () => (await detail()).items[0]
  const reply = async () => {
    const i = await current()
    const body = { itemId: i.id, version: i.version, answer: '진행합니다' }
    const results = await Promise.all(
      [1, 2].map(() =>
        pc.inject({
          method: 'POST',
          url: '/api/' + path + '/reply',
          headers: { host: '127.0.0.1:8765', 'x-canvas': 'local-test', 'idempotency-key': randomUUID() },
          payload: body,
        }),
      ),
    )
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409])
    return current()
  }
  const first = await reply()
  await api(path + '/retract', {
    itemId: first.id,
    version: first.version,
    decisionId: first.question.decisionId,
  })
  await pc.bots.tick(Date.parse(first.question.deadline) + 5)
  assert.equal(store.list().length, 0)
  const second = await reply(),
    time = Date.parse(second.question.deadline)
  const restart = new BotService(engine)
  await restart.tick(time - 1)
  assert.equal(store.list().length, 0)
  await restart.tick(time)
  await restart.close()
  const again = new BotService(engine)
  await again.tick(time + 10)
  await again.close()
  assert.equal(store.list().length, 1)
  const run = store.list()[0]
  const context = Object.values(run.team!.roles)
    .map((x) => x.context)
    .join()
  for (const value of ['주문 금액 검토', '금액은 원 단위', '묶음 배송', '진행합니다'])
    assert.ok(context.includes(value))
  assert.ok(!context.includes('폐기한 설명'))
  assert.equal((await current()).runId, run.id)
  assert.equal(await readFile(join(run.input.dir, 'total.mjs'), 'utf8'), original)
})
test('V33 · sleep coalesces one interval, no changes skip, and a daily limit covers manual runs', async (t) => {
  const { pc, engine, activate, interval, dir, next, store } = await setup(t)
  const r = await activate({ ...interval, precheck: 'changed', dailyLimit: 1 })
  const wake = Date.parse(r.nextAt) + 10 * 3600000
  await pc.bots.tick(wake)
  await pc.bots.tick(wake)
  const prior = rule(store, r.id)
  assert.equal(prior.logs.length, 1)
  assert.equal(prior.logs[0].reason, 'NO_CHANGES')
  assert.ok(prior.nextAt > wake)
  await writeFile(join(dir, 'total.mjs'), fixed)
  await next(r)
  assert.equal(store.list().length, 1)
  assert.ok(!JSON.stringify(store.list()[0].team?.roles).includes('금액은 원 단위'))
  await next(r)
  assert.equal(rule(store, r.id).logs[0].reason, 'DAILY_LIMIT')
  assert.equal(engine.stopped, false)
})
test('V103 · pause racing precheck, separate rule states, restart and future-only resume', async (t) => {
  const { pc, api, path, store, activate, interval, run, detail } = await setup(t)
  const a = await activate({ ...interval, precheck: 'tests' })
  const b = await activate({ ...interval, kind: 'cron', cron: '0 8 * * 1-5', minutes: undefined })
  await api('bot-automations/' + b.id + '/toggle', { version: b.version, enabled: false })
  const entered = Promise.withResolvers<void>(),
    resolve = Promise.withResolvers<void>()
  pc.bots.check = async () => {
    entered.resolve()
    await resolve.promise
    return [{ id: 'ok', status: 'passed' }]
  }
  await run(a)
  const running = pc.bots.tick()
  await entered.promise
  await api(path + '/pause', { version: 1, cancelRuns: false })
  resolve.resolve()
  await running
  const next = await detail()
  assert.equal(next.paused, true)
  assert.equal(rule(store, a.id).logs[0].reason, 'BOT_PAUSED')
  await api('bot-automations/' + a.id + '/run', { version: a.version, botId: next.id }, 409)
  await pc.bots.tick(Date.now() + 86400000)
  assert.equal(store.list().length, 0)
  const prev = rule(store, a.id)
  prev.nextAt = 1
  saveRule(store, prev)
  await api(path + '/resume', { version: next.version })
  await pc.bots.tick()
  assert.ok(rule(store, a.id).nextAt > Date.now())
  assert.equal(rule(store, b.id).enabled, false)
  assert.equal(store.list().length, 0)
  pc.bots.check = async () => {
    throw Error('PROCESS_TIMEOUT')
  }
  await run(a)
  await pc.bots.tick()
  assert.equal(rule(store, a.id).logs[0].reason, 'PRECHECK_TIMEOUT')
  assert.equal(store.list().length, 0)
})
test('V59 · rule ID and owning bot must match, only selected rule starts, privacy of local-only workflows', async (t) => {
  const { pc, api, profile, path, b, activate, interval, run, store, make } = await setup(t)
  const other = await api('bots', { ...profile, slug: 'second', shared: true })
  const r = await activate(interval)
  const r2 = await activate({ ...interval, minutes: 30 })
  await api('bot-automations/' + r.id + '/run', { botId: other.id, version: r.version }, 409)
  await api(path + '/run', { botId: b.id }, 403)
  await pc.bots.tick()
  assert.equal(store.list().length, 0)
  await run(r2)
  await pc.bots.tick()
  assert.equal(rule(store, r.id).logs.length, 0)
  assert.equal(store.list()[0].input.automation?.id, r2.id)
  const g = make('branch')
  g.localOnly = true
  const f = await api('flows', { graph: g })
  const config = { ...interval, flowId: f.id, version: f.version }
  const url = 'bots/' + other.id + '/automations'
  const { consentHash } = await api(url + '/preview', { config })
  await api(url, { config, consentHash, allowFutureSend: true })
  const privateRule = (await api('bots/' + other.id)).rules[0]
  await api('bot-automations/' + privateRule.id + '/run', { botId: other.id, version: privateRule.version })
  await pc.bots.tick()
  assert.equal((await api('bots/' + other.id)).items.length, 1)
  assert.deepEqual(pc.bots.mobileDetail(other.id).items, [])
  assert.deepEqual(pc.bots.mobileDetail(other.id).rules, [])
})
test('P5-2 · text-only nightly review consumes new conversations once, ask approval and versioned undo', async (t) => {
  const { api, engine, pc, detail, activate, memory, path, next } = await setup(t)
  let calls = 0
  engine.model = async (req) => {
    assert.deepEqual(req.files, [])
    assert.equal(req.localOnly, true)
    assert.equal(req.task, calls === 0 ? 'bot-chat' : 'bot-memory')
    calls++
    if (calls === 1) {
      assert.match(req.instruction, /묶음 배송/)
      assert.doesNotMatch(req.instruction, /폐기한 설명/)
      return { summary: '묶음 배송 확인 완료', edits: [] }
    }
    assert.match(req.instruction, /묶음 배송 확인 완료/)
    assert.doesNotMatch(req.instruction, /주문 금액 검토/)
    return { summary: '원 단위로 묶음 배송 확인', edits: [] }
  }
  const r = await activate(memory)
  assert.equal(new Date(r.nextAt).getUTCHours(), 18)
  await next(r)
  assert.equal(calls, 0)
  await api(path + '/items', { title: '배송비', text: '한 번만 더하기', askModel: true })
  await pc.bots.tick()
  await pc.bots.tick(Date.parse(r.nextAt))
  const before = await detail()
  assert.equal(before.memory, '금액은 원 단위')
  const i = before.items.find((i: { proposal?: string }) => i.proposal)
  assert.ok(i)
  await api(path + '/memory/accept', { itemId: i.id, version: i.version })
  const after = await detail()
  assert.equal(after.memory, '원 단위로 묶음 배송 확인')
  assert.equal(after.files.history.length, 2)
  assert.deepEqual(after.files.history[0].conversationIds, [
    before.items.find((i: { response?: string }) => i.response).id,
  ])
  await next(r)
  assert.equal(calls, 2)
  await api(path + '/memory/undo', { filesVersion: 2, targetVersion: 1 })
  const restored = await detail()
  assert.equal(restored.memory, before.memory)
  assert.equal(restored.files.version, 3)
  assert.ok(restored.files.logs.length > 0)
})
test('V35 · diary snapshots are versioned, stale restores fail and long term memory is separate', async (t) => {
  const { api, pc, b, path, detail } = await setup(t)
  const files = pc.bots.files
  const at = Date.parse('2026-12-31T15:30:00Z')
  files.appendLog(b.id, 'first', at)
  files.appendLog(b.id, 'second', at + 1000)
  const review = { date: '2027-01-01', version: 2, targetVersion: 1 }
  const before = await api(path + '/logs/preview', review)
  assert.match(before.diff, /- .*second/)
  assert.match(before.text, /first/)
  assert.doesNotMatch(before.text, /second/)
  await api(path + '/logs/restore', { ...review, digest: '0'.repeat(64) }, 409)
  await api(path + '/logs/restore', { ...review, digest: before.digest })
  const restored = await detail()
  assert.equal(restored.files.logs[0].version, 3)
  assert.equal(restored.files.logs[0].text, before.text)
  assert.equal(restored.files.version, 1)
  assert.equal(restored.memory, '금액은 원 단위')
  files.appendLog(b.id, 'third', at + 2000)
  const earlier = await api(path + '/logs/preview', { ...review, version: 4, targetVersion: 3 })
  assert.equal(earlier.text, before.text)
  const op = { ...review, version: 4, targetVersion: 2 }
  const previous = await api(path + '/logs/preview', op)
  assert.match(previous.text, /second/)
  files.appendLog(b.id, 'user save', at + 3000)
  await api(path + '/logs/restore', { ...op, digest: previous.digest }, 409)
  assert.match((await detail()).files.logs[0].text, /user save/)
  // Older entries are read on demand, without sending every daily body to the PC.
  for (let n = 1; n <= 14; n++) files.appendLog(b.id, 'later', at + n * 86400000)
  const recent = (await detail()).files
  assert.equal(recent.logs.length, 14)
  assert.deepEqual(recent.earlierDates, [review.date])
  const history = path + '/files/record'
  const archived = await api(history, { date: review.date })
  assert.equal(archived.version, 5)
  assert.match(archived.text, /user save/)
  assert.equal((await api(history, { version: 1 })).memory, '금액은 원 단위')
  await api(history, { date: '../2027-01-01' }, 400)
  await api(history, { version: 70 }, 409)
})

test('V35 · memory changed before model dispatch is never sent or charged as an unknown call', async (t) => {
  const { api, pc, b, engine, activate, memory, path, run, detail } = await setup(t)
  const r = await activate(memory)
  await api(path + '/items', { title: 'request', text: 'Something new' })
  await run(r)
  let calls = 0
  engine.model = async () => {
    calls++
    return { summary: 'must not run', edits: [] }
  }
  engine.localSlots.add('ollama')
  const turn = pc.bots.tick()
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 45))
    pc.bots.files.edit(b.id, 1, { memory: 'revised', source: 'PC', reason: 'owner' })
  } finally {
    engine.localSlots.delete('ollama')
  }
  await turn
  const x = await detail()
  assert.equal(calls, 0)
  assert.equal(x.memory, 'revised')
  assert.equal(x.rules[0].today, 0)
  assert.equal(x.rules[0].logs[0].reason, 'BOT_FILES_STALE')
})

test('V35 · one pending nightly proposal at a time and a delayed batch uses its scheduled cutoff', async (t) => {
  const { api, pc, engine, activate, memory, path, detail, store, next } = await setup(t)
  const r = await activate(memory)
  let calls = 0
  engine.model = async () => ({ summary: 'proposed ' + ++calls, edits: [] })
  await api(path + '/items', { title: 'one', text: 'first' })
  const i = (await detail()).items[0]
  const start = Date.parse(r.nextAt)
  const entry = store.read<Record<string, unknown>>('bot-item', i.id)
  store.save('bot-item', i.id, { ...entry, recordedAt: new Date(start + 1).toISOString() })
  await pc.bots.tick(start + 3600000)
  assert.equal(calls, 0)
  await pc.bots.tick(start + 86400000)
  assert.equal(calls, 1)
  const proposal = (await detail()).items.find((i: { proposal?: string }) => !!i.proposal)
  await api(path + '/items', { title: 'two', text: 'second' })
  await next(r)
  assert.equal(calls, 1)
  assert.equal((await detail()).rules[0].logs[0].reason, 'BOT_MEMORY_REVIEW_PENDING')
  await api(path + '/memory/accept', { itemId: proposal.id, version: proposal.version })
  await next(r)
  assert.equal(calls, 2)
})

test('V35 · auto memory edits only MEMORY.md and preserves concurrent external changes for comparison', async (t) => {
  const { api, engine, activate, detail, path, memory, next } = await setup(t, 'allow_bot_edit')
  const r = await activate(memory)
  let count = 0
  engine.model = async () => {
    if (++count === 2) await writeFile(join((await detail()).folder, 'MEMORY.md'), '사용자 편집')
    return { summary: '요약 ' + count, edits: [] }
  }
  const add = () => api(path + '/items', { title: '배송', text: '작업 참고' })
  await add()
  await next(r)
  const b = await detail()
  assert.equal(b.memory, '요약 1')
  await add()
  await next(r)
  assert.equal((await detail()).files.external.memory, '사용자 편집')
  assert.equal(
    (await detail()).items.find((i: { proposal?: string }) => i.proposal).reason,
    'BOT_FILES_STALE',
  )
  assert.equal(await readFile(join(b.folder, 'MEMORY.md'), 'utf8'), '사용자 편집')
  assert.equal(await readFile(join(b.folder, 'SOUL.md'), 'utf8'), b.role)
})

test('Bot chat and night memory have independent tool-free output contracts and no code plan instruction', async () => {
  const { roleInput, parseRole } = await import('../daemon/role-output.ts')
  const chat = { task: 'bot-chat' as const, files: [], instruction: '도움이 필요합니다.' }
  const memory = { ...chat, task: 'bot-memory' as const }
  assert.doesNotMatch(roleInput(chat).system, /Plan the change/)
  assert.match(roleInput(memory).system, /장기 기억/)
  assert.throws(() => roleInput({ ...chat, create: ['temporary.mjs'] }), /ROLE_READ_ONLY/)
  assert.throws(() => parseRole({ kind: 'answer', text: '답변', edits: [] }, chat))
  assert.throws(() => parseRole({ summary: '새 기억', question: '?' }, memory))
  assert.equal(parseRole({ kind: 'question', text: '어느 폴더인가요?' }, chat).question, '어느 폴더인가요?')
  assert.deepEqual(parseRole({ kind: 'answer', text: '답변' }, chat).edits, [])
})
test('V32 · model follow-up gets the exact question and accepted turn and never runs on retraction', async (t) => {
  const { api, pc, engine, path, detail } = await setup(t)
  let calls = 0
  engine.model = async (req) => {
    assert.equal(req.task, 'bot-chat')
    if (++calls === 1) return { question: '세금 포함 여부를 알려 주세요.', edits: [], summary: '' }
    assert.match(req.instruction, /세금 포함 여부/)
    assert.match(req.instruction, /포함합니다/)
    return { summary: '대화 완료', edits: [] }
  }
  await api(path + '/items', { title: '세금', text: '합계를 계산해 주세요.', askModel: true })
  await pc.bots.tick()
  const first = (await detail()).items[0]
  await api(path + '/reply', { itemId: first.id, version: first.version, answer: '포함합니다' })
  const second = (await detail()).items[0]
  await api(path + '/retract', {
    itemId: first.id,
    version: second.version,
    decisionId: second.question.decisionId,
  })
  await pc.bots.tick(Date.now() + 15000)
  assert.equal(calls, 1)
  const reopened = (await detail()).items[0]
  await api(path + '/reply', { itemId: first.id, version: reopened.version, answer: '포함합니다' })
  await pc.bots.tick(Date.now() + 15000)
  await pc.bots.tick()
  assert.equal(calls, 2)
  assert.equal((await detail()).items[0].response, '대화 완료')
})
test('V103 · explicit pause can cancel only its own already-running work', async (t) => {
  const { api, path, engine, activate, interval, next, store } = await setup(t)
  const r = await activate(interval)
  const sent = Promise.withResolvers<void>()
  engine.model = async (req) => {
    sent.resolve()
    await new Promise((resolve) => req.signal.addEventListener('abort', resolve, { once: true }))
    return { summary: '취소됨', edits: [] }
  }
  await next(r)
  const [run] = store.list()
  await sent.promise
  const slot = engine.slots.get(run.id)!
  assert.equal(slot.controller.signal.aborted, false)
  await api(path + '/pause', { version: 1, cancelRuns: true })
  assert.equal(slot.controller.signal.aborted, true)
  await slot.done
  assert.equal(store.get(run.id).state, 'cancelled')
})
test('V33 · a real Node precheck blocks failed tests then permits a passing selection', async (t) => {
  const { activate, interval, next, store, dir } = await setup(t)
  const r = await activate({ ...interval, precheck: 'tests' })
  await next(r)
  const error = rule(store, r.id).logs[0].reason
  assert.equal(error, 'PRECHECK_FAILED')
  assert.equal(store.list().length, 0)
  await writeFile(join(dir, 'total.mjs'), fixed)
  await next(r)
  assert.equal(rule(store, r.id).logs[0].status, 'launched', rule(store, r.id).logs[0].reason)
  assert.equal(store.list().length, 1)
})
test('DEV-33 · failure-only precheck skips a green test and launches only after a failed test', async (t) => {
  const { activate, interval, next, store, dir } = await setup(t)
  const r = await activate({ ...interval, precheck: 'failed_tests' })
  const file = join(dir, 'total.mjs')
  const previous = await readFile(file)
  await writeFile(file, fixed)
  await next(r)
  assert.equal(rule(store, r.id).logs[0].reason, 'NO_FAILED_TESTS')
  assert.equal(store.list().length, 0)
  await writeFile(file, previous)
  await next(r)
  assert.equal(rule(store, r.id).logs[0].status, 'launched')
})
test('Checkup stays read-only and quiet until a selected file changes. Unconfirmed dispatch does not retry.', async (t) => {
  const { activate, interval, api, make, dir, detail, next, store, engine, path } = await setup(t)
  const options = { ...interval, kind: 'checkup', precheck: 'changed' }
  await api(path + '/automations/preview', { config: options }, 409)
  const saved = await api('flows', { graph: make('branch') })
  const r = await activate({ ...options, flowId: saved.id, version: saved.version })
  await next(r)
  assert.equal((await detail()).items.length, 0)
  await writeFile(join(dir, 'total.mjs'), fixed)
  await next(r)
  const before = await detail()
  assert.equal(before.items[0].question.choiceOnly, true)
  const pending = rule(store, r.id)
  pending.logs[0].status = 'pending'
  pending.logs[0].launchKey = randomUUID()
  saveRule(store, pending)
  const service = new BotService(engine)
  await service.tick(Date.now() + 2 * 86400000)
  assert.equal(store.list().length, 0)
  assert.equal(rule(store, r.id).enabled, false)
  assert.equal(rule(store, r.id).logs[0].status, 'unknown')
  await service.close()
})

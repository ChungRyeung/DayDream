import { test } from 'node:test'
import assert from 'node:assert/strict'
import { profileInput, taskInput } from '../bots.js'
import { ruleInput, ruleForm, reviewRule, rules } from '../bot-rules.js'
import * as pc from '../bot-views.js'
import * as phone from '../mobile/view.js'
import { matchesBot, permitted, payload, notificationChanges } from '../mobile/state.js'

const raw = '"><script>unsafe()</script><img onerror=alert(1)>'
const summary = { id: 'b', name: raw, slug: 'check', pending: 1, active: 0, paused: false, cursor: 's1' }
const item = {
  id: 'i',
  version: 4,
  title: raw,
  text: raw,
  criteria: raw,
  runId: 'r',
  status: 'needs_response',
  question: { text: raw, choices: [raw] },
}
const config = {
  kind: 'event',
  minutes: 60,
  repo: 'a/b',
  timeZone: 'Asia/Seoul',
  dailyLimit: 5,
  precheck: 'tests',
  flowId: 'f',
  version: 2,
  useMemory: true,
}
const rule = {
  id: 't',
  name: raw,
  enabled: true,
  version: 9,
  config,
  logs: [{ id: 'l', reason: raw, source: raw, status: raw, event: { body: raw }, replayable: true }],
}
const skill = { name: raw, source: raw, text: raw, enabled: false }
const bot = {
  ...summary,
  version: 1,
  items: [item],
  rules: [rule],
  provider: 'ollama',
  model: raw,
  mode: 'ask',
  role: raw,
  memory: raw,
  skills: [skill],
  dir: raw,
  files: {
    version: 3,
    role: raw,
    memory: raw,
    folder: raw,
    skills: [skill],
    history: [{ version: 1, at: new Date(), diff: raw, memory: raw, source: raw, reason: raw }],
    logs: [{ text: raw, date: raw }],
    drafts: [skill],
    conflicts: [raw],
    external: { role: raw, memory: raw, skills: [skill] },
  },
}
const snapshot = { bots: [summary], runs: [], flows: [], cursor: 'stream1' }
const phoneSession = { device: { id: 'device', expiresAt: new Date(Date.now() + 60000).toISOString() } }
const state = { online: true, session: phoneSession, snapshot, botId: 'b', bot }
const form = (values) => new Map(Object.entries(values))
const escaped = (html) => {
  assert.doesNotMatch(html, /<script|<img onerror/)
  assert.match(html, /&lt;script&gt;/)
}
test('Bot creation defaults to local Gemma and leaves a previous cloud account unselected', () => {
  const html = pc.profile(null, [])
  assert.match(html, /value="ollama" selected/)
  assert.match(html, /name="model"[^>]*value="gemma4:12b"/)
  assert.doesNotMatch(html, /value="(?:codex|claude|gemini)"/)
  assert.throws(
    () => profileInput(form({ provider: 'claude', model: 'sonnet' }), []),
    /LOCAL_INFERENCE_REQUIRED/,
  )
  const legacy = { ...bot, inferenceBlocked: true, provider: 'claude', model: 'sonnet' }
  const edit = pc.profile(legacy, [])
  assert.match(edit, /로컬 서버 선택/)
  assert.doesNotMatch(edit, /value="(?:claude|sonnet|gemma4:12b)"/)
  assert.doesNotMatch(pc.home(legacy), /data-bot="(reply|chat|task)"/)
  assert.doesNotMatch(rules(legacy), /data-bot="(run|replay|add-rule)"/)
})
test('PC profile keeps both revisions, limits local sharing and separates chats and task questions', () => {
  const data = form({
    name: '내 봇',
    dir: 'X:/a',
    slug: 'helper',
    provider: 'ollama',
    model: 'm',
    role: '계획',
    mode: 'ask',
    shared: 'on',
    localOnly: 'on',
    memory: 'memo',
  })
  assert.deepEqual(profileInput(data, [skill], bot), {
    version: 1,
    filesVersion: 3,
    name: '내 봇',
    dir: 'X:/a',
    slug: 'helper',
    provider: 'ollama',
    model: 'm',
    role: '계획',
    mode: 'ask',
    memory: 'memo',
    shared: false,
    localOnly: true,
    skills: [skill],
  })
  data.delete('model')
  assert.throws(() => profileInput(data, []), /MODEL_REQUIRED/)
  const task = form({
    title: '제목',
    text: '내용',
    criteria: '완료',
    choices: '예\n\n아니요',
    question: '계속?',
    ruleId: 't',
  })
  assert.deepEqual(taskInput(task, false), {
    title: '제목',
    text: '내용',
    criteria: '완료',
    choices: ['예', '아니요'],
    question: '계속?',
    ruleId: 't',
  })
  assert.deepEqual(taskInput(task, true), { title: '제목', text: '내용', criteria: '완료', askModel: true })
  task.delete('question')
  assert.throws(() => taskInput(task, false))
})
test('PC automation config drops inactive fields and pins flow versions, time zone, limits and test consent', () => {
  const mixed = form({ ...config, cron: '0 3 * * *' })
  assert.deepEqual(ruleInput(mixed), config)
  mixed.set('kind', 'memory')
  assert.deepEqual(ruleInput(mixed), {
    kind: 'memory',
    precheck: 'always',
    timeZone: 'Asia/Seoul',
    dailyLimit: 5,
    useMemory: false,
  })
  mixed.set('kind', 'checkup')
  const { repo, ...periodic } = config
  assert.deepEqual(ruleInput(mixed), { ...periodic, kind: 'checkup', precheck: 'changed' })
  mixed.set('kind', 'interval')
  assert.deepEqual(ruleInput(mixed), { ...periodic, kind: 'interval' })
  mixed.set('kind', 'cron')
  const { minutes, ...scheduled } = periodic
  assert.deepEqual(ruleInput(mixed), { ...scheduled, kind: 'cron', cron: '0 3 * * *' })
  const preview = reviewRule(bot, config, {
    name: raw,
    source: { login: raw, repo: raw },
    files: [raw],
    models: [raw],
    nextSlots: [1, 2, 3],
  })
  escaped(preview)
  assert.match(preview, /name="allowTests"/)
  assert.match(preview, /name="consent"/)
  assert.doesNotMatch(preview, /checked/)
})
test('PC escapes bot and import content, exposes pending answers and excludes starts while paused', () => {
  const p = {
    items: [{ ...skill, id: raw, kind: 'skill', duplicate: true, removed: 2 }],
    excluded: [{ source: raw, reason: raw }],
  }
  for (const html of [
    pc.sidebar([bot]),
    pc.header(bot, 'home'),
    pc.home(bot),
    pc.files(bot),
    pc.profile(bot, [raw]),
    pc.importView(p),
    pc.skillShelf([skill]),
    rules(bot),
    ruleForm(bot, [{ name: raw, id: 'f', version: 3 }], rule, false),
  ])
    escaped(html)
  assert.match(pc.home(bot), /data-bot="reply"/)
  assert.match(rules(bot), /data-bot="replay"/)
  const paused = { ...bot, paused: true }
  assert.doesNotMatch(pc.home(paused), /data-bot="(reply|chat|task)"/)
  assert.doesNotMatch(rules(paused), /data-bot="(run|replay|add-rule)"/)
  assert.match(rules(paused), /data-bot="toggle"/)
})
test('Phone exposes shared questions and existing toggles only, with no PC fields or unpublished run links', () => {
  const view = phone.bot(
    { ...bot, dir: 'secret-path', memory: 'secret-memory', role: 'secret-role' },
    snapshot,
  )
  for (const html of [
    phone.bots(snapshot),
    phone.home(snapshot),
    view,
    phone.sheet('bot-reply', null, item),
    phone.sheet('bot-toggle', null, rule),
  ])
    escaped(html)
  assert.doesNotMatch(view, /secret-|data-run=|data-act="(?:pause|approve|run|bot-edit|bot-run)"/)
  assert.match(view, /data-act="bot-toggle"/)
  assert.match(view, /data-act="bot-reply"/)
  assert.match(phone.bot(bot, { ...snapshot, runs: [{ id: 'r', state: 'running' }] }), /data-run="r"/)
  assert.doesNotMatch(
    phone.bot({ ...bot, paused: true, rules: [{ ...rule, enabled: false }] }, snapshot),
    /data-act=/,
  )
  assert.deepEqual(notificationChanges({ ...snapshot, bots: [] }, snapshot), ['waiting'])
  assert.deepEqual(notificationChanges(snapshot, snapshot), [])
})
test('Constrained workflow choices stay selectable and local-only memory remains private', () => {
  const strict = { ...item, question: { ...item.question, choiceOnly: true } }
  for (const html of [pc.home({ ...bot, items: [strict] }), phone.sheet('bot-reply', null, strict)]) {
    escaped(html)
    assert.match(html, /<select name="answer" required>/)
    assert.doesNotMatch(html, /<textarea name="answer"/)
  }
  const local = { ...bot, localOnly: true }
  assert.doesNotMatch(pc.files(local), /data-bot="project"/)
  assert.match(pc.profile(local, []), /name="localOnly" type="checkbox" checked disabled/)
  assert.match(pc.profile(local, []), /name="shared" type="checkbox"\s+disabled/)
  assert.match(ruleForm(local, [], null, false), /value="event" disabled/)
  assert.doesNotMatch(pc.task(bot, false), /value="t"/)
})
test('Daily history exposes only the previous revisions of each PC log for comparison', () => {
  const date = '2026-01-02'
  const view = (version) =>
    pc.files({ ...bot, files: { ...bot.files, logs: [{ date, version, text: raw }] } })
  assert.doesNotMatch(view(1), /data-bot="undo-log"/)
  const html = view(5)
  escaped(html)
  assert.match(html, /2026-01-02 · v5/)
  assert.match(html, /name="logVersion".*min="1" max="4"/)
  assert.match(html, /data-bot="undo-log".*data-key="2026-01-02"/)
  const archive = pc.files({
    ...bot,
    files: {
      ...bot.files,
      history: [{ ...bot.files.history[0], version: 3 }],
      earlierDates: [date],
      archivedDay: { date, version: 2, text: raw },
    },
  })
  assert.match(archive, /data-bot="read-day"/)
  assert.match(archive, /data-bot="read-version"/)
  assert.match(archive, /2026-01-02 · v2/)
  escaped(archive)
})
test('An automation review shows pinned recipients and checks while replay remains explicit', () => {
  const details = {
    roles: [
      {
        id: 'code',
        provider: 'codex',
        files: ['main.ts'],
        writePaths: ['output.ts'],
        skills: ['skill-1'],
        hooks: ['hook-1'],
        context: raw,
      },
    ],
    maxCalls: 3,
    maxParallel: 1,
    goal: raw,
    localOnly: false,
  }
  const html = reviewRule(bot, config, {
    details,
    name: raw,
    files: ['main.ts'],
    models: ['Codex'],
    nextSlots: [1, 2, 3],
  })
  escaped(html)
  for (const txt of ['main.ts', 'output.ts', 'skill-1', 'hook-1', 'name="consent"', 'name="allowTests"'])
    assert.ok(html.includes(txt))
  assert.doesNotMatch(
    rules({ ...bot, rules: [{ ...rule, logs: [{ ...rule.logs[0], replayOf: 'original' }] }] }),
    /data-bot="replay"/,
  )
})
test('Phone links action to the exact bot cursor, item, rule and delayed decision, failing closed offline', () => {
  assert.ok(matchesBot(summary, bot))
  assert.ok(permitted(state, 'bot-reply', item))
  assert.ok(permitted(state, 'bot-toggle', rule))
  assert.ok(!permitted(state, 'bot-run', rule))
  assert.ok(!permitted(state, 'bot-reply', { ...item }))
  assert.ok(!permitted(state, 'bot-retract', item))
  assert.deepEqual(payload('bot-reply', null, form({ answer: ' yes ' }), item), {
    itemId: 'i',
    version: 4,
    answer: 'yes',
  })
  assert.deepEqual(payload('bot-toggle', null, form({}), rule), { version: 9, enabled: false })
  const held = {
    ...item,
    question: { ...item.question, decisionId: 'hold', deadline: new Date(Date.now() + 60000).toISOString() },
  }
  const pending = { ...state, bot: { ...bot, items: [held] } }
  assert.ok(!permitted(pending, 'bot-reply', held))
  assert.ok(permitted(pending, 'bot-retract', held))
  held.question.deadline = new Date(0).toISOString()
  assert.equal(permitted(pending, 'bot-retract', held), false)
  assert.deepEqual(payload('bot-retract', null, form({}), held), {
    itemId: 'i',
    version: 4,
    decisionId: 'hold',
  })
  for (const values of [
    { online: false },
    { session: null },
    { pending: 'key' },
    { snapshot: { ...snapshot, bots: [] } },
    { botId: 'other' },
    { bot: { ...bot, cursor: 's2' } },
  ]) {
    assert.ok(!permitted({ ...state, ...values }, 'bot-reply', item))
    assert.ok(!permitted({ ...state, ...values }, 'bot-toggle', rule))
  }
  const disabled = { ...rule, enabled: false }
  const paused = {
    ...state,
    snapshot: { ...snapshot, bots: [{ ...summary, paused: true }] },
    bot: { ...bot, paused: true, rules: [rule, disabled] },
  }
  assert.ok(permitted(paused, 'bot-toggle', rule))
  assert.ok(!permitted(paused, 'bot-toggle', disabled))
  assert.ok(!permitted(paused, 'bot-reply', item))
})

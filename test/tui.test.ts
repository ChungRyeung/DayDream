import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { Dashboard, summary } from '../cli/tui.ts'
import type { Client } from '../cli/tui-actions.ts'
import { render, selected, type RunView } from '../cli/tui-view.ts'
import { mobileFixture, fixed, original, model } from './fixtures/mobile.ts'

async function setup(t: TestContext) {
  const f = await mobileFixture()
  t.after(f.close)
  const writes: string[] = []
  const client: Client = {
    api: (url, body) => f.api(url.slice(1), body),
    send: (url, body, journal) => {
      journal?.(randomUUID())
      writes.push(url)
      return f.api(url.slice(1), body)
    },
  }
  const board = new Dashboard(client, async () => assert.fail())
  const input = async (...keys: string[]) => {
    for (const key of keys) await board.input(key)
  }
  const show = () => render(board.s, 156, 42, false)
  const command = async (key: string, ...rest: string[]) => input('\x02', key, ...rest)
  const run = () => selected(board.s)?.run
  return { ...f, client, writes, board, input, command, show, run }
}
test('P6-1 · canvas run, test consent, hooks, reject + retract, one approval, receipt Undo against real PC routes', async (t) => {
  const { api, make, dir, store, engine, writes, board, input, show, command, run } = await setup(t)
  const g = make()
  const { planHash } = await api('flows/plan', { graph: g })
  const { id } = await api('flows/run', { graph: g, planHash, allowSend: true })
  const content = () => readFile(join(dir, 'total.mjs'), 'utf8')
  async function wait(state: string) {
    for (let i = 0; i < 300; i++) {
      if (store.get(id)?.state === state && (state === 'waiting_tool_approval' || !engine.slots.has(id)))
        break
      await pause(25)
    }
    await board.refresh(true)
    assert.equal(board.s.offline, false, board.s.message)
    assert.equal(run()?.state, state, show())
  }
  await wait('waiting_tool_approval')
  await input('d', 'y', '\x1b[200~', '\x02', 'd', 'y', '\x1b[201~')
  assert.equal(writes.length, 0)
  await command('d')
  assert.match(show(), /검사 실행/)
  await input('y')
  if (board.s.choice) await input('y')
  await wait('waiting_approval')
  await input('2')
  assert.match(show(), /total\.mjs/)
  await input('3')
  assert.match(show(), /설정만 발견한 훅/)
  await input('1')
  await command('x', 'y')
  assert.equal(run()?.state, 'reject_pending', show())
  await command('u', 'y')
  assert.equal(run()?.state, 'waiting_approval', show())
  assert.equal(await content(), original)
  await command('a')
  assert.match(show(), /승인 지문/)
  await Promise.all([board.input('y'), board.input('y')])
  assert.equal(writes.filter((u) => u.endsWith('/apply')).length, 1)
  assert.equal(await content(), fixed)
  assert.equal(run()?.state, 'applied', show())
  const receipt = run()!.receiptId!
  await command('z', 'wrong', '\r')
  assert.match(show(), /일치하지 않습니다/)
  assert.equal(await content(), fixed)
  await input('\x1b')
  await command('z', receipt.slice(-6), '\r', 'y')
  assert.equal(await content(), original, show())
  assert.equal(writes.at(-1), '/receipts/' + receipt + '/undo')
})
test('TUI reviews a stopped canvas question and launches the exact reply only after confirmation', async (t) => {
  const { engine, api, make, store, board, command, show, run, writes } = await setup(t)
  const model = engine.model!
  const reply = '배송비는 한 번만 더하세요'
  const delivered: string[] = []
  engine.model = async request => {
    if (request.instruction.includes(reply)) delivered.push(request.task || 'code')
    else if (!request.task) return { summary: '', edits: [], question: '배송비 처리는?' }
    return model(request)
  }
  const graph = make()
  const { planHash } = await api('flows/plan', { graph })
  const { id } = await api('flows/run', { graph, planHash, allowSend: true })
  const deadline = Date.now() + 25000
  while (engine.slots.has(id) && Date.now() < deadline) {
    const live = await api('runs/' + id + '/live')
    const q = live.questions?.[0]
    if (q) await api('runs/' + id + '/live', { revision: live.revision, action: 'deferRole',
      role: q.role, attempt: q.attempt, questionId: q.questionId })
    await pause(40)
  }
  await board.refresh(true)
  assert.equal(run()?.state, 'stopped', show())
  assert.match(show(), /캔버스 답변 검토/)
  run()!.team!.roles.fix.provider = 'openai-api'
  await command('e')
  assert.match(board.s.message, /PC 웹 캔버스/)
  assert.equal(board.s.draft, undefined)
  await board.refresh(true)
  await command('e', reply, '\r')
  assert.match(show(), /캔버스 답변과 부분 재실행 검토/)
  assert.match(show(), /수신자 · fix/)
  assert.match(show(), new RegExp(reply))
  assert.deepEqual(writes, [])
  assert.equal(store.get(id).state, 'stopped')
  await Promise.all([board.input('y'), board.input('y')])
  assert.deepEqual(writes, ['/flows/run'])
  assert.equal(store.get(id).state, 'superseded')
  assert.equal(run()?.parentId, id, show())
  while (!delivered.length && Date.now() < deadline) await pause(40)
  assert.deepEqual(delivered, ['code'])
})
test('P6-1 · answer, retract and toggle the exact bot rule through the PC API', async (t) => {
  const { dir, api, client, writes, board, show, command, input } = await setup(t)
  const b = await api('bots', {
    name: '배달 봇',
    slug: 'delivery',
    dir,
    role: '배달 점검',
    provider: 'ollama',
    model,
  })
  const path = 'bots/' + b.id
  const config = { kind: 'memory', precheck: 'always', dailyLimit: 1 }
  const { consentHash } = await api(path + '/automations/preview', { config })
  await api(path + '/automations', { config, consentHash, allowFutureSend: true })
  await api(path + '/items', { title: '배송비', text: '배송비가 맞나요?', question: '계속할까요?' })
  await board.refresh(true)
  assert.equal(board.s.offline, false, show())
  assert.match(show(), /계속할까요/)
  assert.equal((await summary(client)).botQuestions, 1)
  await command('e', '확인했습니다', '\r')
  assert.match(show(), /확인했습니다/)
  assert.equal(writes.length, 0)
  await input('y')
  assert.equal((await api(path)).items[0].answer, '확인했습니다', show())
  await command('u', 'y')
  assert.equal((await api(path)).items[0].question.decisionId, undefined, show())
  await input('\x1b[C')
  await command('t', 'y')
  assert.equal((await api(path)).rules[0].enabled, false, show())
  await command('t', 'y')
  assert.equal((await api(path)).rules[0].enabled, true, show())
})
test('V36 · 144/145 is visible and failed candidates stay locked, including keyboard input', async (t) => {
  const { dir, board, writes, command, show } = await setup(t)
  const candidate = Array.from({ length: 145 }, (_, i) => ({ id: 't' + i, status: i ? 'passed' : 'failed' }))
  const bad = { status: 'failed', candidate, regressions: ['t0'] }
  const good = {
    status: 'failed',
    reason: 'REMAINING_FAILURE',
    base: candidate.slice(0, 143),
    candidate,
    regressions: [],
  }
  const id = randomUUID()
  const run = {
    id,
    input: { dir, goal: '결과 비교', recipe: 'best-of-n', files: ['total.mjs'], tests: ['total.test.mjs'] },
    state: 'waiting_selection',
    stateVersion: 5,
    team: {
      roles: {},
      reviews: [],
      usage: { unknown: 0 },
      candidates: [
        { id: 'B', check: good, state: 'passed', groups: [{ paths: ['total.test.mjs'] }] },
        { id: 'A', check: bad, state: 'failed' },
      ],
    },
    check: bad,
    allowedActions: ['prepare'],
  } as unknown as RunView
  board.s.rows = [{ id, dir, name: '비교', run }]
  board.s.id = id
  assert.match(show(), /144\/145/)
  assert.match(show(), /기존 실패 1/)
  assert.match(show(), /기존 테스트 수정 1/)
  assert.match(show(), /잠금/)
  assert.doesNotMatch(show(), /4\/4/)
  const pc = '../web/views.js',
    mobile = '../web/mobile/view.js'
  const web = (await import(pc)).focus({ run, mode: 0 })
  const phone = (await import(mobile)).detail({ ...run, candidates: run.team!.candidates })
  assert.match(web, /144 \/ 145/)
  assert.match(web, /data-act="prepare" data-role="B"/)
  assert.doesNotMatch(web, /data-act="prepare" data-role="A"/)
  assert.match(phone, /144\/145/)
  assert.match(phone, /data-act="prepare" data-index="0"/)
  assert.doesNotMatch(phone, /data-act="prepare" data-index="1"/)
  await command('b')
  assert.match(show(), /후보 B/)
  await board.input('\x1b')
  run.team!.candidates.pop()
  await board.input('\x02b')
  assert.match(show(), /후보 B/)
  await board.input('\x1b')
  assert.match(show(), /b 후보 검토/)
  await command('a', 'y')
  assert.deepEqual(writes, [])
})

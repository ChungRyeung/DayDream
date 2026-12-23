import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { runCli } from '../cli/main.ts'
import { executeBot } from '../cli/bot.ts'

function fixture(t: TestContext) {
  const bot = {
    id: randomUUID(),
    name: '검토',
    slug: 'review',
    version: 4,
    paused: false,
    pending: 3,
    active: 1,
  }
  const other = { ...bot, id: randomUUID(), slug: 'other' }
  const original = {
    id: randomUUID(),
    at: new Date().toISOString(),
    event: {
      id: 'github:15:issue_comment:42',
      url: 'https://github.com/Acme/Board/issues/4#issuecomment-42',
    },
  }
  const rule = { id: randomUUID(), name: '내 이벤트', botId: bot.id, version: 6, logs: [original] }
  const sibling = { ...rule, id: randomUUID(), version: 2, logs: [] }
  const detail = { ...bot, rules: [sibling, rule], items: [{ question: { text: '진행할까요?' } }] }
  const entries: [string, object][] = []
  const reads: string[] = []
  const output: unknown[] = []
  t.mock.method(console, 'log', (value: string) => output.push(JSON.parse(value)))
  const getClient = async () => ({
    api: async <T>(path: string, body?: object) => {
      assert.equal(body, undefined)
      reads.push(path)
      if (path === '/bots') return { bots: [bot, other] } as T
      if (path === '/bots/' + bot.id) return detail as T
      if (path === '/bots/' + other.id) return { ...other, rules: [] } as T
      throw Error('Unexpected path ' + path)
    },
    send: async <T>(path: string, body: object) => {
      entries.push([path, body])
      return { ok: true } as T
    },
  })
  async function ac(...args: string[]) {
    const before = output.length
    await runCli(['bot', ...args, '--json'], getClient)
    assert.equal(output.length, before + 1)
    return output.at(-1)
  }
  return { ac, bot, other, rule, sibling, original, detail, entries, reads, getClient }
}

test('bot ls and show return waiting counts, questions and per-bot rules by exact ID or slug', async (t) => {
  const { ac, bot, other, detail, entries } = fixture(t)
  assert.deepEqual(await ac('ls'), { bots: [bot, other] })
  assert.deepEqual(await ac('show', bot.slug), detail)
  assert.deepEqual(await ac('show', bot.id), detail)
  await assert.rejects(ac('show', 'rev'), /BOT_NOT_FOUND/)
  assert.deepEqual(entries, [])
})

test('V59 · bot auto requires one matching rule, rejects other flags and journals only the selected action', async (t) => {
  const { ac, bot, other, rule, sibling, entries, reads, getClient } = fixture(t)
  for (const args of [
    ['auto', bot.slug, 'run'],
    ['auto', bot.slug, rule.id, 'run', sibling.id],
    ['auto', bot.slug, rule.id, 'run', '--send'],
    ['auto', bot.slug, rule.id, 'pause', '--cancel-runs'],
    ['auto', bot.slug, rule.id, 'replay'],
    ['auto', bot.slug, '../api', 'run'],
    ['state', bot.slug, 'resume', '--cancel-runs'],
    ['state', bot.slug, 'pause', '--confirm', '0'.repeat(64)],
    ['show', bot.slug, '--preview'],
  ])
    await assert.rejects(ac(...args), /INVALID_COMMAND/)
  await assert.rejects(runCli(['ls', '--cancel-runs'], getClient), /INVALID_COMMAND/)
  assert.deepEqual(reads, [])
  await assert.rejects(ac('auto', other.id, rule.id, 'run'), /BOT_RULE_NOT_FOUND/)
  await assert.rejects(ac('auto', bot.id, randomUUID(), 'run'), /BOT_RULE_NOT_FOUND/)
  assert.deepEqual(entries, [])
  assert.deepEqual(await ac('auto', bot.slug, rule.id, 'run'), { ok: true })
  await ac('auto', bot.id, sibling.id, 'pause')
  await ac('auto', bot.slug, sibling.id, 'resume')
  assert.deepEqual(entries, [
    ['/bot-automations/' + rule.id + '/run', { botId: bot.id, version: rule.version }],
    ['/bot-automations/' + sibling.id + '/toggle', { version: sibling.version, enabled: false }],
    ['/bot-automations/' + sibling.id + '/toggle', { version: sibling.version, enabled: true }],
  ])
})

test('V103 · pause defaults to preserving active runs and cancellation requires separate, current approval', async (t) => {
  const { ac, bot, entries, getClient } = fixture(t)
  const state = ['state', bot.slug, 'pause']
  await executeBot('state', [bot.slug, 'pause'], { 'cancel-runs': true }, getClient, {
    print: () => assert.fail('declined'),
    confirm: async () => false,
  })
  const { confirm } = (await ac(...state, '--cancel-runs', '--preview')) as { confirm: string }
  assert.match(confirm, /^[a-f0-9]{64}$/)
  bot.active++
  await assert.rejects(ac(...state, '--cancel-runs', '--confirm', confirm), /STALE_CONFIRMATION/)
  assert.deepEqual(entries, [])
  bot.active--
  await ac(...state, '--cancel-runs', '--confirm', confirm)
  await ac(...state)
  await ac('state', bot.id, 'resume')
  assert.deepEqual(entries, [
    ['/bots/' + bot.id + '/pause', { version: bot.version, cancelRuns: true }],
    ['/bots/' + bot.id + '/pause', { version: bot.version, cancelRuns: false }],
    ['/bots/' + bot.id + '/resume', { version: bot.version }],
  ])
})

test('V34 · replay binds the explicit original log, bot and rule version to a separate confirmation', async (t) => {
  const { ac, bot, rule, sibling, original, entries } = fixture(t)
  const command = ['auto', bot.id, rule.id, 'replay', original.id]
  const preview = (await ac(...command, '--preview')) as { original: string; confirm: string }
  assert.equal(preview.original, original.id)
  await assert.rejects(
    ac('auto', bot.id, sibling.id, 'replay', original.id, '--preview'),
    /BOT_EVENT_NOT_FOUND/,
  )
  rule.version++
  await assert.rejects(ac(...command, '--confirm', preview.confirm), /STALE_CONFIRMATION/)
  assert.deepEqual(entries, [])
  rule.version--
  await ac(...command, '--confirm', preview.confirm)
  assert.deepEqual(entries, [
    [
      '/bot-automations/' + rule.id + '/replay',
      { botId: bot.id, version: rule.version, eventId: original.id, confirmed: true },
    ],
  ])
})

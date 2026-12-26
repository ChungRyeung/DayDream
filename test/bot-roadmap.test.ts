import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mobileFixture, model } from './fixtures/mobile.ts'

test('PC roadmap preserves ordering across reads, checks revisions and only queues a local task on dispatch', async (t) => {
  const f = await mobileFixture()
  t.after(f.close)
  const { api, dir } = f
  const { id } = await api('bots', {
    name: 'Order review',
    slug: 'orders',
    dir,
    provider: 'ollama',
    model,
    role: 'Review only',
  })
  const path = 'bots/' + id
  const b = await api(path)
  const plan = async (revision: number, action: string, data: object = {}, status = 200) =>
    api(path + '/roadmap', { revision, generation: b.generation, action, ...data }, status)
  await plan(0, 'new', {
    title: 'Order correctness',
    criteria: 'Only charge shipping once',
    due: '2027-01-15',
  })
  const goal = (await api(path)).roadmap.goals[0].id
  await plan(1, 'add', { goal, title: 'Check delivery' })
  await plan(2, 'add', { goal, title: 'Verify input' })
  const before = await api(path)
  assert.equal(before.items.length, 0)
  const step = before.roadmap.goals[0].steps[1].id
  await plan(3, 'dispatch', { goal, step }, 400)
  await plan(3, 'up', { goal, step })
  await plan(3, 'dispatch', { goal, step }, 409)
  assert.equal((await api(path)).items.length, 0)
  await plan(4, 'dispatch', { goal, step })
  await plan(5, 'dispatch', { goal, step }, 409)
  const after = await api(path)
  assert.equal(after.items.length, 1)
  assert.equal(after.items[0].title, 'Verify input')
  assert.equal(after.roadmap.goals[0].steps[0].sent, after.items[0].id)
  await plan(5, 'archive', { goal })
  await plan(6, 'add', { goal, title: 'Skipped' }, 400)
  assert.equal((await api(path)).roadmap.goals[0].archived, true)
  await plan(6, 'restore', { goal })
  await plan(7, 'assign', { goal, step }, 409)
  await api(path + '/pause', { version: (await api(path)).version, cancelRuns: false })
  await api(path + '/resume', { version: (await api(path)).version })
  const resumed = await api(path)
  const generation = resumed.generation
  const waiting = resumed.roadmap.goals[0].steps[1].id
  await plan(7, 'dispatch', { goal, step: waiting, generation }, 409)
  await plan(7, 'reconfirm', { goal, generation })
  await plan(8, 'assign', { goal, step: waiting, generation })
  assert.equal((await api(path)).items.length, 1)
})

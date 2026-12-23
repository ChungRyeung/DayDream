import { registerHooks } from 'node:module'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
const edition = process.env.AC_EDITION
const core = edition === 'core'
const canvas = !['core', 'focus'].includes(edition!)
const addons = edition === 'desktop' || edition === 'full'
const mobile = edition === 'full'
const blocked = new Set([
  'qrcode',
  ...(!addons ? ['./bots.ts', './skills.ts'] : []),
  ...(!mobile ? ['./remote.ts'] : []),
])
const unavailable: string[] = []
registerHooks({
  resolve(specifier, context, next) {
    if (blocked.has(specifier)) {
      unavailable.push(specifier)
      throw Error('UNEXPECTED_OPTIONAL_DEPENDENCY')
    }
    return next(specifier, context)
  },
})
const { Engine } = await import('../../daemon/engine.ts')
const { Store } = await import('../../daemon/store.ts')
const { createServer } = await import('../../daemon/server.ts')
const root = await mkdtemp(join(import.meta.dirname, 'ac-edition-'))
const [dir, home, registry] = ['project', 'home', 'locks'].map((name) => join(root, name))
for (const d of [dir, home, registry]) await mkdir(d)
const file = join(dir, 'total.mjs')
await writeFile(file, 'export const total = 3\n')
await writeFile(
  join(dir, 'total.test.mjs'),
  "import {total} from './total.mjs'\nimport test from 'node:test'\ntest('total',()=>{if(total!==4)throw Error()})\n",
)
const store = new Store(home)
const engine = new Engine(
  store,
  home,
  async (req) =>
    req.task
      ? { summary: 'Plan', edits: [] }
      : { summary: 'Fixed', edits: [{ path: 'total.mjs', content: 'export const total = 4\n' }] },
  registry,
)
const pc = createServer(engine, 'fixture', () => {})
const call = async (url: string, payload?: object, expected = 200) => {
  const response = await pc.inject({
    method: payload ? 'POST' : 'GET',
    headers: { host: '127.0.0.1:8765', 'x-canvas': 'fixture', 'idempotency-key': randomUUID() },
    url: '/api/' + url,
    payload,
  })
  assert.equal(response.statusCode, expected, url + ' ' + response.json().error)
  return response.json()
}
try {
  const health = await call('health')
  assert.equal(health.edition, edition)
  assert.equal(health.features.includes('mobile_remote'), mobile)
  assert.equal(health.features.includes('openai_direct'), false)
  assert.equal(health.isolation.worktree, false)
  assert.equal(pc.hasRoute({ method: 'POST', url: '/api/skills/confirm' }), addons)
  await call('bots', undefined, addons ? 200 : 404)
  await call('remote', undefined, mobile ? 200 : 404)
  await call('flows', undefined, canvas ? 200 : 404)
  await call('ui', {}, core ? 403 : 200)
  if (!addons) await call('skills/preview', {}, 403)
  if (!canvas) await call('flows/run', {}, 403)
  const sel = { dir, files: ['total.mjs'], tests: ['total.test.mjs'], base: 'current' }
  const { baseHash } = await call('preview', sel)
  const single = {
    ...sel,
    expectedHash: baseHash,
    goal: 'Return four',
    recipe: 'single',
    scope: 'applicable',
    allowSend: true,
  }
  const mixed = {
    ...single,
    recipe: 'plan-and-code',
    team: { roles: { plan: { provider: 'ollama', model: 'local' }, code: { provider: 'codex' } } },
  }
  await call('plan', mixed, core ? 403 : 200)
  const body = core ? single : mixed
  const plan = await call('plan', body)
  const { id } = await call('runs', { ...body, planHash: plan.planHash ?? plan.context.planHash })
  const deadline = Date.now() + 35000
  while (Date.now() < deadline) {
    const r = store.get(id)
    if (r.state === 'waiting_approval') break
    if (r.state === 'waiting_tool_approval' && r.tool) {
      assert.ok(!r.tool.sensitive)
      await call('tool-requests/' + r.tool.id + '/decision', {
        stateVersion: r.stateVersion,
        fingerprint: r.tool.fingerprint,
        decision: 'allow_once',
      })
    } else assert.ok(['running', 'preparing', 'queued'].includes(r.state), r.reason ?? r.state)
    await delay(20)
  }
  const r = store.get(id)
  assert.equal(r.state, 'waiting_approval', r.reason)
  await call('runs/' + id + '/apply', {
    stateVersion: r.stateVersion,
    generation: r.review!.generation,
    reviewHash: r.review!.reviewHash,
    postTest: true,
  })
  assert.equal(await readFile(file, 'utf8'), 'export const total = 4\n')
  const receipt = await call('receipts/' + store.get(id).receiptId)
  await call('receipts/' + receipt.id + '/undo', { version: receipt.version })
  assert.equal(await readFile(file, 'utf8'), 'export const total = 3\n')
  assert.deepEqual(unavailable, [])
  console.log(JSON.stringify({ edition, recipe: body.recipe, applied: true, restored: true, isolated: true }))
} finally {
  await engine.stop()
  await pc.close()
  engine.close()
  store.close()
  await rm(root, { recursive: true, force: true })
}

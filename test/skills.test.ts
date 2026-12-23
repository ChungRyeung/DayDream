import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'
import { mkdir, writeFile, readFile, rename } from 'node:fs/promises'
import { mobileFixture, model } from './fixtures/mobile.ts'
import { resolveResources, scanResources } from '../daemon/resources.ts'
import { skillScope, skillHistory } from '../daemon/skills-catalog.ts'
import { Problem } from '../shared/contracts.ts'

const name = 'ac-order-example'
const definition = (v: string) =>
  '---\nname: ' +
  name +
  '\ndescription: 가격 검토\nversion: ' +
  v +
  '\n' +
  (v === '2' ? 'allowed-tools: Read\npermissions: inspect\nmcp: pricing\n' : '') +
  '---\nReview ' +
  v +
  ' [rules](references/guide.md) `scripts/info.js`'
const links = [
  { provider: 'ollama', instruction: 'Only for Ollama' },
  { provider: 'codex', instruction: 'Only for Codex' },
]
async function fixture(t: TestContext) {
  const fx = await mobileFixture()
  const { dir, api, pc, store } = fx
  const base = dirname(dir)
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const prior = process.env[key]
  process.env[key] = join(base, 'user')
  await mkdir(process.env[key]!)
  t.after(async () => {
    if (prior === undefined) delete process.env[key]
    else process.env[key] = prior
    await fx.close()
  })
  const source = join(base, 'source')
  const put = async (root: string, v = '1') => {
    await mkdir(join(root, 'references'), { recursive: true })
    await mkdir(join(root, 'scripts'), { recursive: true })
    await writeFile(join(root, 'SKILL.md'), definition(v))
    await writeFile(join(root, 'references/guide.md'), 'Read-only guide ' + v)
    await writeFile(join(root, 'scripts/info.js'), 'never include my contents in prompts')
  }
  await put(source)
  const scan = () => api('skills/scan', { dir })
  const action = { dir, source, links, action: 'install' }
  const preview = (change: object = action, status = 200) => api('skills/preview', change, status)
  const apply = async (change: object = action, acceptConflict = false) => {
    const { consentHash } = await preview(change)
    return api('skills/confirm', { change, consentHash, confirmed: true, acceptConflict })
  }
  const confirm = (change: object, consentHash: string, k = randomUUID()) =>
    pc.inject({
      method: 'POST',
      url: '/api/skills/confirm',
      headers: { host: '127.0.0.1:8765', 'x-canvas': 'local-test', 'idempotency-key': k },
      payload: { change, consentHash, confirmed: true },
    })
  const resolve = (id: string, provider = 'ollama') => resolveResources(dir, provider, [id], [], store)
  return { ...fx, source, put, scan, action, apply, preview, confirm, resolve }
}

test('V37 · explicit links deliver shared text and only the selected overlay with immutable references', async (t) => {
  const { dir, source, apply, resolve, put, scan, api, store } = await fixture(t)
  const { id, revision } = await apply()
  const original = await resolve(id)
  assert.match(original.instructions, /Only for Ollama/)
  assert.match(original.instructions, /Read-only guide 1/)
  assert.doesNotMatch(original.instructions, /Only for Codex|never include/)
  assert.match((await resolve(id, 'codex')).instructions, /Only for Codex/)
  await assert.rejects(resolve(id, 'claude'), /SKILL_UNAVAILABLE/)
  const copies = await api('bots/skills/preview', { dir, provider: 'ollama' })
  assert.equal(copies.skills[0].enabled, false)
  assert.match(copies.skills[0].text, /Read-only guide 1/)
  await put(source, '2')
  assert.equal((await scan()).managed[0].observation, 'changed')
  assert.deepEqual(await resolve(id), original)
  const current = await apply({ dir, id, revision, action: 'update', links })
  assert.equal(current.revision, 2)
  assert.match((await resolve(id)).instructions, /Read-only guide 2/)
  assert.notEqual((await resolve(id)).fingerprint, original.fingerprint)
  assert.equal((await scanResources(dir, 'ollama', store)).skills[0].scope, 'managed')
  await apply({ dir, id, revision: 2, action: 'disconnect', provider: 'ollama' })
  await assert.rejects(resolve(id), /SKILL_UNAVAILABLE/)
  assert.match((await resolve(id, 'codex')).instructions, /Read-only guide 2/)
  await apply({ dir, id, revision: 3, action: 'remove' })
  await assert.rejects(resolve(id, 'codex'), /SKILL_NOT_FOUND/)
  assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), definition('2'))
  await rename(source, source + '-offline')
  await apply({ dir, id, revision: 4, action: 'restore', target: 1 })
  const restored = await resolve(id)
  assert.equal(restored.instructions, original.instructions)
  assert.notEqual(restored.fingerprint, original.fingerprint)
  assert.equal((await scan()).managed[0].observation, 'unavailable')
})

test('V37 · preserve tool patterns, refuse a truncated permission review and prevent ID fallback', async (t) => {
  const { source, apply, dir, resolve, put, preview } = await fixture(t)
  const skill = join(source, 'SKILL.md')
  const header = (value: string) => definition('2').replace('allowed-tools: Read', 'allowed-tools: ' + value)
  await writeFile(skill, header('Read, Bash(git status:*)'))
  assert.deepEqual((await preview()).proposed.info.tools, ['Read', 'Bash(git status:*)'])
  const { id, revision } = await apply()
  await apply({ action: 'remove', dir, id, revision })
  const alias = join(dir, '.agents', 'skills', 'substitute')
  await put(alias)
  await writeFile(join(alias, 'SKILL.md'), definition('1').replace(name, id))
  await assert.rejects(resolve(id), /SKILL_NOT_FOUND/)
  const outside = join(dirname(dir), 'large')
  await put(outside)
  await writeFile(join(outside, 'SKILL.md'), header(Array(33).fill('Read').join(', ')))
  await preview({ action: 'install', dir, source: outside, links }, 409)
})

test('V37 · interrupted transaction preserves prior revision, old consent fails after source change, confirm is idempotent', async (t) => {
  const { dir, source, apply, put, preview, confirm, resolve, store, scan } = await fixture(t)
  const { id, revision } = await apply()
  const before = await resolve(id)
  const change = { dir, id, revision, action: 'update', links }
  const stale = await preview(change)
  await put(source, '2')
  assert.equal((await confirm(change, stale.consentHash)).statusCode, 409)
  const review = await preview(change)
  assert.deepEqual(review.added, ['도구 · Read', '권한 · inspect', 'MCP · pricing'])
  assert.equal(review.restorePoint, 1)
  const save = store.save.bind(store)
  const scope = skillScope(dir)
  store.save = (kind, key, value) => {
    if (kind === scope) throw new Problem(503, 'TEST_INTERRUPTED')
    save(kind, key, value)
  }
  const result = await confirm(change, review.consentHash)
  store.save = save
  assert.equal(result.statusCode, 503)
  assert.equal(store.find(skillHistory(scope, id), '2'), undefined)
  assert.deepEqual(await resolve(id), before)
  assert.equal((await scan()).managed[0].revision, 1)
  const k = randomUUID()
  const first = await confirm(change, review.consentHash, k)
  assert.equal(first.statusCode, 200)
  assert.equal((await confirm(change, review.consentHash, k)).body, first.body)
  assert.equal((await confirm(change, review.consentHash)).statusCode, 409)
  assert.equal((await scan()).managed[0].revision, 2)
})

test('V37 · duplicate names use exact ID, native linking and removal do not overwrite CLI definitions', async (t) => {
  const { dir, api, action, apply, put, preview, confirm, resolve, scan } = await fixture(t)
  const native = join(dir, '.agents/skills/test')
  await put(native, '2')
  const input = await preview()
  assert.equal(input.conflicts.length, 1)
  assert.equal((await confirm(action, input.consentHash)).statusCode, 409)
  const { id } = await apply(action, true)
  await assert.rejects(resolve(name), /AMBIGUOUS/)
  assert.equal((await resolve(id)).skills[0].version, '1')
  const [raw] = (await scan()).available
  const change = { dir, sourceId: raw.id, action: 'install', links }
  const { consentHash } = await preview(change)
  const result = await api('skills/' + raw.id + '/link', {
    change,
    consentHash,
    confirmed: true,
    acceptConflict: true,
  })
  assert.equal(raw.id, result.id)
  await put(native, '3')
  assert.equal((await resolve(raw.id)).skills[0].version, '2')
  await apply({ dir, id: raw.id, revision: 1, action: 'remove' })
  await assert.rejects(resolve(raw.id), /NOT_FOUND/)
  assert.equal(await readFile(join(native, 'SKILL.md'), 'utf8'), definition('3'))
})

test('V37 · scheduled canvas skills are pinned mid-turn. Follow-up cannot send changed text.', async (t) => {
  const { dir, source, make, api, engine, apply, preview, put, store, pc } = await fixture(t)
  const installed = await apply()
  const graph = make()
  const agents = graph.nodes.filter((n) => n.kind === 'Agent')
  for (const a of agents) a.config.skills = [installed.id]
  const flow = await api('flows', { graph })
  const bot = await api('bots', { name: '봇', dir, slug: 'test', role: '검토', provider: 'ollama', model })
  const path = 'bots/' + bot.id + '/automations'
  const config = {
    flowId: flow.id,
    version: flow.version,
    dailyLimit: 3,
    kind: 'interval',
    minutes: 15,
    precheck: 'always',
  }
  const { consentHash } = await api(path + '/preview', { config })
  await api(path, { config, consentHash, allowFutureSend: true })
  const [r] = (await api(path)).rules
  const entering = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  const calls: string[] = []
  engine.model = async (req) => {
    calls.push(req.instruction)
    entering.resolve()
    await release.promise
    return { summary: 'plan complete', edits: [] }
  }
  await api('bot-automations/' + r.id + '/run', { botId: bot.id, version: r.version })
  await pc.bots.tick()
  const [run] = store.list(),
    slot = engine.slots.get(run.id)!
  await entering.promise
  const pins = () => Object.values(store.get(run.id).team!.roles).map((r) => r.resourceHash)
  const initial = pins()
  try {
    await put(source, '2')
    const change = { dir, id: installed.id, revision: 1, action: 'update', links }
    const p = await preview(change)
    for (const kind of ['실행', '흐름', '봇 자동화'])
      assert.ok(
        p.impact.some((i: { kind: string }) => i.kind === kind),
        kind,
      )
    await apply(change)
    assert.deepEqual(pins(), initial)
  } finally {
    release.resolve()
    await slot.done
  }
  assert.equal(calls.length, 1)
  assert.match(calls[0], /Read-only guide 1/)
  assert.doesNotMatch(calls[0], /Only for Codex/)
  assert.deepEqual(pins(), initial)
  await api('bot-automations/' + r.id + '/run', { botId: bot.id, version: r.version })
  await pc.bots.tick()
  assert.equal((await api(path)).rules[0].enabled, false)
  assert.equal(calls.length, 1)
})

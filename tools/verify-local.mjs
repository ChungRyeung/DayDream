import { template, analyze } from '../web/graph.js'
import { Engine } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'
import { createServer } from '../daemon/server.ts'
import { active } from '../shared/contracts.ts'
import { checkCommand } from '../daemon/checks.ts'
import { writeFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { mkdtempDisposable, lstat, realpath } from 'node:fs/promises'
// A fixed, synthetic local test. No directory, provider or prompt overrides.
// Automatic decisions apply exclusively to these two known fixture files.
if (process.argv.length !== 3 || process.argv[2] !== '--run-gemma4-fixture') {
  console.error('Run with --run-gemma4-fixture to exercise the installed local model on a temporary example.')
  process.exit(2)
}
// Windows TEMP may set explicit permissions that the restore guard correctly rejects.
const parent = join(import.meta.dirname, '..', '.tmp')
await mkdir(parent).catch((err) => {
  if (err.code !== 'EEXIST') throw err
})
assert.ok(
  (await lstat(parent)).isDirectory() && (await realpath(parent)).toLowerCase() === parent.toLowerCase(),
)
await using scratch = await mkdtempDisposable(join(parent, 'daydream-gemma-'))
const root = scratch.path
const [home, dir, registry] = ['state', 'project', 'registry'].map((x) => join(root, x))
for (const p of [home, dir, registry]) await mkdir(p)
const js = 'export function total(price, count, shipping) {\n  return price * count - shipping\n}\n'
const fixed = js.replace('- shipping', '+ shipping')
const spec =
  "import { total } from './total.mjs'\nimport test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('orders', () => assert.equal(total(3, 2, 1), 7))\n"
const addition = "test('shipping once', () => assert.equal(total(20, 4, 5), 85))"
for (const [name, content] of [
  ['total.mjs', js],
  ['total.test.mjs', spec],
])
  await writeFile(join(dir, name), content)
const store = new Store(home),
  engine = new Engine(store, home, undefined, registry),
  app = createServer(engine, 'local-fixture', () => assert.fail())
const api = async (path, payload) => {
  const res = await app.inject({
    url: '/api/' + path,
    method: 'POST',
    payload,
    headers: { host: '127.0.0.1:8765', 'x-canvas': 'local-fixture', 'idempotency-key': randomUUID() },
  })
  if (res.statusCode !== 200) throw Error(path + ' ' + res.statusCode + ' ' + res.json().error)
  return res.json()
}
const compact = (s) =>
  s
    .trim()
    .replaceAll(/[ \t]+/g, ' ')
    .replaceAll(/;(?=\r?$)/gm, '')
    .replaceAll('\r\n', '\n')
    .replaceAll('"', "'")
    .replaceAll(/\n+/g, '\n')
    .replaceAll(/,\s*/g, ',')
const graph = template('fix-and-test', {
  dir,
  goal: 'Multiply price by count, then add shipping once. Add a regression test total(20, 4, 5) equals 85.',
})
graph.localOnly = true
const instructions = {
  plan: 'Briefly describe the correction and test in one sentence.',
  fix: 'Replace only the minus sign with plus. Expected total.mjs:\n' + fixed,
  spec: 'Append this one test exactly: ' + addition,
  review: 'Check total uses price * count + shipping, and verify the old and new tests. Keep it short.',
}
for (const n of graph.nodes.filter((n) => n.kind === 'Agent'))
  Object.assign(n.config, {
    provider: 'ollama',
    model: 'gemma4:12b',
    instruction: instructions[n.id],
    outputTokens: 1536,
  })
assert.deepEqual(analyze(graph).errors, [])
try {
  const { planHash } = await api('flows/plan', { graph })
  const { id } = await api('flows/run', { graph, planHash, allowSend: true })
  let last = ''
  const start = Date.now()
  for (;;) {
    await sleep(300)
    const r = store.get(id)
    if (r.phase !== last) {
      console.log(Math.round((Date.now() - start) / 1000), r.phase, r.state)
      last = r.phase
    }
    if (Date.now() - start > 430000) throw Error('TIMEOUT')
    if (!active.includes(r.state)) {
      console.log(
        'roles',
        Object.entries(r.team.roles).map(([id, v]) => [
          id,
          v.state,
          v.reason,
          v.verdict,
          v.usage?.output_tokens,
        ]),
      )
      assert.equal(r.state, 'waiting_approval', r.reason)
      const receipt = await api('runs/' + id + '/apply', {
        stateVersion: r.stateVersion,
        generation: r.generation,
        reviewHash: r.review.reviewHash,
        postTest: true,
      })
      console.log('apply', receipt.state, 'checks', receipt.postTest)
      assert.equal(receipt.state, 'applied')
      assert.equal(receipt.postTest, 'passed')
      assert.equal(compact(await readFile(join(dir, 'total.mjs'), 'utf8')), compact(fixed))
      const undo = await api('receipts/' + receipt.id + '/undo', { version: receipt.version })
      assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), js)
      assert.equal(await readFile(join(dir, 'total.test.mjs'), 'utf8'), spec)
      assert.equal(undo.state, 'undone')
      console.log('Undo', undo.state, 'originals match')
      break
    }
    if (r.state === 'waiting_tool_approval') {
      // Check every proposed edit against known good answers before executing
      // changed tests. Any unexpected code or command stops the fixture.
      assert.deepEqual(Object.keys(r.team.roles).sort(), ['fix', 'plan', 'review', 'spec'])
      assert.ok(Object.values(r.team.roles).every((x) => x.provider === 'ollama' && x.model === 'gemma4:12b'))
      for (const [id, content] of [
        ['fix', fixed],
        ['spec', spec + addition],
      ]) {
        const a = store.read('agent-patch', r.team.roles[id].attemptId)
        assert.equal(a.edits.length, 1)
        assert.equal(a.edits[0].path, id === 'fix' ? 'total.mjs' : 'total.test.mjs')
        assert.equal(compact(a.edits[0].content), compact(content))
      }
      assert.deepEqual(
        r.tool.command,
        r.tool.stage === 'review'
          ? ['Send final files for review', 'ollama']
          : checkCommand(['total.test.mjs']),
      )
      assert.ok(r.tool.binding)
      console.log(
        'Reviewed fixture',
        r.tool.stage,
        r.tool.sensitive ? 'test file changed' : 'no sensitive changes',
      )
      await api('tool-requests/' + r.tool.id + '/decision', {
        decision: 'allow_once',
        stateVersion: r.stateVersion,
        fingerprint: r.tool.fingerprint,
        acceptedChanges: r.tool.binding,
      })
    }
  }
} finally {
  await engine.stop()
  await app.close()
  engine.close()
  store.close()
}

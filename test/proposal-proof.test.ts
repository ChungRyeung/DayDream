import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../daemon/store.ts'
import { Engine } from '../daemon/engine.ts'
import { createServer } from '../daemon/server.ts'
import { gitPlumbing, type TextFile } from '../daemon/workspace.ts'
import { version } from '../shared/contracts.ts'
import { sha } from '../shared/local.ts'

// Opt into ONE authenticated CLI call explicitly. Never send a host project,
// user profile, suite, environment value or other resource as model input.
const live = process.env.AC_V43_LIVE === 'codex'
test(
  'V43 independent Git proposal and private suite / ' + (live ? 'authenticated Codex' : 'offline adapter'),
  { timeout: 200000 },
  async (t) => {
    const root = await mkdtemp(join(import.meta.dirname, 'proposal-'))
    const [dir, home, registry] = ['project', 'state', 'registry'].map((p) => join(root, p))
    for (const folder of [dir, home, registry]) await mkdir(folder)
    const files = ['clamp.mjs'],
      tests = ['limits.test.mjs']
    const original = 'export const clamp = (value, lower, upper) => Math.max(upper, Math.min(lower, value))\n'
    const fixed = 'export const clamp = (value, lower, upper) => Math.max(lower, Math.min(upper, value))\n'
    const suite = [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import {clamp} from './clamp.mjs'",
      "test('floor',()=>assert.equal(clamp(-2,0,9),0))",
      "test('inside',()=>assert.equal(clamp(5,0,9),5))",
      "test('ceiling',()=>assert.equal(clamp(27,0,9),9))",
      '',
    ].join('\n')
    await writeFile(join(dir, files[0]), original)
    await writeFile(join(dir, tests[0]), suite)
    const git = (...args: string[]) => gitPlumbing(dir, args)
    await git('init', '-q', '--template=')
    await git('add', '--', files[0], tests[0])
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@localhost.invalid',
      'commit',
      '-q',
      '-m',
      'Range limit',
    )
    const index = () => readFile(join(dir, '.git', 'index'))
    const before = await index(),
      head = await git('rev-parse', 'HEAD')
    const store = new Store(home)
    const engine = new Engine(
      store,
      home,
      live
        ? undefined
        : async (req) => {
            assert.deepEqual(req.files, [{ path: files[0], content: original }])
            return { summary: 'Range limit', edits: [{ path: files[0], content: fixed }] }
          },
      registry,
    )
    const pc = createServer(engine, 'test', () => {})
    t.after(async () => {
      await engine.stop()
      await pc.close()
      engine.close()
      store.close()
      await rm(root, { recursive: true, force: true })
    })
    const api = async (path: string, payload: object) => {
      const res = await pc.inject({
        url: '/api/' + path,
        method: 'POST',
        headers: { host: '127.0.0.1:8765', 'x-canvas': 'test', 'idempotency-key': randomUUID() },
        payload,
      })
      assert.equal(res.statusCode, 200, res.json().error)
      return res.json()
    }
    const sel = { dir, files, tests, base: 'commit' }
    const { baseHash } = await api('preview', sel)
    const input = {
      ...sel,
      expectedHash: baseHash,
      provider: 'codex',
      goal: 'Fix clamp so it bounds value to [lower,upper]. Swap the two bounds inside the one-line expression only. Keep the same export, arguments, Math.max and Math.min order. Return one line of code without comments.',
      scope: 'proposal_only',
      recipe: 'single',
      allowSend: true,
    }
    const plan = await api('plan', input)
    assert.deepEqual(plan.files, [{ path: files[0], content: original }])
    assert.equal(plan.context.route.provider, 'codex')
    assert.equal(plan.context.route.auth, live ? 'chatgpt' : 'fixture')
    const { id } = await api('runs', { ...input, planHash: plan.context.planHash })
    const stop = Date.now() + 180000
    while (Date.now() < stop) {
      const r = store.get(id)
      if (r.state === 'waiting_tool_approval' && r.tool) {
        const { candidate } = store.read<{ candidate: TextFile[] }>('trees', id)
        assert.equal(candidate.length, 2)
        assert.equal(candidate.find((f) => f.path === tests[0])?.content, suite)
        const compact = (s: string) => s.trim().replace(/;$/, '').replace(/\s/g, '')
        assert.equal(compact(candidate.find((f) => f.path === files[0])!.content), compact(fixed))
        assert.ok(!r.tool.sensitive)
        await api('tool-requests/' + r.tool.id + '/decision', {
          stateVersion: r.stateVersion,
          fingerprint: r.tool.fingerprint,
          decision: 'allow_once',
        })
      } else if (!engine.slots.has(id)) break
      await delay(40)
    }
    const run = store.get(id)
    assert.equal(run.state, 'proposal_ready', run.reason)
    assert.equal(run.check?.status, 'passed')
    assert.equal(run.check?.candidate?.length, 3)
    assert.equal(run.check?.base?.filter((x) => x.status === 'failed').length, 2)
    assert.equal(await readFile(join(dir, files[0]), 'utf8'), original)
    assert.equal(await readFile(join(dir, tests[0]), 'utf8'), suite)
    assert.deepEqual(await index(), before)
    assert.deepEqual(await git('rev-parse', 'HEAD'), head)
    const patch = store.patch(id)
    assert.ok(patch.includes('clamp.mjs') && !patch.includes('limits.test.mjs'))
    t.diagnostic(
      JSON.stringify({
        version,
        at: new Date().toISOString(),
        live,
        provider: run.route?.provider,
        profile: run.route?.profile,
        auth: run.route?.auth,
        cliVersion: run.route?.version,
        scope: run.input.scope,
        state: run.state,
        files,
        tests,
        originalIntact: true,
        indexIntact: true,
        baseHash,
        patch,
        patchDigest: sha(patch),
        check: run.check,
        usage: run.usage ?? null,
      }),
    )
  },
)

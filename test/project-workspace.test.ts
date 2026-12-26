import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Engine } from '../daemon/engine.ts'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { gitPlumbing, initDetached } from '../daemon/workspace.ts'
import { parseBranches, parseWorktrees } from '../daemon/project-workspace.ts'
import { host, port } from '../shared/contracts.ts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(import.meta.dirname, 'fixtures', 'workspace-'))
  const [home, dir, registry] = ['state', '주문 관리', 'owner'].map((p) => join(root, p))
  for (const d of [home, dir, registry]) await mkdir(d)
  const path = 'price.js',
    content = 'export const price = 30\n'
  await writeFile(join(dir, path), content)
  const store = new Store(home)
  const engine = new Engine(store, home, async () => assert.fail('No provider may be called'), registry)
  const app = createServer(engine, 'test', () => assert.fail())
  t.after(async () => {
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  async function api(url: string, payload?: object, status = 200) {
    const reply = await app.inject({
      url: '/api/' + url,
      payload,
      method: payload ? 'POST' : 'GET',
      headers: {
        host: host + ':' + port,
        'x-canvas': 'test',
        'idempotency-key': randomUUID(),
      },
    })
    assert.equal(reply.statusCode, status, url + ' ' + (reply.json()?.error ?? ''))
    return reply.json()
  }
  async function wait(id: string, state: string) {
    for (let i = 0; i < 180; i++) {
      const run = store.get(id)
      if (run.state === state) return run
      if (['failed', 'unknown', 'stopped'].includes(run.state))
        assert.fail('Run ' + run.state + ' ' + run.reason)
      await sleep(100)
    }
    assert.fail('Timed out in ' + store.get(id).state)
  }
  return { api, dir, path, content, wait }
}

test('Workspace isolates recent folders, local paths and manual edits until normal approval', async (t) => {
  const { api, dir, path, content, wait } = await fixture(t)
  await initDetached(dir, [{ path, content }])
  const r = await api('project-workspace/remember', { dir })
  assert.equal((await api('project-workspace/recent')).folders[0].dir, dir)
  await api('project-workspace/forget', { id: r.folders[0].id })
  assert.deepEqual((await api('project-workspace/recent')).folders, [])
  await writeFile(join(dir, 'credentials.js'), 'x')
  await api('project-workspace/read', { dir, path: 'credentials.js' }, 400)
  const source = await api('project-workspace/read', { dir, path })
  assert.equal(source.content, content)
  const body = {
    ...source.input,
    expectedHash: source.expectedHash,
    recipe: 'single',
    provider: 'manual',
    scope: 'proposal_only',
    goal: '직접 편집',
    allowSend: true,
  }
  const plan = await api('plan', body)
  const run = await api('runs', { ...body, planHash: plan.context.planHash })
  const current = await wait(run.id, 'waiting_handoff')
  const edit = {
    dir,
    path,
    runId: run.id,
    version: current.stateVersion,
    expected: source.hash,
    content: 'export const price = 33\n',
  }
  await api('project-workspace/edit', { ...edit, version: edit.version + 1 }, 409)
  await api('project-workspace/edit', edit)
  await api('project-workspace/edit', edit, 409)
  await api('runs/' + run.id + '/handoff', { stateVersion: edit.version })
  await wait(run.id, 'proposal_ready')
  assert.equal(await readFile(join(dir, path), 'utf8'), content)
  assert.match((await api('runs/' + run.id + '/diff')).patch, /price = 33/)
})

test('Local branches and worktree listing filter malformed rows', () => {
  const commit = 'f'.repeat(40)
  assert.equal(parseBranches('*\t' + commit + '\tfeature/new\nbroken').length, 1)
  assert.deepEqual(
    parseWorktrees('worktree C:/주문\0HEAD ' + commit + '\0branch refs/heads/dev\0locked\0\0'),
    [{ dir: 'C:/주문', commit, branch: 'dev', locked: true, prunable: false }],
  )
})

test('Compare reads only listed Git versions and rejects stale selections without changing the workspace', async (t) => {
  const { api, dir, path, content } = await fixture(t)
  await initDetached(dir, [{ path, content }])
  await gitPlumbing(dir, ['branch', 'feature', 'HEAD'])
  const disk = 'export const price = 55\n'
  await writeFile(join(dir, path), disk)
  const info = await api('project-workspace/git', { dir })
  const base = await api('project-workspace/read', { dir, path })
  const source = info.branches.find((b: { name: string }) => b.name === 'feature').source
  const body = {
    dir,
    path,
    source,
    expected: base.hash,
    expectedHash: base.expectedHash,
    revision: base.revision,
  }
  const compare = 'project-workspace/compare'
  const index = await readFile(join(dir, '.git', 'index'))
  const preview = await api(compare, body)
  assert.equal(preview.content, content)
  assert.equal(preview.writable, true)
  assert.equal((await api(compare, { ...body, confirm: preview.fingerprint })).content, content)
  assert.equal((await api(compare, { ...body, source: info.trees[0].source })).content, content)
  await api(compare, { ...body, source: '0'.repeat(64) }, 409)
  await api(compare, { ...body, revision: base.revision + 1 }, 409)
  await api(compare, { ...body, confirm: '0'.repeat(64) }, 409)
  assert.deepEqual(await readFile(join(dir, '.git', 'index')), index)
  assert.deepEqual(await api('project-workspace/git', { dir }), info)
  assert.equal(await readFile(join(dir, path), 'utf8'), disk)
  await writeFile(join(dir, path), disk + '// local change\n')
  await api(compare, { ...body, confirm: preview.fingerprint }, 409)
})

test('Git comparison refuses oversized blobs before importing a draft', async (t) => {
  const { api, dir, path, content } = await fixture(t)
  await writeFile(join(dir, path), 'x'.repeat(131073))
  await initDetached(dir, [{ path, content }])
  await writeFile(join(dir, path), content)
  const info = await api('project-workspace/git', { dir })
  const base = await api('project-workspace/read', { dir, path })
  const error = await api(
    'project-workspace/compare',
    {
      dir,
      path,
      source: info.trees[0].source,
      expected: base.hash,
      expectedHash: base.expectedHash,
      revision: base.revision,
    },
    409,
  )
  assert.equal(error.error, 'FILE_TOO_LARGE')
})

test('An isolated branch workspace requires confirmation, copies only selected blobs and never modifies the source', async (t) => {
  const { api, dir, path, content } = await fixture(t)
  await initDetached(dir, [{ path, content }])
  await gitPlumbing(dir, ['branch', 'feature', 'HEAD'])
  const info = await api('project-workspace/git', { dir })
  assert.ok(info.trees.length)
  assert.ok(info.branches.some((b: { name: string }) => b.name === 'feature'))
  const body = { dir, branch: 'feature', paths: [path], target: 'test-view' }
  const plan = await api('project-workspace/copy', body)
  assert.equal(plan.created, false)
  await api('project-workspace/copy', { ...body, confirm: '0'.repeat(64) }, 409)
  const done = await api('project-workspace/copy', { ...body, confirm: plan.fingerprint })
  assert.equal(await readFile(join(done.target, path), 'utf8'), content)
  await api('project-workspace/copy', { ...body, confirm: plan.fingerprint }, 409)
  assert.deepEqual((await api('project-workspace/git', { dir })).branches, info.branches)
})

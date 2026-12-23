import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
import { monitor } from '../daemon/monitor.ts'

async function fixture(t: TestContext) {
  const repo = await mkdtemp(join(tmpdir(), 'ac-watch-'))
  const root = join(repo, 'module')
  const git = join(repo, '.git')
  await mkdir(join(git, 'refs', 'heads'), { recursive: true })
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'a.mjs'), 'before')
  t.after(() => rm(repo, { recursive: true, force: true }))
  const begin = () => {
    const w = monitor(root, ['src/a.mjs', 'new.mjs'])
    t.after(() => {
      w.stop()
    })
    return w
  }
  return { root, git, begin }
}

test('monitor reports selected writes and creations while ignoring unrelated notes', async (t) => {
  const { root, begin } = await fixture(t)
  for (const [name, changed] of [
    ['src/notes.txt', false],
    ['src/a.mjs', true],
    ['new.mjs', true],
  ] as const) {
    const w = begin()
    await writeFile(join(root, name), 'saved')
    await pause(80)
    assert.equal(w.stop(), changed, name)
    assert.equal(w.stop(), changed)
  }
})
test('monitor recognizes Git metadata of a parent repo and treats unsupported paths conservatively', async (t) => {
  const { git, root, begin } = await fixture(t)
  for (const name of ['HEAD', 'index', 'refs/heads/topic']) {
    const w = begin()
    await writeFile(join(git, name), 'saved')
    await pause(80)
    assert.equal(w.stop(), true, name)
  }
  assert.equal(monitor(root, ['../escape']).stop(), true)
})

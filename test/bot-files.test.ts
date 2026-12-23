import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { BotFiles } from '../daemon/bot-files.ts'
import { Engine } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(import.meta.dirname, 'ac-bot-files-'))
  const [home, source, registry] = ['home', 'export', 'registry'].map((name) => join(root, name))
  for (const dir of [home, source, registry]) mkdirSync(dir)
  const store = new Store(home)
  const engine = new Engine(store, home, undefined, registry)
  const files = new BotFiles(engine)
  t.after(async () => {
    await engine.stop()
    engine.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { home, source, files, store, botId: randomUUID() }
}
const skill = { name: '점검', text: '프로젝트의 테스트를 확인한다.', enabled: true }
const edit = { source: 'PC', reason: '역할과 기억을 조정' }

test('V35 · failed outer receipt restores role, skill and diary even after multiple writes', (t) => {
  const { files, botId, store } = fixture(t)
  const { folder } = files.create(botId, { role: 'review', memory: 'before', skills: [skill] })
  const at = Date.parse('2026-12-22T02:00:00Z')
  files.appendLog(botId, 'before', at)
  const path = join(folder, 'memory', '2026-12-22.md')
  const original = readFileSync(path, 'utf8')
  assert.throws(
    () =>
      store.claim(randomUUID(), 'bot-test', botId, {}, () => {
        files.edit(botId, 1, { ...edit, role: 'after', memory: 'after', skills: [] })
        files.appendLog(botId, 'first', at)
        files.appendLog(botId, 'second', at)
        throw Error('receipt unavailable')
      }),
    /receipt unavailable/,
  )
  assert.equal(readFileSync(path, 'utf8'), original)
  const prior = files.load(botId)
  assert.equal(prior.version, 1)
  assert.equal(prior.role, 'review')
  assert.equal(prior.memory, 'before')
  assert.deepEqual(prior.skills, [skill])
  assert.equal(prior.logs[0].text, original)
})

test('V35 · rollback never overwrites a newer diary save made before commit', (t) => {
  const { files, botId, store } = fixture(t)
  const { folder } = files.create(botId, { role: 'review' })
  const at = Date.parse('2026-12-22T02:00:00Z')
  files.appendLog(botId, 'before', at)
  const path = join(folder, 'memory', '2026-12-22.md')
  assert.throws(
    () =>
      store.tx(() => {
        files.appendLog(botId, 'after', at)
        writeFileSync(path, 'user saved')
        throw Error('receipt unavailable')
      }),
    /receipt unavailable/,
  )
  assert.equal(readFileSync(path, 'utf8'), 'user saved')
  assert.throws(() => files.appendLog(botId, 'new', at), /BOT_LOG_CONFLICT/)
})

test('bot folders stay separate; revision restore changes memory only and daily logs use KST', (t) => {
  const { home, files, store, botId } = fixture(t)
  const original = store.tx(() => files.create(botId, { role: 'Review', memory: 'A\nB', skills: [skill] }))
  const other = files.create(randomUUID(), { role: 'Plan' })
  assert.equal(original.folder, join(home, 'bots', botId))
  assert.notEqual(original.folder, other.folder)
  assert.equal(readFileSync(join(original.folder, 'SOUL.md'), 'utf8'), 'Review')
  assert.equal(readdirSync(join(original.folder, 'skills')).length, 1)
  assert.throws(() => files.create(botId, { role: 'Other' }), /BOT_ALREADY_EXISTS/)
  assert.throws(() => files.create('../outside', { role: 'Invalid' }))
  assert.throws(() => files.edit(botId, 1, { ...edit, memory: 'api_key=example' }))
  const changed = files.edit(botId, 1, { ...edit, role: 'Implement', memory: 'A\nC', skills: [] })
  assert.equal(changed.history[0].source, 'PC')
  assert.equal(changed.history[0].reason, edit.reason)
  assert.match(changed.history[0].diff, /- B\n\+ C/)
  assert.throws(() => files.edit(botId, 1, { ...edit, memory: 'stale' }), /BOT_FILES_STALE/)
  const restored = files.restore(botId, changed.version, 1)
  assert.equal(restored.version, 3)
  assert.equal(restored.memory, original.memory)
  assert.equal(restored.role, changed.role)
  assert.deepEqual(restored.skills, [])
  assert.equal(readdirSync(join(original.folder, 'skills')).length, 0)
  assert.equal(readFileSync(join(other.folder, 'MEMORY.md'), 'utf8'), '')
  const at = Date.parse('2026-12-31T15:01:02Z')
  files.appendLog(botId, 'Finished\npassword=do-not-copy', at)
  files.appendLog(botId, 'Again', at + 1000)
  const [{ date, text }] = files.load(botId).logs
  assert.equal(date, '2027-01-01')
  assert.equal(text, '- 00:01:02 Finished\n- 00:01:03 Again\n')
  const path = join(original.folder, 'memory', date + '.md')
  assert.equal(readFileSync(path, 'utf8'), text)
  writeFileSync(path, 'manual')
  assert.throws(() => files.appendLog(botId, 'again', at), /BOT_LOG_CONFLICT/)
  assert.equal(readFileSync(path, 'utf8'), 'manual')
})

test('external changes block stale writes; adoption is pinned and edited skills need re-enabling', (t) => {
  const { files, botId } = fixture(t)
  const { folder } = files.create(botId, { role: 'Review', memory: 'before', skills: [skill] })
  const path = join(folder, 'MEMORY.md')
  writeFileSync(path, 'manual')
  assert.throws(
    () => files.edit(botId, 1, { source: 'nightly', reason: 'cleanup', memory: 'lost' }),
    /BOT_FILE_CONFLICT/,
  )
  assert.equal(readFileSync(path, 'utf8'), 'manual')
  const first = files.read(botId)
  assert.deepEqual(first.conflicts, ['MEMORY.md'])
  assert.equal(first.external?.memory, 'manual')
  writeFileSync(join(folder, 'skills', readdirSync(join(folder, 'skills'))[0]), 'changed')
  assert.throws(() => files.adopt(botId, 1, first.external!.digest), /BOT_FILE_CONFLICT/)
  const review = files.read(botId).external!
  assert.equal(review.skills[0].enabled, false)
  const adopted = files.adopt(botId, 1, review.digest)
  assert.equal(adopted.memory, 'manual')
  assert.equal(adopted.version, 2)
  assert.equal(adopted.skills[0].text, 'changed')
  writeFileSync(join(folder, 'SOUL.md'), 'password=private-value')
  assert.throws(() => files.load(botId), /BOT_FILE_CONFLICT/)
  const invalid = files.read(botId)
  assert.equal(invalid.external, undefined)
  assert.doesNotMatch(JSON.stringify(invalid), /private-value/)
})

test('selective workspace and Hermes import excludes credentials, reports duplicates and never enables drafts', (t) => {
  const { files, botId, source } = fixture(t)
  for (const dir of ['workspace', 'memories', 'skills/check', 'skills/other', 'cron', 'sessions'])
    mkdirSync(join(source, dir), { recursive: true })
  const soul = join(source, 'workspace', 'SOUL.md')
  writeFileSync(soul, 'Reviewer')
  const memory = join(source, 'memories', 'MEMORY.md')
  const original =
    'Keep me\ntoken=private-value\n-----BEGIN PRIVATE KEY-----\nprivate-value\n-----END PRIVATE KEY-----\nOne more\nGITHUB_TOKEN=private-value\n비밀번호: private-value\napi_key: |\n  private-value'
  writeFileSync(memory, original)
  writeFileSync(join(source, 'skills/check/SKILL.md'), '---\nname: scan\n---\nCheck files.')
  writeFileSync(join(source, 'skills/other/SKILL.md'), '---\nname: Scan\n---\nOther.')
  writeFileSync(join(source, 'cron/jobs.json'), '{"schedule":"once","enabled":true}')
  for (const file of ['.env', 'credentials.json', 'sessions/MEMORY.md'])
    writeFileSync(join(source, file), 'private-value')
  const { items, excluded, digest } = files.previewImport(source)
  assert.equal(items.length, 5)
  assert.equal(excluded.length, 3)
  assert.doesNotMatch(JSON.stringify({ items, excluded }), /private-value/)
  assert.equal(items.find((i) => i.kind === 'memory')?.removed, 8)
  assert.equal(items.filter((i) => i.duplicate).length, 2)
  assert.throws(() =>
    files.selectImport(
      source,
      digest,
      items.map((i) => i.id),
    ),
  )
  const selected = items.filter((i) => i.name !== 'Scan').map((i) => i.id)
  assert.throws(() => files.selectImport(source, digest, [...selected, 'other']), /BOT_IMPORT_SELECTION/)
  const view = files.create(botId, files.selectImport(source, digest, selected))
  assert.equal(view.role, 'Reviewer')
  assert.equal(view.memory, 'Keep me\nOne more')
  assert.equal(view.skills.length, 1)
  assert.equal(view.skills[0].enabled, false)
  assert.equal(view.drafts[0].enabled, false)
  assert.equal(readFileSync(memory, 'utf8'), original)
  writeFileSync(soul, 'Edited')
  assert.throws(() => files.selectImport(source, digest, selected), /BOT_IMPORT_CHANGED/)
})

test('folder imports skip hard links and reject the state folder', (t) => {
  const { home, source, files } = fixture(t)
  writeFileSync(join(home, 'SKILL.md'), 'private-value')
  assert.throws(() => files.previewImport(home), /BOT_IMPORT_PRIVATE/)
  try {
    linkSync(join(home, 'SKILL.md'), join(source, 'MEMORY.md'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Sandbox cannot create hard links')
    throw err
  }
  const preview = files.previewImport(source)
  assert.deepEqual(preview.items, [])
  assert.equal(preview.excluded.length, 1)
})

test('folder imports never follow junctions, including from the selected root', (t) => {
  const { home, source, files } = fixture(t)
  writeFileSync(join(home, 'SKILL.md'), 'private-value')
  try {
    symlinkSync(home, join(source, 'skills'), 'junction')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Sandbox cannot create junctions')
    throw err
  }
  assert.deepEqual(files.previewImport(source).items, [])
  assert.throws(() => files.previewImport(join(source, 'skills')), /BOT_FILE_UNSAFE/)
})

test('storage failure does not register partial bots or publish failed edits', (t) => {
  const { files, botId, home, store } = fixture(t)
  const { folder } = files.create(botId, { role: 'Review', memory: 'prior' })
  const save = store.save.bind(store)
  t.mock.method(store, 'save', (kind: string, key: string, value: unknown) => {
    if (kind === 'bot-files') throw new Error('storage failed')
    save(kind, key, value)
  })
  const attempted = randomUUID()
  assert.throws(() => files.create(attempted, { role: 'New' }), /storage failed/)
  assert.equal(existsSync(join(home, 'bots', attempted)), false)
  assert.throws(() => files.read(attempted), /RECORD_NOT_FOUND/)
  assert.throws(() => files.edit(botId, 1, { ...edit, role: 'Change', memory: 'new' }), /storage failed/)
  assert.equal(readFileSync(join(folder, 'MEMORY.md'), 'utf8'), 'prior')
  assert.equal(files.load(botId).version, 1)
})

test('a failed import claim quarantines only its newly published folder and preserves the export', (t) => {
  const { files, home, botId, source, store } = fixture(t)
  const original = files.create(randomUUID(), { role: 'Existing' })
  writeFileSync(join(source, 'SOUL.md'), 'Import')
  const preview = files.previewImport(source)
  const selected = files.selectImport(source, preview.digest, [preview.items[0].id])
  assert.throws(
    () =>
      store.claim(randomUUID(), 'bot-import', '', {}, () => {
        files.create(botId, selected)
        throw new Error('metadata failed')
      }),
    /metadata failed/,
  )
  const parent = join(home, 'bots')
  const quarantined = readdirSync(parent).filter((name) => name.startsWith('.quarantine-'))
  assert.equal(quarantined.length, 1)
  assert.equal(readFileSync(join(parent, quarantined[0], 'SOUL.md'), 'utf8'), 'Import')
  assert.equal(readFileSync(join(source, 'SOUL.md'), 'utf8'), 'Import')
  assert.equal(readFileSync(join(original.folder, 'SOUL.md'), 'utf8'), 'Existing')
  assert.equal(existsSync(join(parent, botId)), false)
  assert.throws(() => files.read(botId), /RECORD_NOT_FOUND/)
  assert.equal(files.create(botId, selected).role, 'Import')
})

test('a failed transaction cannot move another directory substituted for the bot folder', (t) => {
  const { files, home, botId, store } = fixture(t)
  const folder = join(home, 'bots', botId)
  assert.throws(
    () =>
      store.tx(() => {
        files.create(botId, { role: 'Import' })
        renameSync(folder, join(home, 'moved'))
        mkdirSync(folder)
        writeFileSync(join(folder, 'SOUL.md'), 'Replacement')
        throw new Error('transaction failed')
      }),
    /transaction failed/,
  )
  assert.equal(readFileSync(join(folder, 'SOUL.md'), 'utf8'), 'Replacement')
  assert.equal(readFileSync(join(home, 'moved', 'SOUL.md'), 'utf8'), 'Import')
  assert.throws(() => files.read(botId), /RECORD_NOT_FOUND/)
})

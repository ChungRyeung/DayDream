import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha } from '../shared/local.ts'
import { view } from '../shared/contracts.ts'
import { Store } from '../daemon/store.ts'

function legacy(t: TestContext, extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ac-v1-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'canvas.sqlite')
  writeFileSync(join(dir, 'profile.v1'), 'ac-v2\n')
  const id = randomUUID(),
    key = randomUUID()
  const patch = 'diff --git a/p.txt b/p.txt\n-old\n+new\n'
  const run = {
    id,
    requestKey: key,
    attemptId: randomUUID(),
    submissionId: randomUUID(),
    createdAt: new Date().toISOString(),
    input: {
      scope: 'proposal_only',
      base: 'current',
      dir,
      files: ['p.txt'],
      tests: [],
      recipe: 'single',
      expectedHash: sha('old'),
      goal: '내용 변경',
      allowSend: true,
    },
    state: 'proposal_ready',
    stateVersion: 1,
    phase: 'complete',
    latestCursor: 1,
    check: { status: 'passed' },
    patchHash: sha(patch),
    ...extra,
  }
  const event = {
    runId: id,
    attemptId: run.attemptId,
    seq: 1,
    state: run.state,
    phase: run.phase,
    stateVersion: 1,
    at: run.createdAt,
  }
  const receipt = { key, runId: id, action: 'run', status: 'accepted', target: dir, bodyHash: sha('first') }
  const db = new DatabaseSync(file)
  try {
    // Exercise the actual pre-upgrade layout independently of current migrations.
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA application_id=0x41435632; PRAGMA user_version=1;
      CREATE TABLE runs(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE events(globalId INTEGER PRIMARY KEY AUTOINCREMENT,runId TEXT REFERENCES runs(id),
        seq INTEGER,data TEXT NOT NULL,UNIQUE(runId,seq));
      CREATE TABLE requests(owner TEXT,key TEXT,data TEXT NOT NULL,PRIMARY KEY(owner,key));
      CREATE TABLE patches(runId TEXT PRIMARY KEY REFERENCES runs(id),patch TEXT NOT NULL);`)
    db.prepare('INSERT INTO runs VALUES(?,?)').run(id, JSON.stringify(run))
    db.prepare('INSERT INTO events VALUES(1,?,1,?)').run(id, JSON.stringify(event))
    db.prepare("INSERT INTO requests VALUES('pc',?,?)").run(key, JSON.stringify(receipt))
    db.prepare('INSERT INTO patches VALUES(?,?)').run(id, patch)
  } finally {
    db.close()
  }
  return { file, dir, id, key, run, event, receipt, patch }
}

function assertLegacy(path: string, source: ReturnType<typeof legacy>) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1)
    assert.equal(
      db.prepare('SELECT data FROM runs WHERE id=?').get(source.id)?.data,
      JSON.stringify(source.run),
    )
    assert.equal(db.prepare('SELECT patch FROM patches WHERE runId=?').get(source.id)?.patch, source.patch)
    assert.equal(
      db.prepare('SELECT data FROM requests WHERE key=?').get(source.key)?.data,
      JSON.stringify(source.receipt),
    )
    assert.equal(
      db.prepare('SELECT data FROM events WHERE globalId=1').get()?.data,
      JSON.stringify(source.event),
    )
  } finally {
    db.close()
  }
}

test('V01/V81: v1 copy upgrade preserves receipt links, backup bytes and proposal-only authority', (t) => {
  const source = legacy(t)
  const { dir, id, key, run, receipt, patch, event } = source
  const store = new Store(dir)
  let profileId: string
  try {
    profileId = store.profileId
    assert.equal(store.db.prepare('PRAGMA user_version').get()?.user_version, 2)
    assert.equal(readFileSync(join(dir, 'profile.v2'), 'utf8'), profileId)
    assert.deepEqual(store.get(id), run)
    assert.equal(store.patch(id), patch)
    assert.deepEqual(store.events(id, 0), [{ ...event, globalId: 1 }])
    assert.deepEqual(store.receipt(key), receipt)
    const actions = view(store.get(id)).allowedActions
    assert.ok(actions.includes('export'))
    assert.ok(!actions.includes('prepare') && !actions.includes('approve') && !actions.includes('undo'))
    assert.throws(() => store.revise(id, { state: 'waiting_approval' }), /PROPOSAL_ONLY/)
    assert.deepEqual(store.list(), [run])
  } finally {
    store.close()
  }
  const manifestFile = readdirSync(dir).find((name) => /^upgrade-.*\.json$/.test(name))
  assert.ok(manifestFile)
  const manifest = JSON.parse(readFileSync(join(dir, manifestFile), 'utf8'))
  const backup = join(dir, 'v1-' + manifest.key + '.sqlite')
  assert.equal(manifest.backup, sha(readFileSync(backup)))
  assertLegacy(backup, source)
  const again = new Store(dir)
  try {
    assert.equal(again.profileId, profileId)
    assert.deepEqual(again.get(id), run)
  } finally {
    again.close()
  }
  assert.equal(readdirSync(dir).filter((name) => /^v1-.*\.sqlite$/.test(name)).length, 1)
})

test('V85: v2 marker prevents restoring a stale v1 database in place', (t) => {
  const source = legacy(t)
  const store = new Store(source.dir)
  try {
    store.save('receipt', randomUUID(), { state: 'pending' })
  } finally {
    store.close()
  }
  const backup = readdirSync(source.dir).find((name) => /^v1-.*\.sqlite$/.test(name))
  assert.ok(backup)
  copyFileSync(join(source.dir, backup), source.file)
  assert.throws(() => new Store(source.dir), /UNSAFE_DOWNGRADE/)
  assertLegacy(source.file, source)
})

test('V01: failed copy migration leaves v1 readable and does not start a v2 profile', (t) => {
  const source = legacy(t)
  const old = new DatabaseSync(source.file)
  // Force a DDL conflict on the temporary copy, after creating a v1 backup.
  try {
    old.exec('CREATE TABLE objects(legacy TEXT)')
  } finally {
    old.close()
  }
  assert.throws(() => new Store(source.dir), /already exists/)
  assertLegacy(source.file, source)
  assert.equal(existsSync(join(source.dir, 'profile.v2')), false)
  const backup = readdirSync(source.dir).find((name) => /^v1-.*\.sqlite$/.test(name))
  assert.ok(backup)
  assertLegacy(join(source.dir, backup), source)
})

test('V85: unknown earlier receipt ownership requires a recovery reader before migration', (t) => {
  const source = legacy(t, { receiptId: randomUUID(), state: 'applying' })
  assert.throws(() => new Store(source.dir), /RECOVERY_READER_REQUIRED/)
  assertLegacy(source.file, source)
  assert.equal(existsSync(join(source.dir, 'profile.v2')), false)
})

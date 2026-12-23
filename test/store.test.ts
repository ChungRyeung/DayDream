import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { existsSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { Store } from '../daemon/store.ts'
import type { RunInput } from '../shared/contracts.ts'
import { sha } from '../shared/local.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(import.meta.dirname, 'ac-store-한글-'))
  t.after(() => {
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name))
    rmdirSync(dir)
  })
  const input: RunInput = {
    dir,
    files: ['app.ts'],
    tests: [],
    base: 'current',
    goal: '작은 수정',
    recipe: 'single',
    scope: 'proposal_only',
    expectedHash: sha('base'),
    allowSend: true,
  }
  function withStore<T>(use: (s: Store) => T): T {
    const s = new Store(dir)
    try {
      return use(s)
    } finally {
      s.close()
    }
  }
  return { dir, input, key: randomUUID(), withStore }
}

test('a lost response and restart retain one receipt, attempt and submission without replay', (t) => {
  const { dir, input, key, withStore } = fixture(t)
  const original = withStore((s) => {
    const claim = s.claim(key, 'run', dir, input, () => s.create(key, input))
    assert.ok(claim.fresh)
    return s.advance(claim.receipt.runId, { state: 'running', phase: 'submitted' })
  })
  withStore((s) => {
    const reordered = Object.fromEntries(Object.entries(input).reverse())
    const replay = s.claim(key, 'run', dir, reordered, () => assert.fail('unexpected replay'))
    assert.equal(replay.fresh, false)
    assert.equal(replay.receipt.runId, original.id)
    assert.deepEqual(replay.receipt, s.receipt(key))
    assert.equal(s.list().length, 1)
    const current = s.get(original.id)
    assert.equal(current.attemptId, original.attemptId)
    assert.equal(current.submissionId, original.submissionId)
    assert.equal(current.state, 'unknown')
    assert.equal(current.reason, 'DAEMON_RESTARTED')
    assert.deepEqual(
      s.events(original.id, original.latestCursor).map((e) => e.state),
      ['unknown'],
    )
    const events = s.events(undefined, 0)
    assert.deepEqual(
      events.map((e) => e.seq),
      [1, 2, 3],
    )
    assert.deepEqual(s.events(undefined, events[1].globalId), [events[2]])
  })
  withStore((s) => assert.equal(s.events(original.id, 0).length, 3))
})

test('a key cannot move to another target, action or body', (t) => {
  const { dir, input, key, withStore } = fixture(t)
  withStore((s) => {
    const first = s.claim(key, 'run', dir, input, () => s.create(key, input))
    for (const [action, target, body] of [
      ['run', dir + '/nested', input],
      ['cancel', dir, input],
      ['run', dir, { ...input, goal: '다른 수정' }],
    ] as const) {
      assert.throws(() => s.claim(key, action, target, body, () => assert.fail('unexpected execution')), {
        status: 409,
        message: 'REQUEST_KEY_CONFLICT',
      })
    }
    assert.deepEqual(s.receipt(key), first.receipt)
    assert.equal(s.events(undefined, 0).length, 1)
  })
})

test('state, patch, event and receipt roll back together on a failed insert', (t) => {
  const { dir, input, key, withStore } = fixture(t)
  withStore((s) => {
    const start = () => s.claim(key, 'run', dir, input, () => s.create(key, input))
    s.db.exec(
      "CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT,'lost receipt'); END;",
    )
    assert.throws(start, /lost receipt/)
    assert.equal(s.receipt(key), undefined)
    assert.deepEqual(s.list(), [])
    assert.deepEqual(s.events(undefined, 0), [])
    s.db.exec('DROP TRIGGER fail_receipt;')
    const { runId } = start().receipt
    const initial = s.get(runId)
    const patch = 'sample patch'
    const finish = () =>
      s.advance(
        runId,
        {
          state: 'proposal_ready',
          phase: 'complete',
          patchHash: sha(patch),
        },
        patch,
      )
    s.db.exec(
      "CREATE TEMP TRIGGER fail_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'lost event'); END;",
    )
    assert.throws(finish, /lost event/)
    assert.deepEqual(s.get(runId), initial)
    assert.deepEqual(s.events(runId, initial.latestCursor), [])
    assert.throws(() => s.patch(runId), { message: 'NO_PATCH' })
    s.db.exec('DROP TRIGGER fail_event;')
    const done = finish()
    assert.equal(s.patch(runId), patch)
    assert.equal(s.events(runId, initial.latestCursor)[0].seq, done.stateVersion)
  })
  withStore((s) => assert.equal(s.list()[0].state, 'proposal_ready'))
})

test('an unsupported database is not rewritten', (t) => {
  const { dir, withStore } = fixture(t)
  withStore((s) => s.db.exec('PRAGMA user_version=9999'))
  assert.throws(() => withStore(() => {}), { status: 503, message: 'UNSUPPORTED_DATABASE' })
  const db = new DatabaseSync(join(dir, 'canvas.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 9999)
  } finally {
    db.close()
  }
})

test('a profile marker without its database cannot silently initialize a new database', (t) => {
  const { dir, withStore } = fixture(t)
  writeFileSync(join(dir, 'profile.v1'), 'ac-v2\n')
  assert.throws(() => withStore(() => {}), { status: 503, message: 'DATABASE_MISSING' })
  assert.equal(existsSync(join(dir, 'canvas.sqlite')), false)
})

test('an active database owner excludes a second daemon until close', (t) => {
  const { withStore } = fixture(t)
  withStore(() => assert.throws(() => withStore(() => {}), { errcode: 5 })) // SQLITE_BUSY
  withStore((s) => assert.deepEqual(s.list(), []))
})

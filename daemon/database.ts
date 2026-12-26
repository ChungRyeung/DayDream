import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync, renameSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Problem } from '../shared/contracts.ts'
import { sha } from '../shared/local.ts'
export const schema = 2
export const magic = 0x41435632
// Advance alongside package.json daydreamReader.protection for incompatible
// receipt/ownership changes that do not change the SQLite table layout.
export const readerProtection = 1
export const additions = `CREATE TABLE objects(kind TEXT, key TEXT, data TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(kind,key));
  CREATE TABLE profile(id TEXT PRIMARY KEY);
  INSERT INTO profile VALUES (lower(hex(randomblob(16))));`

function inspect(db: DatabaseSync) {
  const v = Number(db.prepare('PRAGMA user_version').get()?.user_version)
  if (![1, schema].includes(v) || db.prepare('PRAGMA application_id').get()?.application_id !== magic)
    throw new Problem(503, 'UNSUPPORTED_DATABASE')
  if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Problem(503, 'DATABASE_DAMAGED')
  return v
}
function manifest(db: DatabaseSync) {
  return ['runs', 'events', 'requests', 'patches']
    .map((table) => {
      const rows = db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()
      return sha(JSON.stringify(rows))
    })
    .join('/')
}
// The installed v1 binary refuses v2. Never silently switch to a v1 copy:
// it does not contain the receipts which may now own files on this PC.
export function checkVersion(dir: string) {
  const file = join(dir, 'canvas.sqlite')
  const marker = join(dir, 'profile.v2')
  const probe = new DatabaseSync(file, { readOnly: true })
  let v: number
  try {
    v = inspect(probe)
    if (
      v === schema &&
      existsSync(marker) &&
      probe.prepare('SELECT id FROM profile').get()?.id !== readFileSync(marker, 'utf8')
    )
      throw new Problem(503, 'PROFILE_MISMATCH')
  } finally {
    probe.close()
  }
  if (v === schema) return
  if (existsSync(marker)) throw new Problem(503, 'UNSAFE_DOWNGRADE')
  const key = randomUUID()
  const old = join(dir, 'v1-' + key + '.sqlite')
  const next = join(dir, 'upgrade-' + key + '.sqlite')
  const prior = new DatabaseSync(file)
  let signature: string
  try {
    for (const row of prior.prepare('SELECT data FROM runs').iterate()) {
      const r = JSON.parse(String(row.data))
      if (r.input?.scope !== 'proposal_only' || r.receiptId)
        throw new Problem(503, 'RECOVERY_READER_REQUIRED')
    }
    if (prior.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete')
      throw new Problem(503, 'MIGRATION_BUSY')
    signature = manifest(prior)
    prior.prepare('VACUUM INTO ?').run(old)
  } finally {
    prior.close()
  }
  const bytes = readFileSync(old)
  writeFileSync(next, bytes, { flag: 'wx', flush: true })
  const copy = new DatabaseSync(next)
  try {
    if (inspect(copy) !== 1 || manifest(copy) !== signature) throw new Problem(503, 'COPY_FAILED')
    copy.exec('BEGIN;' + additions + ' PRAGMA user_version=2; COMMIT;')
    if (inspect(copy) !== schema || manifest(copy) !== signature) throw new Problem(503, 'COPY_FAILED')
  } finally {
    copy.close()
  }
  writeFileSync(
    join(dir, 'upgrade-' + key + '.json'),
    JSON.stringify({ key, backup: sha(bytes), copy: sha(readFileSync(next)), signature }),
    { flag: 'wx', flush: true },
  )
  // Atomic replacement on the same volume. Before this point v1 remains active.
  renameSync(next, file)
}

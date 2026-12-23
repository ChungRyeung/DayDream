import { DatabaseSync } from 'node:sqlite'
import { lstatSync, readFileSync, renameSync, writeFileSync, copyFileSync, constants } from 'node:fs'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { Problem, id } from '../shared/contracts.ts'
import { sha } from '../shared/local.ts'
import { magic, schema } from './database.ts'

// A compatible reader may transfer an interrupted profile. Never attach to
// the user's worktree here. The existing marker remains owned by this DB.
function inspectCopy(db: DatabaseSync, home: string) {
  const requireValid = (ok: boolean) => {
    if (!ok) throw new Problem(503, 'TRANSFER_FAILED')
  }
  requireValid(db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok')
  requireValid(
    db.prepare('PRAGMA user_version').get()?.user_version === schema &&
      db.prepare('PRAGMA application_id').get()?.application_id === magic,
  )
  requireValid(
    db.prepare('SELECT id FROM profile').get()?.id === readFileSync(join(home, 'profile.v2'), 'utf8'),
  )
  const h = createHash('sha256')
  const unresolved: string[] = []
  for (const table of ['profile', 'runs', 'patches', 'requests', 'events', 'objects']) {
    h.update(table)
    for (const row of db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').iterate()) {
      h.update(JSON.stringify(row))
      if (table !== 'objects') continue
      requireValid(sha(String(row.data)) === row.digest)
      if (row.kind !== 'receipt') continue
      const r = JSON.parse(String(row.data))
      requireValid(id.safeParse(r.id).success && r.id === row.key)
      if (['preparing', 'pending', 'partial', 'undoing'].includes(r.state)) unresolved.push(r.id)
      if (r.backupHash) {
        const parent = join(home, 'backups')
        const file = join(parent, r.id + '.json')
        const st = lstatSync(file)
        requireValid(
          lstatSync(parent).isDirectory() && st.isFile() && st.nlink === 1 && st.size <= 8 * 1024 * 1024,
        )
        requireValid(sha(readFileSync(file)) === r.backupHash)
      }
    }
  }
  return { digest: h.digest('hex'), unresolved }
}

export function transferProfile(home: string, confirm?: string, boundary?: (stage: string) => void) {
  const lock = new DatabaseSync(join(home, 'instance.sqlite'))
  const active = join(home, 'canvas.sqlite')
  const key = randomUUID()
  const stage = (stage: string) => {
    writeFileSync(
      join(home, 'transfer-' + key + '-' + stage + '.json'),
      JSON.stringify({ key, stage, confirm }),
      { flag: 'wx', flush: true },
    )
    boundary?.(stage)
  }
  try {
    lock.exec('BEGIN EXCLUSIVE')
    const probe = new DatabaseSync(active, { readOnly: true })
    const info = (() => {
      try {
        return inspectCopy(probe, home)
      } finally {
        probe.close()
      }
    })()
    if (!confirm) return info
    if (confirm !== info.digest) throw new Problem(409, 'TRANSFER_STALE')
    const prior = join(home, 'transfer-' + key + '-source.sqlite')
    const temp = join(home, 'transfer-' + key + '-next.sqlite')
    const original = new DatabaseSync(active)
    try {
      if (original.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete')
        throw new Problem(409, 'DATABASE_BUSY')
      original.prepare('VACUUM INTO ?').run(prior)
    } finally {
      original.close()
    }
    stage('backup')
    copyFileSync(prior, temp, constants.COPYFILE_EXCL)
    const verify = (file: string) => {
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        if (inspectCopy(db, home).digest !== info.digest) throw new Problem(503, 'TRANSFER_FAILED')
      } finally {
        db.close()
      }
    }
    verify(temp)
    stage('verified')
    verify(active)
    verify(temp)
    renameSync(temp, active)
    stage('switched')
    verify(active)
    stage('confirmed')
    return { ...info, backup: prior }
  } finally {
    lock.close()
  }
}

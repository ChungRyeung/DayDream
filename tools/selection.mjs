// Offline inspection for the Windows installer. Use only built-ins and the
// installer's own hash helpers. Never import code from a candidate version.
import { DatabaseSync } from 'node:sqlite'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hashBody, sha } from '../shared/local.ts'

const held = []
const blocked = new Error('PROFILE_BUSY')
const requireMatch = (match, reason='DAMAGED_PROFILE') => {
  if (!match) throw new Error(reason)
}
function regular(file) {
  const stat = lstatSync(file)
  requireMatch(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1)
  return file
}
function open(file) {
  const db = new DatabaseSync(regular(file), { readOnly: true })
  held.push(db)
  db.exec('PRAGMA query_only=ON; BEGIN')
  db.prepare('PRAGMA schema_version').get()
  return db
}
function inspect(dir, registry, reader) {
  if (!existsSync(dir)) return null
  requireMatch(lstatSync(dir).isDirectory() && realpathSync.native(dir).toLowerCase() === resolve(dir).toLowerCase())
  const names = readdirSync(dir)
  if (!names.length) return null
  for (const name of names) {
    const stage = /^transfer-([a-f0-9-]{36})-(backup|verified|switched)\.json$/.exec(name)
    if (stage) requireMatch(names.includes('transfer-'+stage[1]+'-confirmed.json'), 'TRANSFER_PENDING')
  }
  const path = join(dir,'canvas.sqlite')
  requireMatch(existsSync(path), 'DATABASE_MISSING')
  // The daemon and transfer/repair tools use BEGIN EXCLUSIVE on this file.
  // A read lock stays held until the installer has replaced the shortcut.
  try { open(join(dir,'instance.sqlite')) } catch { throw blocked }
  const db = open(path)
  const schema = Number(db.prepare('PRAGMA user_version').get().user_version)
  requireMatch(db.prepare('PRAGMA application_id').get().application_id === 0x41435632 &&
    db.prepare('PRAGMA quick_check').get().quick_check === 'ok')
  requireMatch([1,2].includes(schema) && Array.isArray(reader?.schemas) &&
    reader.schemas.includes(schema), 'READER_UNKNOWN')
  let runs = 0, pending = 0, receipts = 0
  const fingerprint = []
  for (const {id,data} of db.prepare('SELECT id,data FROM runs ORDER BY id').iterate()) {
    const r = JSON.parse(data)
    requireMatch(id === r.id)
    if (schema === 1) requireMatch(r.input?.scope === 'proposal_only' && !r.receiptId)
    if (['applying','recovery_required','reject_pending','preparing','cancelling','running','queued','waiting_approval',
      'waiting_hook_approval','waiting_tool_approval','waiting_handoff','paused'].includes(r.state))
      pending++
    runs++
    fingerprint.push(sha(data))
  }
  if (schema === 1) requireMatch(!names.includes('profile.v2'))
  else {
    const profile = db.prepare('SELECT id FROM profile').get().id
    requireMatch(profile && profile === readFileSync(regular(join(dir,'profile.v2')),'utf8'))
    const token = hashBody([profile, realpathSync.native(dir).toLowerCase()])
    const byId = new Map()
    let protection = 1
    for (const {kind,key,data,digest} of db.prepare(
      "SELECT * FROM objects WHERE kind IN ('receipt','file-receipt','file-group','profile-compatibility') ORDER BY kind,key").iterate()) {
      requireMatch(sha(data) === digest)
      const row = JSON.parse(data)
      if (kind === 'profile-compatibility') {
        requireMatch(key === 'reader' && Number.isSafeInteger(row.protection) && row.protection >= 1)
        protection = row.protection
        continue
      }
      requireMatch(row.id === key && ((kind === 'file-group' && row.version == null) ||
        (Number.isSafeInteger(row.version) && row.version > 0)))
      const id = kind === 'file-group' ? 'batch-'+key : key
      requireMatch(!byId.has(id))
      byId.set(id,row)
      fingerprint.push(digest)
      if (row.pending || row.lease || row.postTest === 'running' ||
          ['preparing','pending','partial','undoing'].includes(row.state)) pending++
    }
    requireMatch(Number.isSafeInteger(reader.protection) && reader.protection >= protection, 'READER_UNKNOWN')
    receipts = byId.size
    if (receipts || existsSync(join(registry,'initialized'))) {
      requireMatch(lstatSync(registry).isDirectory() && existsSync(join(registry,'initialized')), 'OWNERSHIP_UNKNOWN')
      const claims = open(join(registry,'registry.sqlite'))
      for (const c of claims.prepare('SELECT * FROM checkpoints WHERE owner=?').iterate(token)) {
        const row = byId.get(c.id)
        requireMatch(row && (row.version > c.revision ||
          (row.version === c.revision && c.digest === hashBody(row))), 'OWNERSHIP_UNKNOWN')
      }
      for (const marker of claims.prepare('SELECT * FROM owners').iterate()) {
        const m = JSON.parse(marker.record)
        requireMatch(marker.id === m.receipt && hashBody(m) === marker.digest, 'OWNERSHIP_UNKNOWN')
        if (m.owner === token) pending++
      }
    }
  }
  requireMatch(!pending,'WORK_PENDING')
  return {schema,runs,receipts,digest:hashBody(fingerprint)}
}
try {
  const {roots,registry,candidate} = JSON.parse(process.env.DAYDREAM_PROBE)
  const reader = JSON.parse(readFileSync(regular(join(candidate,'package.json')),'utf8')).daydreamReader
  const profiles = roots.map(root => inspect(root,registry,reader)).filter(Boolean)
  process.stdout.write(JSON.stringify({ok:true,profiles,proof:hashBody([roots,reader,profiles])})+'\n')
  process.stdin.resume()
  await new Promise(resolve => process.stdin.once('end',resolve))
} catch (err) {
  const reason = /^[A-Z_]+$/.test(err?.message) ? err.message : 'DAMAGED_PROFILE'
  process.stdout.write(JSON.stringify({ok:false,reason})+'\n')
  process.exitCode = 1
} finally {
  for (const db of held.reverse()) db.close()
}

import { DatabaseSync } from 'node:sqlite'
import { lstatSync, existsSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative, sep, isAbsolute, dirname } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Problem } from '../shared/contracts.ts'
import { secureHome } from './profile.ts'
import { hashBody } from '../shared/local.ts'
import type { Store } from './store.ts'

function inside(a: string, b: string) {
  const r = relative(a, b)
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep)
}
export const registryPath = join(
  process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
  'AgentCanvas-ownership',
)
function describe(root: string) {
  if (relative(root, realpathSync.native(root))) throw new Problem(409, 'ROOT_ALIAS')
  let p = root,
    repo: string | undefined
  const lineage: string[] = []
  while (true) {
    const st = lstatSync(p, { bigint: true })
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Problem(409, 'ROOT_ALIAS')
    const fileId = st.dev + ':' + st.ino
    lineage.push(fileId)
    if (existsSync(join(p, '.git'))) repo = fileId
    if (dirname(p) === p) break
    p = dirname(p)
  }
  return { root, lineage, repo }
}
export type Area = ReturnType<typeof describe>
type Marker = { owner: string; receipt: string; epoch: string; area: Area }
function overlaps(a: Area, b: Area) {
  return (
    inside(a.root, b.root) ||
    inside(b.root, a.root) ||
    a.lineage.includes(b.lineage[0]) ||
    b.lineage.includes(a.lineage[0]) ||
    Boolean(a.repo && a.repo === b.repo)
  )
}
export class Ownership {
  db: DatabaseSync
  owner: string
  constructor(store: Store, dir = registryPath) {
    if (dir === registryPath) secureHome(dir)
    const path = join(dir, 'registry.sqlite')
    const sentinel = join(dir, 'initialized')
    if (existsSync(sentinel) && !existsSync(path)) throw new Problem(503, 'REGISTRY_MISSING')
    this.db = new DatabaseSync(path)
    this.db.exec(
      'PRAGMA busy_timeout=2500; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS owners(id TEXT PRIMARY KEY, record TEXT NOT NULL,digest TEXT NOT NULL)',
    )
    if (!existsSync(sentinel)) writeFileSync(sentinel, '1', { flag: 'wx', flush: true })
    this.owner = hashBody([store.profileId, realpathSync.native(store.dir).toLowerCase()])
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS checkpoints(owner TEXT,id TEXT,revision INTEGER,digest TEXT,PRIMARY KEY(owner,id))',
    )
    for (const row of this.db.prepare('SELECT * FROM checkpoints WHERE owner=?').iterate(this.owner)) {
      const r = store.read<{ version: number }>('receipt', String(row.id))
      if (r.version < Number(row.revision) || (r.version === row.revision && row.digest !== hashBody(r)))
        throw new Problem(503, 'UNSAFE_DOWNGRADE')
    }
  }
  remember(r: { id: string; version: number }) {
    this.db
      .prepare(
        'INSERT INTO checkpoints VALUES(?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET revision=excluded.revision,digest=excluded.digest WHERE excluded.revision>=revision',
      )
      .run(this.owner, r.id, r.version, hashBody(r))
  }
  close() {
    this.db.close()
  }
  markers(): Marker[] {
    return this.db
      .prepare('SELECT * FROM owners')
      .all()
      .map((row) => {
        const m = JSON.parse(String(row.record))
        if (row.id !== m.receipt || row.digest !== hashBody(m)) throw new Problem(423, 'LOCK_DAMAGED')
        return m
      })
  }
  check(root: string, except?: string) {
    const area = describe(root)
    if (this.markers().some((m) => m.receipt !== except && overlaps(m.area, area)))
      throw new Problem(423, 'WORKSPACE_LOCKED')
    return area
  }
  reserve(root: string, id: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const area = this.check(root)
      const m = { area, owner: this.owner, receipt: id, epoch: randomUUID() }
      this.db.prepare('INSERT INTO owners VALUES (?,?,?)').run(id, JSON.stringify(m), hashBody(m))
      this.db.exec('COMMIT')
      return m.epoch
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  assert(id: string, epoch: string, root: string) {
    const m = this.markers().find((x) => x.receipt === id)
    if (
      !m ||
      m.epoch !== epoch ||
      m.owner !== this.owner ||
      hashBody(m.area) !== hashBody(this.check(root, id))
    )
      throw new Problem(423, 'OWNERSHIP_UNCONFIRMED')
  }
  release(id: string, epoch: string) {
    const m = this.markers().find((x) => x.receipt === id)
    if (!m || m.owner !== this.owner || m.epoch !== epoch) throw new Problem(423, 'OWNERSHIP_UNCONFIRMED')
    this.db.prepare('DELETE FROM owners WHERE id=? AND digest=?').run(id, hashBody(m))
  }
}

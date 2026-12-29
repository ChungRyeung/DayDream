import { DatabaseSync } from 'node:sqlite'
import { lstatSync, existsSync, realpathSync, writeFileSync, readFileSync } from 'node:fs'
import { join, relative, sep, isAbsolute, dirname } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Problem } from '../shared/contracts.ts'
import { secureHome } from './profile.ts'
import { hashBody } from '../shared/local.ts'
import type { Store } from './store.ts'
import { executionSync, isolateProject, m6, milestone, m7, m9, quarantined } from './rust-host.ts'
import { storageDb } from './rust-storage.ts'

function inside(a: string, b: string) {
  const r = relative(a, b)
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep)
}
export const registryPath = join(
  process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
  m6&&!m9?'DayDream-'+milestone+'/ownership':'AgentCanvas-ownership',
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
// A group keeps the project fenced between independently recoverable receipts.
// Only daemon code holding the exact parent epoch can reserve one child.
export type GroupLease = {id:string;epoch:string}
type Marker = { owner: string; receipt: string; epoch: string; area: Area; parent?:GroupLease }
const registryTables=[
  'owners(id TEXT PRIMARY KEY, record TEXT NOT NULL,digest TEXT NOT NULL)',
  'checkpoints(owner TEXT,id TEXT,revision INTEGER,digest TEXT,PRIMARY KEY(owner,id))',
]
function registryError(err: unknown): never {
  const sqlite = err as { code?: string; errcode?: number }
  if (sqlite?.code === 'ERR_SQLITE_ERROR' && ((sqlite.errcode ?? 0) & 255) === 13)
    throw new Problem(507, 'OWNERSHIP_NO_SPACE')
  throw err
}
function overlaps(a: Area, b: Area) {
  return (
    inside(a.root, b.root) ||
    inside(b.root, a.root) ||
    a.lineage.includes(b.lineage[0]) ||
    b.lineage.includes(a.lineage[0]) ||
    Boolean(a.repo && a.repo === b.repo)
  )
}
function markerList(db: DatabaseSync):Marker[]{
  const markers=db.prepare('SELECT * FROM owners').all().map(row=>{
    try{
      const m=JSON.parse(String(row.record)) as Marker
      if(row.id!==m.receipt||row.digest!==hashBody(m))throw Error()
      if(m7&&(!isAbsolute(m.area.root)||!Array.isArray(m.area.lineage)||!m.area.lineage.length||
        m.area.lineage.some(s=>typeof s!=='string'||!s)||typeof m.epoch!=='string'||!m.epoch||
        typeof m.owner!=='string'||!m.owner||typeof m.receipt!=='string'||!m.receipt||
        (m.parent&&(!m.parent.id?.startsWith('batch-')||typeof m.parent.epoch!=='string'||!m.parent.epoch))))throw Error()
      return m
    }catch{throw new Problem(423,'LOCK_DAMAGED')}
  })
  if(m7){
    const byId=new Map(markers.map(m=>[m.receipt,m]))
    for(const child of markers){
      if(!child.parent)continue
      const parent=byId.get(child.parent.id)
      if(!parent||parent.parent||parent.epoch!==child.parent.epoch||parent.owner!==child.owner||
          hashBody(parent.area)!==hashBody(child.area))throw new Problem(423,'LOCK_DAMAGED')
    }
  }
  return markers
}
function scope(a:Area){
  const paths:string[]=[]
  for(let p=a.root;;p=dirname(p)){
    paths.push(hashBody(p.replaceAll('/','\\').toUpperCase()))
    if(dirname(p)===p)break
  }
  return {area:hashBody(a),lineage:a.lineage.map(id=>hashBody(id)),repo:a.repo?hashBody(a.repo):'',paths}
}

// v1.0.0 created this exact schema without setting user_version. Both the
// offline recovery reader and the live preflight must check the same shape.
export function registryCompatible(db:DatabaseSync){
  const tables=db.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").all()
  const version=db.prepare('PRAGMA user_version').get()?.user_version
  return (version===7||(m9&&version===0))&&
    tables.length===registryTables.length&&registryTables.every(def=>
      tables.some(x=>x.type==='table'&&x.name===def.split('(')[0]&&x.sql==='CREATE TABLE '+def))
}

// Existing registries are inspected read-only before profile migrations or
// schema creation. Never repair a missing database by creating an empty one.
export function preflightOwnership(profileId:string,profileDir:string,
  read:(kind:string,id:string)=>{version:number},dir=registryPath){
  if(!m7)return
  const path=join(dir,'registry.sqlite'),sentinel=join(dir,'initialized')
  if(!existsSync(path)&&!existsSync(sentinel))return
  if(!existsSync(path)||!existsSync(sentinel))throw new Problem(503,'REGISTRY_MISSING')
  for(const p of [path,sentinel]){
    const s=lstatSync(p)
    if(!s.isFile()||s.nlink!==1||relative(p,realpathSync.native(p)))throw new Problem(423,'LOCK_DAMAGED')
  }
  if(lstatSync(sentinel).size!==1||readFileSync(sentinel,'ascii')!=='1')throw new Problem(423,'LOCK_DAMAGED')
  const db=storageDb(path,'probe')
  try{
    if(!registryCompatible(db))throw new Problem(503,'UNSAFE_DOWNGRADE')
    markerList(db)
    const owner=hashBody([profileId,realpathSync.native(profileDir).toLowerCase()])
    const checks=db.prepare('SELECT * FROM checkpoints WHERE owner=?').all(owner)
    for(let i=0;i<checks.length;i+=512){
      const rows=checks.slice(i,i+512).map(row=>{
        const id=String(row.id),batch=id.startsWith('batch-')
        const record=read(batch?'file-group':id.startsWith('file-')?'file-receipt':'receipt',batch?id.slice(6):id)
        return {revision:Number(row.revision),current:record.version,expected:String(row.digest),actual:hashBody(record)}
      })
      try{executionSync('groups.checkpoints',{rows})}
      catch{throw new Problem(503,'UNSAFE_DOWNGRADE')}
    }
  }finally{db.close()}
}

export class Ownership {
  db: DatabaseSync
  owner: string
  readonly dir: string
  private verified?:string
  constructor(store: Store, dir = registryPath) {
    this.dir = dir
    const path = join(dir, 'registry.sqlite')
    const sentinel = join(dir, 'initialized')
    const fresh=!existsSync(path)
    if (fresh && (existsSync(sentinel)||(m7&&(store.recoveryOnly||
        ['receipt','file-receipt','file-group'].some(kind=>store.keys(kind).length)||
        ['-journal','-wal','-shm'].some(suffix=>existsSync(path+suffix))))))
      throw new Problem(503, 'REGISTRY_MISSING')
    if (dir === registryPath) secureHome(dir)
    if(m7)preflightOwnership(store.profileId,store.dir,(kind,id)=>store.read(kind,id),dir)
    this.db = m7?storageDb(path,'registry'):new DatabaseSync(path)
    this.owner = hashBody([store.profileId, realpathSync.native(store.dir).toLowerCase()])
    try{
      this.db.exec('PRAGMA busy_timeout=2500; PRAGMA synchronous=FULL')
      if(m7&&fresh)this.db.exec('BEGIN IMMEDIATE; PRAGMA user_version=7')
      if(!m7||fresh)for(const def of registryTables)this.db.exec('CREATE TABLE IF NOT EXISTS '+def)
      if(m7&&fresh)this.db.exec('COMMIT')
      if(!existsSync(sentinel))writeFileSync(sentinel,'1',{flag:'wx',flush:true})
    }catch(e){
      try{if(this.db.isTransaction)this.db.exec('ROLLBACK')}finally{this.db.close()}
      throw e
    }
    if(m7)return
    for (const row of this.db.prepare('SELECT * FROM checkpoints WHERE owner=?').iterate(this.owner)) {
      const id = String(row.id)
      const r = id.startsWith('batch-')
        ? store.read<{version:number}>('file-group',id.slice(6))
        : store.read<{ version: number }>(id.startsWith('file-') ? 'file-receipt' : 'receipt', id)
      if (r.version < Number(row.revision) || (r.version === row.revision && row.digest !== hashBody(r)))
        throw new Problem(503, 'UNSAFE_DOWNGRADE')
    }
  }
  remember(r: { id: string; version: number }) {
    this.rememberAs(r.id,r)
  }
  rememberGroup(r:{id:string;version:number}) {
    this.rememberAs('batch-'+r.id,r)
  }
  private rememberAs(key:string,r:{version:number}){
    try {
      const result=this.db
        .prepare(
          'INSERT INTO checkpoints VALUES(?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET revision=excluded.revision,digest=excluded.digest WHERE '+
          (m7?'excluded.revision>revision OR (excluded.revision=revision AND digest=excluded.digest)':'excluded.revision>=revision'),
        )
        .run(this.owner, key, r.version, hashBody(r))
      if(m7&&result.changes!==1)throw new Problem(503,'UNSAFE_DOWNGRADE')
    } catch (err) { registryError(err) }
  }
  // Profile progress is committed before its shared rollback fence. A stop
  // between those commits must not leave an older checkpoint after restart.
  resumeCheckpoint(r: { id: string; version: number }) {
    const row = this.db.prepare('SELECT revision,digest FROM checkpoints WHERE owner=? AND id=?').get(this.owner, r.id)
    if (!row || Number(row.revision) < r.version) this.remember(r)
    else if (Number(row.revision) !== r.version || row.digest !== hashBody(r))
      throw new Problem(503, 'UNSAFE_DOWNGRADE')
  }
  close() {
    this.db.close()
  }
  markers(): Marker[] {
    return markerList(this.db)
  }
  private fence(action:'check'|'assert'|'release',markers:Marker[],area?:Area,receipt='',epoch='',parent?:GroupLease){
    if(quarantined())throw new Problem(503,'JOB_UNKNOWN')
    const request={
      action,receipt,epoch,parent:parent?.id??'',parentEpoch:parent?.epoch??'',
      ...(area?scope(area):{}),
      markers:markers.map(m=>({receipt:m.receipt,epoch:m.epoch,mine:m.owner===this.owner,
        parent:m.parent?.id??'',...scope(m.area)})),
    }
    // Every read rechecks the database digests, filesystem and policy. Cache
    // only a positive, pure decision for the exact same projected facts.
    const stamp=hashBody(request)
    if(stamp===this.verified)return
    try{
      if(executionSync('groups.fence',request)!==true)throw new Problem(423,'LOCK_DAMAGED')
    }catch(e){
      if(e instanceof Problem)throw new Problem(423,e.message)
      throw e
    }
    this.verified=stamp
  }
  check(root: string, except?: string, parent?:GroupLease) {
    if(m7)isolateProject(root)
    const area = describe(root)
    const markers=this.markers()
    if(m7){
      this.fence('check',markers,area,except,'',parent)
      return area
    }
    if(parent){
      const hold=markers.find(m=>m.receipt===parent.id)
      if(!parent.id.startsWith('batch-')||!hold||hold.parent||hold.epoch!==parent.epoch||
        hold.owner!==this.owner||hashBody(area)!==hashBody(hold.area))
        throw new Problem(423,'OWNERSHIP_UNCONFIRMED')
    }
    if (markers.some((m) => m.receipt !== except && m.receipt !== parent?.id && overlaps(m.area, area)))
      throw new Problem(423, 'WORKSPACE_LOCKED')
    return area
  }
  reserve(root: string, id: string, parent?:GroupLease) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const area = this.check(root,undefined,parent)
      const m = { area, owner: this.owner, receipt: id, epoch: randomUUID(), ...(parent?{parent}:{}) }
      this.db.prepare('INSERT INTO owners VALUES (?,?,?)').run(id, JSON.stringify(m), hashBody(m))
      this.db.exec('COMMIT')
      return m.epoch
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      registryError(e)
    }
  }
  assert(id: string, epoch: string, root: string) {
    if(m7){
      isolateProject(root)
      const markers=this.markers()
      return this.fence('assert',markers,describe(root),id,epoch,markers.find(m=>m.receipt===id)?.parent)
    }
    const m = this.markers().find((x) => x.receipt === id)
    if (
      !m ||
      m.epoch !== epoch ||
      m.owner !== this.owner ||
      hashBody(m.area) !== hashBody(this.check(root, id,m.parent))
    )
      throw new Problem(423, 'OWNERSHIP_UNCONFIRMED')
  }
  release(id: string, epoch: string) {
    if(m7){
      this.db.exec('BEGIN IMMEDIATE')
      try{
        const markers=this.markers()
        this.fence('release',markers,undefined,id,epoch)
        const marker=markers.find(m=>m.receipt===id)!
        const deleted=this.db.prepare('DELETE FROM owners WHERE id=? AND digest=?').run(id,hashBody(marker))
        if(deleted.changes!==1)throw new Problem(423,'OWNERSHIP_UNCONFIRMED')
        this.db.exec('COMMIT')
        return
      }catch(e){
        if(this.db.isTransaction)this.db.exec('ROLLBACK')
        registryError(e)
      }
    }
    if(id.startsWith('batch-')&&this.markers().some(m=>m.parent?.id===id))
      throw new Problem(423,'WORKSPACE_LOCKED')
    const m = this.markers().find((x) => x.receipt === id)
    if (!m || m.owner !== this.owner || m.epoch !== epoch) throw new Problem(423, 'OWNERSHIP_UNCONFIRMED')
    try {
      this.db.prepare('DELETE FROM owners WHERE id=? AND digest=?').run(id, hashBody(m))
    } catch (err) { registryError(err) }
  }
}

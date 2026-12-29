import { DatabaseSync } from 'node:sqlite'
import { existsSync, readdirSync, lstatSync, readFileSync, renameSync, writeFileSync, copyFileSync, constants, realpathSync } from 'node:fs'
import { openSync,closeSync,fsyncSync,fstatSync } from 'node:fs'
import { join,relative } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { Problem, id } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import { magic, schema, readerProtection } from './database.ts'
import type { Journal } from './journal.ts'
import { matchesCodeBackup } from './code-backup.ts'
import { registryPath, registryCompatible, type Ownership } from './ownership.ts'
import type { Group, Receipt as FileReceipt } from './file-operations.ts'
import type { Backup } from './file-manifest.ts'
import { m7 } from './rust-host.ts'
import {requireProfileEngine} from './native-cutover.ts'
import { inspectProfile,storageDb } from './rust-storage.ts'

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Problem(503,'TRANSFER_FAILED')
}

function readDb(path:string,mode:'probe'|'snapshot'|'report'='probe') {
  return m7?storageDb(path,mode):new DatabaseSync(path,{readOnly:true})
}

function instance(home:string,registry:string){
  requireProfileEngine(home)
  const path=join(home,'instance.sqlite')
  if(!m7)return new DatabaseSync(path)
  if(readdirSync(home).some(name=>/^profile\.v\d+/i.test(name)&&!['profile.v1','profile.v2'].includes(name)))
    throw new Problem(503,'M7_PROFILE_PRESERVE')
  if(!existsSync(path))inspectProfile(home,undefined,registry)
  return storageDb(path,'instance')
}

function plain(path:string){
  if(!m7)return
  const st=lstatSync(path)
  requireValid(st.isFile()&&st.nlink===1&&!relative(path,realpathSync.native(path)))
}

function cleanSnapshot(path:string){
  if(!m7)return
  plain(path)
  for(const suffix of ['-wal','-shm','-journal'])
    requireValid(!lstatSync(path+suffix,{throwIfNoEntry:false}))
}

// Do not publish a durable stage marker before the corresponding bytes
// have reached the filesystem. Only flush the newly created sibling itself.
function flushSnapshot(path:string) {
  if(!m7)return
  cleanSnapshot(path)
  const before=lstatSync(path,{bigint:true})
  const fd=openSync(path,'r+')
  try{
    const opened=fstatSync(fd,{bigint:true})
    requireValid(opened.dev===before.dev&&opened.ino===before.ino&&opened.nlink===1n)
    fsyncSync(fd)
  }finally{closeSync(fd)}
}

// SQLite holds the binary originals, including every file in a moved tree.
// Check both the envelope and its binding to the approved per-file manifest.
function inspectBackup(r:FileReceipt, data:Backup|null) {
  if(r.backupExpiredAt) {
    requireValid(data===null&&!['partial','pending'].includes(r.state))
    return
  }
  requireValid(Array.isArray(data)&&hashBody(data)===r.backupHash)
  const expected=r.plan.kind==='move'?r.plan.items.filter(x=>x.type==='F'):[{...r.plan.before,suffix:''}]
  requireValid(data.length===expected.length)
  for(const [index,item] of expected.entries()){
    const row=data[index]
    requireValid(row?.suffix===item.suffix)
    if(item.bytes===null)requireValid(row.data===null&&item.sha256===null)
    else{
      requireValid(typeof row.data==='string')
      const bytes=Buffer.from(row.data,'base64')
      requireValid(bytes.length===item.bytes&&bytes.toString('base64')===row.data&&sha(bytes)===item.sha256)
    }
  }
}

type Hold={root:string;epoch:string;parent?:string;rootId?:string}
type TransferFence={id:string;operationHash:string}
type Entry={id:string;kind:string;state:string;version:number;members?:string[];backup?:'verified'|'retired'|'not-created'}
type Marker=ReturnType<Ownership['markers']>[number]
type CodeStamp=Pick<Journal,'id'|'runId'|'root'|'version'|'epoch'>&{recordDigest:string}
type Tracked=Map<string,FileReceipt|Group|CodeStamp>
const incomplete=(state:string)=>['preparing','pending','partial','undoing'].includes(state)

function inspectCodeBackup(home:string,r:Journal):NonNullable<Entry['backup']> {
  if(r.backupExpiredAt){
    requireValid(!incomplete(r.state))
    return 'retired'
  }
  if(!r.backupHash) {
    requireValid(['preparing','aborted_before_write'].includes(r.state)&&
      r.operations.every(o=>!o.intent&&!o.applied&&!o.restored))
    return 'not-created'
  }
  const parent=join(home,'backups')
  const file=join(parent,r.id+'.json')
  const st=lstatSync(file)
  requireValid(lstatSync(parent).isDirectory()&&st.isFile()&&st.nlink===1&&st.size<=8*1024*1024)
  const data=readFileSync(file)
  requireValid(sha(data)===r.backupHash&&matchesCodeBackup(r,data.toString('utf8')))
  return 'verified'
}

// Read the registry independently. Never create it or repair a missing lock
// from a profile copy. A child marker must name the same live parent epoch.
function inspectOwnership(home:string,dir:string,holds:Map<string,Hold>,records:Tracked) {
  const path=join(dir,'registry.sqlite')
  if(!records.size&&!existsSync(path)&&!existsSync(join(dir,'initialized')))return true
  if(!existsSync(join(dir,'initialized'))||!existsSync(path))return false
  const st=lstatSync(path)
  if(!lstatSync(dir).isDirectory()||!st.isFile()||st.nlink!==1)return false
  const db=readDb(path)
  try {
    db.exec('BEGIN')
    if(m7){
      const sentinel=join(dir,'initialized')
      plain(sentinel)
      if(lstatSync(sentinel).size!==1||readFileSync(sentinel,'ascii')!=='1'||!registryCompatible(db))return false
    }
    const owner=hashBody([readFileSync(join(home,'profile.v2'),'utf8'),realpathSync.native(home).toLowerCase()])
    for(const c of db.prepare('SELECT id,revision,digest FROM checkpoints WHERE owner=?').iterate(owner)) {
      const key=String(c.id)
      const r=records.get(key)
      if(!r?.version||!Number.isSafeInteger(c.revision)||r.version<Number(c.revision)||
          (r.version===Number(c.revision)&&('recordDigest' in r?r.recordDigest:hashBody(r))!==c.digest))
        return false
    }
    const found=new Set<string>()
    for(const row of db.prepare('SELECT * FROM owners').iterate()){
      const m:Marker=JSON.parse(String(row.record))
      if(row.id!==m.receipt||row.digest!==hashBody(m))return false
      if(m.owner!==owner)continue
      const expected=holds.get(m.receipt)
      if(!expected) {
        // A terminal record may be between commit and lock release. The
        // compatible reader can reconcile it, but never guess an unknown ID.
        const entry=records.get(m.receipt)
        if(!entry)return false
        if('recordDigest' in entry&&(entry.epoch!==m.epoch||entry.root!==m.area.root))return false
        continue
      }
      if(m.epoch!==expected.epoch||m.area.root!==expected.root||
        (expected.rootId&&m.area.lineage[0]!==expected.rootId)||m.parent?.id!==expected.parent||
        (m.parent&&holds.get(m.parent.id)?.epoch!==m.parent.epoch))return false
      found.add(m.receipt)
    }
    return found.size===holds.size
  } finally {db.close()}
}

function inspectFiles(db:DatabaseSync,home:string,dir:string,unresolved:string[]) {
  const inventory:Entry[]=[],recovery:TransferFence[]=[]
  const records:Tracked=new Map(),holds=new Map<string,Hold>()
  const object=db.prepare('SELECT data FROM objects WHERE kind=? AND key=?')
  const request=db.prepare("SELECT data FROM requests WHERE owner='pc' AND key=?")
  const claim=(key:string)=>{
    const data=request.get(key)?.data
    if(data===undefined)return
    const r=JSON.parse(String(data))
    requireValid(r.key===key)
    return r
  }
  const lookupRun=db.prepare('SELECT data FROM runs WHERE id=?')
  for(const row of db.prepare("SELECT key,data FROM objects WHERE kind='receipt' ORDER BY key").iterate()){
    const r:Journal=JSON.parse(String(row.data))
    requireValid(r.id===row.key&&id.safeParse(r.id).success&&id.safeParse(r.runId).success&&
      id.safeParse(r.epoch).success&&Number.isSafeInteger(r.version)&&r.version>0&&
      Array.isArray(r.operations)&&r.operations.length&&typeof r.root==='string'&&
      (incomplete(r.state)||['applied','aborted_before_write','failed_rolled_back','partially_undone',
        'undone','recovered_with_changes'].includes(r.state)))
    const backup=inspectCodeBackup(home,r)
    if(incomplete(r.state)){
      const parent=lookupRun.get(r.runId)
      requireValid(parent)
      const run=JSON.parse(String(parent.data))
      requireValid(run.id===r.runId&&run.receiptId===r.id&&run.receiptState===r.state&&
        run.decisionHash===r.decision&&run.input.dir===r.root)
      if(r.request){
        const prior=claim(r.request)
        requireValid(prior?.status==='accepted'&&prior.runId===r.runId&&
          ((prior.action==='apply'&&prior.target===r.runId)||
           (['undo','recover'].includes(prior.action)&&prior.target===r.id)))
      }
      if(r.applyRequest){
        const accepted=claim(r.applyRequest)
        requireValid(accepted?.action==='apply'&&accepted.target===r.runId&&accepted.runId===r.runId&&
          (!accepted.result?.id||accepted.result.id===r.id))
      }
      unresolved.push(r.id)
      recovery.push({id:r.id,operationHash:hashBody([r.id,r.epoch])})
      holds.set(r.id,{root:r.root,epoch:r.epoch})
    }
    records.set(r.id,{id:r.id,runId:r.runId,version:r.version,root:r.root,epoch:r.epoch,recordDigest:hashBody(r)})
    inventory.push({id:r.id,kind:'code',state:r.state,version:r.version,backup})
  }
  for(const row of db.prepare("SELECT key,data FROM objects WHERE kind='file-receipt' ORDER BY key").iterate()){
    const r:FileReceipt=JSON.parse(String(row.data))
    requireValid(r.id===row.key&&r.id.startsWith('file-')&&id.safeParse(r.id.slice(5)).success&&
      Number.isSafeInteger(r.version)&&r.version>0&&['move','binary','remove'].includes(r.plan.kind)&&
      ['pending','partial','applied','undone','aborted','kept'].includes(r.state))
    const backup=object.get('file-backup',r.id)
    requireValid(backup)
    inspectBackup(r,JSON.parse(String(backup.data)))
    if(r.request){
      const prior=claim(r.request)
      requireValid(prior?.result?.receiptId===r.id&&['local-files','offline-file-recovery'].includes(prior.action))
    }
    records.set(r.id,r)
    if(['pending','partial'].includes(r.state)){
      requireValid(id.safeParse(r.epoch).success)
      unresolved.push(r.id)
      recovery.push({id:r.id,operationHash:hashBody([r.id,r.epoch])})
      holds.set(r.id,{root:r.plan.root,rootId:r.plan.rootId,epoch:r.epoch})
    }
    inventory.push({id:r.id,kind:r.plan.kind,state:r.state,version:r.version,backup:r.backupExpiredAt?'retired':'verified'})
  }
  requireValid(!db.prepare("SELECT 1 FROM objects b WHERE b.kind='file-backup' AND NOT EXISTS "+
    "(SELECT 1 FROM objects r WHERE r.kind='file-receipt' AND r.key=b.key) LIMIT 1").get())
  for(const row of db.prepare("SELECT key,data FROM objects WHERE kind='file-group' ORDER BY key").iterate()){
    const g:Group=JSON.parse(String(row.data)),key='batch-'+g.id
    requireValid(g.id===row.key&&id.safeParse(g.id).success&&g.keys.length===g.paths.length&&
      (!g.originalPlans||g.originalPlans.length===g.keys.length))
    records.set(key,g)
    if(g.pending){
      const prior=claim(g.pending)
      requireValid(g.lease&&prior?.status==='accepted'&&prior.result?.group===g.id&&
        ['pc-file-group','pc-group-resume','pc-group-stop','pc-group-undo'].includes(prior.action))
    }
    if(g.lease){
      requireValid(g.lease.id===key&&id.safeParse(g.lease.epoch).success&&(!g.closedAt||!!g.undo))
      unresolved.push(key)
      holds.set(key,{root:g.root,epoch:g.lease.epoch})
      if(g.pending)recovery.push({id:key,operationHash:hashBody([key,g.lease.epoch,g.pending])})
    }
    const members:string[]=[]
    for(const [i,k] of g.keys.entries()){
      const prior=claim(k)
      if(!prior){
        requireValid(g.state!=='complete')
        continue
      }
      const file=records.get(prior.result?.receiptId)
      requireValid(prior.action==='local-files'&&file&&'plan' in file&&file.plan.root===g.root&&
        hashBody(file.plan.paths)===hashBody(g.paths[i])&&(!g.originalPlans||
        g.originalPlans[i]===hashBody([file.plan,file.backupHash])))
      members.push(file.id)
      const hold=holds.get(file.id)
      if(g.lease&&hold){
        requireValid(!hold.parent)
        hold.parent=key
      }
    }
    if(g.codeKey&&g.run){
      const applied=claim(g.codeKey)
      if(applied){
        requireValid(applied.action==='apply'&&applied.runId===g.run&&applied.target===g.run)
        const run=db.prepare('SELECT data FROM runs WHERE id=?').get(g.run)
        requireValid(run)
        const codeId=applied.result?.id??JSON.parse(String(run.data)).receiptId
        const code=records.get(codeId)
        requireValid(code&&'recordDigest' in code&&code.id===codeId&&code.runId===g.run&&code.root===g.root)
        members.unshift(code.id)
        const hold=holds.get(code.id)
        if(g.lease&&hold){
          requireValid(!hold.parent)
          hold.parent=key
        }
      }
    }
    inventory.push({id:key,kind:'group',state:g.undo?'undo-'+g.undo.state:g.state,version:g.version??0,members})
  }
  const ownershipConfirmed=inspectOwnership(home,dir,holds,records)
  return {inventory,recovery,ownershipConfirmed}
}

// A compatible reader may transfer an interrupted profile. Never attach to
// the user's worktree here. The existing marker remains owned by this DB.
function inspectCopy(db: DatabaseSync, home: string, registry:string) {
  plain(join(home,'profile.v2'))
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
      if(row.kind==='profile-compatibility'){
        const required=JSON.parse(String(row.data)).protection
        if(row.key!=='reader'||!Number.isSafeInteger(required)||required<1||required>readerProtection)
          throw new Problem(503,'RECOVERY_READER_REQUIRED')
      }
    }
  }
  return { digest: h.digest('hex'), unresolved,...inspectFiles(db,home,registry,unresolved) }
}

// The backup and active copy have equal logical records before and after
// the atomic switch. Never switch backwards based on a missing stage file.
export function openTransfers(home:string) {
  const files = readdirSync(home)
  const keys = new Set<string>()
  for (const file of files) {
    const match = /^transfer-([a-f0-9-]{36})-(?:backup|verified|switched|confirmed)\.json$/.exec(file)
    if(match)plain(join(home,file))
    if (match) keys.add(match[1])
  }
  return [...keys].filter(key=>!files.includes('transfer-'+key+'-confirmed.json')).sort()
}
// Only a transfer containing an in-flight code or file operation needs this
// additional gate. A newer lease on the same receipt belongs to a later
// operation and must remain recoverable through the normal PC interface.
export function assertTransferredFiles(home:string,db:DatabaseSync) {
  const read=db.prepare('SELECT data,digest FROM objects WHERE kind=? AND key=?')
  for(const file of readdirSync(home)){
    if(!/^transfer-[a-f0-9-]{36}-confirmed\.json$/.test(file))continue
    plain(join(home,file))
    const stage=JSON.parse(readFileSync(join(home,file),'utf8'))
    for(const {id,operationHash} of (stage.recovery??[]) as TransferFence[]){
      const group=id.startsWith('batch-')
      const row=read.get(group?'file-group':id.startsWith('file-')?'file-receipt':'receipt',group?id.slice(6):id)
      requireValid(row&&sha(String(row.data))===row.digest)
      const r=JSON.parse(String(row.data))
      const pending=group?!!r.pending:incomplete(r.state)
      if(pending&&hashBody(group?[id,r.lease?.epoch,r.pending]:[id,r.epoch])===operationHash)
        throw new Problem(503,'FILE_RECOVERY_REQUIRED')
    }
  }
}

function reportHeader(home:string){
  const path=join(home,'canvas.sqlite')
  const base={mode:'recovery_only',pending:openTransfers(home),reader:schema}
  if(!existsSync(path))return {...base,reason:'DATABASE_MISSING',advice:'원본 DB가 필요합니다. 사본을 자동 활성화하지 않습니다.'}
  const db=readDb(path,'report')
  try{
    const version=Number(db.prepare('PRAGMA user_version').get()?.user_version)
    if(db.prepare('PRAGMA application_id').get()?.application_id!==magic||version!==schema)
      return {...base,version,reason:'RECOVERY_READER_REQUIRED',
        advice:'스키마 '+version+'을 지원하는 기존 DayDream 판독기로 미완료 기록을 먼저 복구하세요.'}
    return {...base,version}
  }finally{db.close()}
}

export function databaseReport(home:string, resume?:string, registry=registryPath) {
  // A missing lock must not be created just to identify a newer profile.
  if(m7&&!existsSync(join(home,'instance.sqlite'))){
    const first=reportHeader(home)
    if('reason' in first)return first
  }
  const lock=instance(home,registry)
  try {
    lock.exec('BEGIN EXCLUSIVE')
    requireProfileEngine(home)
    const base=reportHeader(home)
    if('reason' in base)return base
    const {pending,version}=base
    const db=readDb(join(home,'canvas.sqlite'))
    try {
      const info=inspectCopy(db,home,registry)
      if(!info.ownershipConfirmed){
        if(resume)throw new Problem(423,'OWNERSHIP_UNCONFIRMED')
        return {...base,version,...info,reason:'OWNERSHIP_UNCONFIRMED',
          advice:'코드·파일·묶음 작업의 소유권과 잠금 기록을 확인하세요. 다른 프로필의 사본은 활성화할 수 없습니다.'}
      }
      const key=pending[0]
      if (!key) {
        if(resume)throw new Problem(409,'TRANSFER_STALE')
        return {...base,version,...info}
      }
      if(pending.length!==1)throw new Problem(409,'TRANSFER_AMBIGUOUS')
      const stem=join(home,'transfer-'+key+'-')
      const stages:string[]=[]
      for(const stage of ['backup','verified','switched']) {
        const file=stem+stage+'.json'
        if (!existsSync(file)) break
        plain(file)
        const entry=JSON.parse(readFileSync(file,'utf8'))
        if(entry.key!==key||entry.stage!==stage||entry.confirm!==info.digest)
          throw new Problem(409,'TRANSFER_AMBIGUOUS')
        stages.push(stage)
      }
      if (!stages.length || (stages.length<3 && existsSync(stem+'switched.json')))
        throw new Problem(409,'TRANSFER_AMBIGUOUS')
      const backup=readDb(stem+'source.sqlite','snapshot')
      try {
        const prior=inspectCopy(backup,home,registry)
        if (!prior.ownershipConfirmed||prior.digest!==info.digest)throw new Problem(409,'TRANSFER_AMBIGUOUS')
      } finally { backup.close() }
      const confirm=hashBody(['keep-active-copy',key,stages,info.digest])
      if(!resume) return {...base,version,...info,stages,confirm,action:'현재 활성 DB를 유지하고 중단된 전환 종료'}
      if(resume!==confirm)throw new Problem(409,'TRANSFER_STALE')
      writeFileSync(stem+'confirmed.json',JSON.stringify({key,stage:'confirmed',confirm:info.digest,
        reconciled:true,stages,recovery:info.recovery}),{flag:'wx',flush:true})
      return {...base,pending:[],version,...info,keptActive:true}
    } finally {db.close()}
  } finally {lock.close()}
}

export function transferProfile(home: string, confirm?: string, boundary?: (stage: string) => void, registry=registryPath) {
  const lock = instance(home,registry)
  const active = join(home, 'canvas.sqlite')
  const key = randomUUID()
  const stage = (stage: string, recovery?:TransferFence[]) => {
    writeFileSync(
      join(home, 'transfer-' + key + '-' + stage + '.json'),
      JSON.stringify({ key, stage, confirm, recovery }),
      { flag: 'wx', flush: true },
    )
    boundary?.(stage)
  }
  try {
    lock.exec('BEGIN EXCLUSIVE')
    requireProfileEngine(home)
    if(openTransfers(home).length)throw new Problem(503,'DATABASE_RECOVERY_ONLY')
    const probe = readDb(active)
    const info = (() => {
      try {
        return inspectCopy(probe, home,registry)
      } finally {
        probe.close()
      }
    })()
    if (!confirm) return info
    if(!info.ownershipConfirmed)throw new Problem(423,'OWNERSHIP_UNCONFIRMED')
    if (confirm !== info.digest) throw new Problem(409, 'TRANSFER_STALE')
    const prior = join(home, 'transfer-' + key + '-source.sqlite')
    const temp = join(home, 'transfer-' + key + '-next.sqlite')
    const original = m7?storageDb(active,'transfer'):new DatabaseSync(active)
    try {
      if (original.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete')
        throw new Problem(409, 'DATABASE_BUSY')
      original.prepare('VACUUM INTO ?').run(prior)
    } finally {
      original.close()
    }
    flushSnapshot(prior)
    stage('backup')
    const verify = (file: string) => {
      const db = readDb(file,file===active?'probe':'snapshot')
      try {
        const match=inspectCopy(db,home,registry)
        if (!match.ownershipConfirmed||match.digest!==info.digest) throw new Problem(503, 'TRANSFER_FAILED')
      } finally {
        db.close()
      }
    }
    if(m7)verify(prior)
    copyFileSync(prior, temp, constants.COPYFILE_EXCL)
    flushSnapshot(temp)
    verify(temp)
    stage('verified')
    if(m7)verify(prior)
    verify(active)
    verify(temp)
    cleanSnapshot(active)
    cleanSnapshot(temp)
    renameSync(temp, active)
    stage('switched')
    verify(active)
    stage('confirmed',info.recovery)
    return { ...info, backup: prior }
  } finally {
    lock.close()
  }
}

import { DatabaseSync } from 'node:sqlite'
import { existsSync, readdirSync, lstatSync, readFileSync, renameSync, writeFileSync, copyFileSync, constants } from 'node:fs'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { Problem, id } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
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
      if (r.backupHash && !r.backupExpiredAt) {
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

// The backup and active copy have equal logical records before and after
// the atomic switch. Never switch backwards based on a missing stage file.
export function openTransfers(home:string) {
  const files = readdirSync(home)
  const keys = new Set<string>()
  for (const file of files) {
    const match = /^transfer-([a-f0-9-]{36})-(?:backup|verified|switched|confirmed)\.json$/.exec(file)
    if (match) keys.add(match[1])
  }
  return [...keys].filter(key=>!files.includes('transfer-'+key+'-confirmed.json')).sort()
}
export function databaseReport(home:string, resume?:string) {
  const lock=new DatabaseSync(join(home,'instance.sqlite'))
  try {
    lock.exec('BEGIN EXCLUSIVE')
    const path=join(home,'canvas.sqlite')
    const pending=openTransfers(home)
    const base={mode:'recovery_only',pending,reader:schema}
    if (!existsSync(path)) return {...base,reason:'DATABASE_MISSING',advice:'원본 DB가 필요합니다. 사본을 자동 활성화하지 않습니다.'}
    const db=new DatabaseSync(path,{readOnly:true})
    try {
      const version=Number(db.prepare('PRAGMA user_version').get()?.user_version)
      if(db.prepare('PRAGMA application_id').get()?.application_id!==magic||version!==schema)
        return {...base,version,reason:'RECOVERY_READER_REQUIRED',
          advice:'스키마 '+version+'을 지원하는 기존 DayDream 판독기로 미완료 기록을 먼저 복구하세요.'}
      const info=inspectCopy(db,home)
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
        const entry=JSON.parse(readFileSync(file,'utf8'))
        if(entry.key!==key||entry.stage!==stage||entry.confirm!==info.digest)
          throw new Problem(409,'TRANSFER_AMBIGUOUS')
        stages.push(stage)
      }
      if (!stages.length || (stages.length<3 && existsSync(stem+'switched.json')))
        throw new Problem(409,'TRANSFER_AMBIGUOUS')
      const backup=new DatabaseSync(stem+'source.sqlite',{readOnly:true})
      try {
        if (inspectCopy(backup,home).digest!==info.digest)throw new Problem(409,'TRANSFER_AMBIGUOUS')
      } finally { backup.close() }
      const confirm=hashBody(['keep-active-copy',key,stages,info.digest])
      if(!resume) return {...base,version,...info,stages,confirm,action:'현재 활성 DB를 유지하고 중단된 전환 종료'}
      if(resume!==confirm)throw new Problem(409,'TRANSFER_STALE')
      writeFileSync(stem+'confirmed.json',JSON.stringify({key,stage:'confirmed',confirm:info.digest,
        reconciled:true,stages}),{flag:'wx',flush:true})
      return {...base,pending:[],version,...info,keptActive:true}
    } finally {db.close()}
  } finally {lock.close()}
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
    if(openTransfers(home).length)throw new Problem(503,'DATABASE_RECOVERY_ONLY')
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

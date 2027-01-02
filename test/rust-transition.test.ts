import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { m7 } from '../daemon/rust-host.ts'
import { storageDb } from '../daemon/rust-storage.ts'
import { databaseReport, transferProfile } from '../daemon/transition.ts'

function fixture(t: TestContext) {
  const home=mkdtempSync(join(import.meta.dirname,'ac-transition-'))
  t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100}))
  const file=join(home,'canvas.sqlite'),registry=join(home,'private-owners')
  const db=storageDb(file,'create')
  try{
    const profile=String(db.prepare('SELECT id FROM profile').get()?.id)
    writeFileSync(join(home,'profile.v2'),profile)
    writeFileSync(join(home,'profile.v1'),'ac-v2\n')
  }finally{db.close()}
  const transfer=(confirm?:string,stage?:(name:string)=>void)=>transferProfile(home,confirm,stage,registry)
  const report=(resume?:string)=>databaseReport(home,resume,registry)
  return {home,file,transfer,report}
}

test('M7 transfer keeps a verified backup and requires current confirmation',{skip:!m7},t=>{
  const {home,file,report,transfer}=fixture(t)
  const current=transfer()
  assert.throws(()=>transfer('stale'),/TRANSFER_STALE/)
  const migrated=transfer(current.digest)
  assert.ok('backup' in migrated&&typeof migrated.backup==='string')
  assert.deepEqual(transfer(),current)
  assert.deepEqual(report().pending,[])
  assert.equal(existsSync(migrated.backup),true)
  const db=storageDb(file,'transfer')
  try{
    assert.throws(()=>db.prepare('DELETE FROM profile').run())
    assert.throws(()=>db.prepare('VACUUM INTO ?').run(migrated.backup))
    const other=join(home,'transfer-'+randomUUID()+'-next.sqlite')
    assert.throws(()=>db.prepare('VACUUM INTO ?').run(other))
    assert.equal(existsSync(other),false)
  }finally{db.close()}
})

test('M7 report reads newer versions without initializing any files',{skip:!m7},t=>{
  const {home,file,report,transfer}=fixture(t)
  const future=new DatabaseSync(file)
  try{future.exec('PRAGMA user_version=99')}finally{future.close()}
  const before=readFileSync(file),names=readdirSync(home)
  const result=report()
  assert.ok('reason' in result&&result.reason==='RECOVERY_READER_REQUIRED')
  assert.throws(()=>transfer())
  assert.deepEqual(readFileSync(file),before)
  assert.deepEqual(readdirSync(home),names)
})

test('M7 refuses interrupted transfer reconciliation after backup mutation',{skip:!m7},t=>{
  const {home,file,report,transfer}=fixture(t)
  const info=transfer()
  assert.throws(()=>transfer(info.digest,s=>{
    if(s==='verified')throw Error('stop')
  }),/^Error: stop$/)
  const pending=report()
  assert.ok('confirm' in pending&&pending.confirm)
  const active=readFileSync(file)
  const backup=readdirSync(home).find(n=>n.endsWith('-source.sqlite'))
  assert.ok(backup)
  const damaged=new DatabaseSync(join(home,backup))
  try{damaged.exec("UPDATE profile SET id='different'")}finally{damaged.close()}
  assert.throws(()=>report(pending.confirm))
  assert.deepEqual(readFileSync(file),active)
  assert.equal(readdirSync(home).some(n=>n.endsWith('-confirmed.json')),false)
})

test('M7 transfer takes the instance lock and refuses a sidecar on the replacement',{skip:!m7},t=>{
  const {home,file,transfer}=fixture(t)
  const snapshot=transfer()
  const lock=storageDb(join(home,'instance.sqlite'),'instance')
  try{
    lock.exec('BEGIN EXCLUSIVE')
    assert.throws(()=>transfer(snapshot.digest),{errcode:5})
    assert.equal(readdirSync(home).some(n=>n.startsWith('transfer-')),false)
  }finally{lock.close()}
  let active:Buffer|undefined
  assert.throws(()=>transfer(snapshot.digest,stage=>{
    if(stage!=='verified')return
    active=readFileSync(file)
    const next=readdirSync(home).find(n=>n.endsWith('-next.sqlite'))
    assert.ok(next)
    writeFileSync(join(home,next+'-wal'),'blocked',{flag:'wx'})
  }),/M7_PROFILE_PRESERVE/)
  assert.deepEqual(readFileSync(file),active)
  assert.equal(readdirSync(home).some(n=>n.endsWith('-switched.json')),false)
})

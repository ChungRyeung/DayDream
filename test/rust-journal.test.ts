import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {mkdir,mkdtemp,rm,writeFile,lstat,link,unlink,readFile} from 'node:fs/promises'
import {sha} from '../shared/local.ts'
import {execution,executionSync,hostStats,m7,originalWrites} from '../daemon/rust-host.ts'
import {rustBackup} from '../daemon/rust-backup.ts'

const opts={skip:!m7}
test('M7 · control plane checks final generation, queued input, evidence and one claim',opts,async()=>{
  const approval={stateVersion:2,generation:1,reviewHash:'hash',acceptExisting:'explicit'}
  const review={...approval,expiry:Date.now()+30000,policyHash:'current'}
  const base={policy:'current',state:'waiting_approval',version:2,queued:false,
    review,approval,requested:'same'}
  const gate=(update:object)=>executionSync('journal.approve',{...base,...update})
  assert.equal(gate({}),'claim')
  assert.equal(gate({decision:'same',receipt:'one',state:'applying',version:3}),'link')
  for(const invalid of [{queued:true},{version:3},{decision:'other',receipt:'one'},
    {state:'applied'},{receipt:'one'},{review:{...review,expiry:0}},
    {review:{...review,generation:2}},{approval:{...approval,reviewHash:'other'}},
    {approval:{...approval,acceptExisting:undefined}},{policy:'changed'}])
    assert.throws(()=>gate(invalid),/STALE_APPROVAL/)
  await assert.rejects(execution('journal.guard',{last:Date.now()-61000,repository:'r',expected:'r'},0),/NO_PROGRESS/)
  await assert.rejects(execution('journal.guard',{last:Date.now(),repository:'r',expected:'s'},0),/REPOSITORY_CHANGED/)
})

test('M7 · 256 approval snapshots match the compatible approval predicate',opts,async()=>{
  for(let flags=0;flags<256;flags++){
    const yes=(bit:number)=>!!(flags&bit)
    const v={
      version:yes(1)?1:2,queued:yes(2),state:yes(4)?'waiting_approval':'rejected',
      policy:yes(8)?'p':'q',requested:'decision',
      approval:{stateVersion:1,generation:4,reviewHash:'r',acceptExisting:'agree'},
      review:{policyHash:'p',generation:yes(16)?4:5,reviewHash:yes(32)?'r':'s',
        acceptExisting:yes(64)?'agree':undefined,expiry:yes(128)?Date.now()+10000:0}
    }
    const a=v.approval,r=v.review
    const legacy=!v.queued&&v.state==='waiting_approval'&&v.version===a.stateVersion&&
      r.generation===a.generation&&r.policyHash===v.policy&&r.reviewHash===a.reviewHash&&
      r.acceptExisting===a.acceptExisting&&Date.now()<r.expiry
    const rust=await execution('journal.approve',v,0).catch((error:Error)=>error.message)
    assert.equal(rust,legacy?'claim':'STALE_APPROVAL',String(flags))
  }
})

test('M7 · locked snapshot, partial Undo and observation-bound keep',opts,async()=>{
  const snapshot={version:4,requested:4,state:'partially_undone',action:'undo',left:['other'],expired:false}
  const decide=(p:object)=>execution('journal.restore',{...snapshot,...p},0)
  assert.deepEqual(await decide({}),['other'])
  for(const groups of [[],['done'],['other','other']])
    await assert.rejects(decide({groups}),/INVALID_GROUP/)
  await assert.rejects(decide({requested:3}),/STALE_RECEIPT/)
  await assert.rejects(decide({expired:true}),/BACKUP_EXPIRED/)
  for(const action of ['recover','confirm-kept']){
    const p={action,state:'partial',actual:'snapshot'}
    await assert.rejects(decide({...p,observation:'old'}),/STALE_OBSERVATION/)
    assert.deepEqual(await decide({...p,observation:'snapshot'}),[])
  }
})

test('M7 · recompute legacy v2 directory IDs and refuse swapped parents or escaped roots',opts,async t=>{
  const root=await mkdtemp(join(import.meta.dirname,'m7-root-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const sub=join(root,'테스트')
  await mkdir(sub)
  process.env.DAYDREAM_M6_ROOT=root
  assert.throws(()=>originalWrites(root),/M6_PROJECT_REQUIRED/)
  assert.throws(()=>originalWrites(import.meta.dirname),/M6_PROJECT_REQUIRED/)
  originalWrites(sub)
  const dirs=await Promise.all([root,sub].map(async path=>{
    const s=await lstat(path,{bigint:true})
    return [path,String(s.dev),String(s.ino)]
  }))
  const selected=['a.md','테스트/b.txt'],git={branch:null,index:'stage'}
  const capture=()=>execution('repository',{root,selected,git:JSON.stringify(git)},0)
  const expected=sha(JSON.stringify([dirs,selected,git]))
  assert.equal(await capture(),expected)
  await assert.rejects(execution('repository',{root,selected:['../file'],git:'null'},0),/UNSAFE_PATH/)
  const {rename}=await import('node:fs/promises')
  await rename(sub,join(root,'saved'))
  await mkdir(sub)
  assert.notEqual(await capture(),expected)
})

test('M7 · immutable creation and verified read reject damage, duplicate names and linked backups',opts,async t=>{
  const temp=await mkdtemp(join(import.meta.dirname,'m7-backup-'))
  t.after(()=>rm(temp,{recursive:true,force:true}))
  const folder=join(temp,'backups')
  await mkdir(folder)
  const id=randomUUID(),path=join(folder,id+'.json'),copy=join(temp,'extra')
  const data=JSON.stringify({id,changes:'사용자 저장'.repeat(18000)})+'\n'
  const digest=sha(data)
  await rustBackup(folder,id,digest,data)
  assert.equal(hostStats().attached,0)
  assert.equal((await rustBackup(folder,id,digest)).toString(),data)
  assert.equal(hostStats().attached,0)
  await assert.rejects(rustBackup(folder,id,digest,data),/BACKUP_CHANGED/)
  await link(path,copy)
  await assert.rejects(rustBackup(folder,id,digest),/BACKUP_CHANGED/)
  await unlink(copy)
  assert.equal(await readFile(path,'utf8'),data)
  await writeFile(path,'damaged')
  await assert.rejects(rustBackup(folder,id,digest),/BACKUP_CHANGED/)
  await assert.rejects(rustBackup(folder,'../other',digest,data),/BACKUP_CHANGED/)
})

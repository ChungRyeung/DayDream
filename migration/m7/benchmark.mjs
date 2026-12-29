// Run from a Windows checkout containing the pinned binaries.
// No production DB, project or credentials. Report Node-only RSS explicitly.
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
import {m7} from '../../daemon/rust-host.ts'
import {storageDb} from '../../daemon/rust-storage.ts'

const temp=mkdtempSync(join(tmpdir(),'dd-m7-bench-'))
try{
  const file=join(temp,'instance.sqlite')
  const db=m7?storageDb(file,'instance'):new DatabaseSync(file)
  try {
    db.exec('BEGIN EXCLUSIVE')
    const query=db.prepare('SELECT ? AS val')
    const read=i=>assert.equal(query.get(i).val,i)
    for(let i=0;i<40;i++)read(i)
    const samples=[]
    for(let trial=0;trial<7;trial++){
      const start=performance.now()
      for(let i=0;i<256;i++)read(i)
      samples.push(performance.now()-start)
    }
    db.exec('ROLLBACK')
    console.log(JSON.stringify({m7,medianMs:samples.sort((a,b)=>a-b)[3],nodeMaxMiB:process.resourceUsage().maxRSS/1024}))
  } finally {db.close()}
} finally {rmSync(temp,{recursive:true,force:true})}

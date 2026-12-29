// Identical pure admission checks, with and without an open profile.
// The fixture is never attached to a project and sends no external requests.
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {executionSync,m8} from '../../daemon/rust-host.ts'
import {Store} from '../../daemon/store.ts'

assert.ok(m8)
const root=mkdtempSync(join(tmpdir(),'dd-m8-meter-'))
function series(label){
  const times=[]
  for(let i=0;i<4;i++){
    const start=performance.now()
    for(let n=0;n<20;n++){
      assert.equal(executionSync('access.reserve',{pending:n,receipt:false,found:false}),true)
    }
    if(i)times.push(performance.now()-start)
  }
  console.log(JSON.stringify({label,ms:times.sort((a,b)=>a-b)[1],nodeMiB:process.resourceUsage().maxRSS/1024}))
}
try{
  series('standalone')
  const s=new Store(root)
  try{series('session')}finally{s.close()}
}finally{rmSync(root,{recursive:true,force:true})}

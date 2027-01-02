// Isolated orchestration cost, including the JS host and per-wave replies.
import assert from 'node:assert/strict'
const tasks=[
  {id:'plan',after:[]},{id:'code',after:['plan']},{id:'test',after:['plan']},
  {id:'group',after:['code','test']},{id:'review',after:['group']},
]
const native=process.argv.includes('--rust')
const api=native?await import('../../daemon/rust-host.ts'):null
async function graph(){
  const log=[]
  const visit=async id=>{log.push(id)}
  if(api)await api.driveGraph(tasks,visit)
  else{
    const done=new Map()
    function start(id){
      if(!done.has(id))done.set(id,Promise.all(tasks.find(t=>t.id===id).after.map(start)).then(()=>visit(id)))
      return done.get(id)
    }
    await Promise.all(tasks.map(t=>start(t.id)))
  }
  assert.deepEqual(log,['plan','code','test','group','review'])
}
async function main(){
  await graph()
  const start=performance.now()
  for(let i=0;i<100;i++)await graph()
  console.log(JSON.stringify({elapsed:performance.now()-start,nodePeakMiB:process.resourceUsage().maxRSS/1024}))
}
if(native)await api.inEngine('bench',new AbortController(),main)
else await main()

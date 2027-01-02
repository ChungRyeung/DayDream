import {callActivity} from '../../web/usage-activity.js'
import assert from 'node:assert/strict'
const call={runId:'a',role:'code',attempt:'r',purpose:'code',kind:'role',state:'done',retried:true}
const rows=[call,{...call,continuation:true},{...call,state:'unsent'},{...call,kind:'consult'}]
const expected=callActivity(rows)
assert.deepEqual([expected.attempts,expected.retries,expected.retryCalls,expected.followups,expected.purposes.consult,Object.values(expected.purposes).reduce((a,b)=>a+b,0)],[1,1,2,1,1,3])
const rust=process.argv.includes('--rust')
const run=rust?(await import('../../daemon/rust-rules.ts')).rustRule:(_,value)=>callActivity(value)
assert.deepEqual(await run('domain.activity',rows),expected)
const start=performance.now()
for(let i=0;i<500;i++)assert.deepEqual(await run('domain.activity',rows),expected)
console.log(JSON.stringify({elapsed:performance.now()-start,nodePeakMiB:process.resourceUsage().maxRSS/1024}))

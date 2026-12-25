import {test} from 'node:test'
import assert from 'node:assert/strict'
import {claudePlanRows} from '../daemon/usage-claude.ts'
const now=+new Date(2026,11,30,11,2)
const zone=Intl.DateTimeFormat().resolvedOptions().timeZone
test('local Claude screen accepts only session and plan rows, including year changes',()=>{
  const text=`Usage Current session█X\x1b[32m16% used\x1b[0mResets 1:50pm (${zone})
    Current week (all models)█▌X23%usedResets Jan 2, 10pm (${zone})
    Current week (other model) 72% used · 100% used`
  const [session,week,...other]=claudePlanRows(text,now)
  assert.deepEqual(other,[])
  assert.deepEqual(session,{window:300,percent:16,reached:false,reset:+new Date(2026,11,30,13,50)})
  assert.deepEqual(week,{window:10080,percent:23,reached:false,reset:+new Date(2027,0,2,22)})
})
test('missing, invalid and unsupported windows never become a false zero or a guessed reset',()=>{
  for(const text of ['Usage Current session 110% used','Usage Current week (other) 8% used',
    'Usage Current session 4% left','Usage Current session 8% used Failed to load usage data'])
    assert.deepEqual(claudePlanRows(text,now),[])
  assert.deepEqual(claudePlanRows('Usage Current session0%usedResets 1pm (Other)',now),
    [{window:300,percent:0,reached:false,reset:undefined}])
})

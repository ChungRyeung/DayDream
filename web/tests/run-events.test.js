import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recentEvents, watchChanges, readSnapshot, mergeSnapshot, lockExpiredDecision } from '../run-events.js'

test('an open PC decision expires without an event, leaves the draft and keeps close available', () => {
  const accept = {}, deny = {}, alert = {}, draft = { value:'unsent' }
  const modal = {
    open:true, dataset:{ expires:new Date(500).toISOString() }, ownerDocument:{documentElement:{lang:'en'}},
    querySelectorAll(selector) {
      assert.equal(selector, '[data-act=submit],[data-act=deny-tool]')
      return [accept,deny]
    },
    querySelector(selector) {
      return selector === '#failure' ? alert : draft
    }
  }
  assert.equal(lockExpiredDecision(modal,499),false)
  assert.equal(accept.disabled,undefined)
  assert.equal(lockExpiredDecision(modal,500),true)
  assert.ok(accept.disabled && deny.disabled)
  assert.match(alert.textContent,/expired/)
  assert.equal(draft.value,'unsent')
  delete modal.dataset.expires
  assert.equal(lockExpiredDecision(modal,600),false)
})

test('idle snapshots expire approval and withdrawal at server time, preserve order and reject gaps',async()=>{
  const previous = { snapshotEpoch:'e',cursor:40,runs:[
    {id:'newer',stateVersion:2,state:'waiting_approval',allowedActions:['approve','watch'],review:{expiresAt:new Date(500).toISOString()}},
    {id:'older',stateVersion:7,state:'reject_pending',allowedActions:['withdraw'],rejection:{deadline:new Date(600).toISOString()}},
  ]}
  const idle={epoch:'e',cursor:40,base:40,created:[],changes:[],at:499}
  assert.equal(mergeSnapshot(previous,idle).runs,previous.runs)
  const expired=mergeSnapshot(previous,{...idle,at:600})
  assert.deepEqual(expired.runs.map(row=>row.allowedActions),[['watch'],[]])
  assert.ok(previous.runs[0].allowedActions.includes('approve'))
  const page={...idle,cursor:44,created:['c','b'],changes:[{id:'b'},{id:'older',stateVersion:9},{id:'c'}]}
  const next=mergeSnapshot(previous,page)
  assert.deepEqual(next.runs.map(row=>row.id),['c','b','newer','older'])
  assert.equal(next.runs[3].stateVersion,9)
  for (const bad of [{base:30},{epoch:'different'},{created:['c']},{created:['c','c']},{changes:[]}]){
    assert.equal(mergeSnapshot(previous,{...page,...bad}),undefined)
  }
  const requests=[]
  const restored=await readSnapshot(async path=>{
    requests.push(path)
    return path.includes('?')?{...page,base:20}:{cursor:3,epoch:'e2',runs:[{id:'fresh'}]}
  },previous)
  assert.deepEqual(requests,['/runs/snapshot?since=40&epoch=e','/runs/snapshot'])
  assert.equal(restored.snapshotEpoch,'e2')
  assert.equal(restored.runs.length,1)
})

test('PC SSE reconnects after a stalled stream and rejects an oversized frame even if terminated', async t=>{
  const socket=t.mock.method(globalThis,'fetch',async(_url,{signal})=>new Response(new ReadableStream({
    start(c){signal.addEventListener('abort',()=>c.error(Error('idle')),{once:true})}
  }),{headers:{'content-type':'text/event-stream'}}))
  await assert.rejects(watchChanges('x',0,assert.fail,undefined,25),/idle/)
  socket.mock.mockImplementation(async()=>new Response(':'+'a'.repeat(70000)+'\n\n',{headers:{'content-type':'text/event-stream'}}))
  await assert.rejects(watchChanges('x',0,assert.fail),/STALE_CURSOR/)
  socket.mock.mockImplementation(async()=>new Response(null,{status:401}))
  await assert.rejects(watchChanges('x',0,assert.fail),/LOCAL_AUTH_REQUIRED/)
})

test('PC detail resumes contiguous per-run events and restarts at the newest window on a gap', async () => {
  const run = { id: 'work', latestCursor: 209 }
  const rows = Array.from({ length: 200 }, (_, i) => ({ runId: run.id, seq: i + 10 }))
  const get = async (path) => {
    assert.equal(path, '/runs/work/events?after=208')
    return rows.slice(-1)
  }
  assert.deepEqual(await recentEvents(get, run, rows.slice(0, -1)), rows)
  assert.deepEqual(
    await recentEvents(
      async (path) => {
        assert.equal(path, '/runs/work/events?after=9')
        return rows
      },
      run,
      rows.slice(1),
    ),
    rows,
  )
  await assert.rejects(
    recentEvents(async () => rows.slice(1), run),
    /STALE_CURSOR/,
  )
})

test('PC SSE sends X-Canvas, tolerates chunk splits and global skips, rejects replayed IDs', async (t) => {
  const changes = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/events?after=3')
    assert.equal(init.headers['X-Canvas'], 'only-in-header')
    return new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of [
            ': ping\n\nid: 6\nda',
            'ta: {"globalId":6}\n\nid: 6\ndata: {"globalId":6}\n\n',
          ])
            controller.enqueue(new TextEncoder().encode(chunk))
          controller.close()
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  })
  await assert.rejects(
    watchChanges('only-in-header', 3, (id) => changes.push(id)),
    /STALE_CURSOR/,
  )
  assert.deepEqual(changes, [6])
})

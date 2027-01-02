import test from 'node:test'
import assert from 'node:assert/strict'
import { canExport, transferLine, terminalReader, savedLease, writeTerminalFrame, studioLaunchPermission } from '../studio.js'
import { parkConsole } from '../participate.js'

const makeSlots = n => Array.from({length:n},(_,i)=>({id:'tty'+i,epoch:1,state:'running',cursor:0}))
const flush = () => new Promise(resolve=>setImmediate(resolve))
test('only a fresh Claude process requests product permission and declines are never reused', () => {
  const unused = () => assert.fail('unexpected launch prompt')
  assert.deepEqual(studioLaunchPermission('codex', undefined, unused), {})
  assert.deepEqual(studioLaunchPermission('ollama', undefined, unused), {})
  assert.deepEqual(studioLaunchPermission('claude', 'parked-process', unused), {})
  assert.deepEqual(studioLaunchPermission('claude', undefined, text => {
    assert.match(text, /Claude Code/)
    assert.match(text, /Anthropic/)
    return true
  }), { claudePermission: true })
  assert.equal(studioLaunchPermission('claude', undefined, () => false), null)
})
test('expiring an old lease cannot remove a newer receipt or block parking another session',()=>{
  const current={lease:'new',expires:Date.now()+10000}
  const db=new Map([['console',JSON.stringify(current)]])
  const store={getItem:k=>db.get(k),removeItem:k=>db.delete(k)}
  assert.deepEqual(savedLease(store,'console','old'),current)
  assert.ok(db.has('console'))
  assert.equal(savedLease(store,'console','new'),undefined)
  assert.equal(db.size,0)
  db.set('console','{}')
  assert.equal(savedLease(store,'console'),undefined)
  db.set('console',JSON.stringify({lease:'expired',expires:1}))
  assert.equal(savedLease(store,'console'),undefined)
  assert.equal(db.size,0)
})
test('busy consoles keep draining while four idle terminals wait in the other long poll',async()=>{
  const slots=makeSlots(8)
  const idle=Promise.withResolvers()
  const output=[]
  const reader=terminalReader({
    targets:()=>slots,
    read:async batch=>{
      assert.ok(batch.length<=4)
      if(batch[0].id==='tty0')return idle.promise
      return batch
    },
    receive:(slot,frame)=>{
      assert.equal(slot.cursor,frame.after)
      output.push(slot.id)
      if(++slot.cursor===3)slot.state='exited'
    },
    expired:()=>assert.fail('not expired'),
    delay:flush,
  })
  reader.pump()
  reader.pump()
  for(let i=0;i<5;i++)await flush()
  assert.equal(output.length,12)
  reader.reset()
  idle.resolve([{id:'tty0',after:0}])
  await flush()
  assert.equal(output.length,12)
})
test('same-tab rejoin starts reading immediately and drops revoked frames from the previous poll',async()=>{
  const [slot]=makeSlots(1)
  const previous=Promise.withResolvers()
  const seen=[]
  let count=0
  const reader=terminalReader({
    targets:()=>[slot],
    read:async batch=>++count===1?previous.promise:batch,
    receive:s=>{seen.push(s.id);s.state='exited'},
    expired:s=>seen.push('expired '+s.id),
    delay:flush,
  })
  reader.pump()
  slot.epoch++
  reader.pump()
  await flush()
  assert.deepEqual(seen,[slot.id])
  previous.resolve([{id:slot.id,after:0,expired:true}])
  await flush()
  reader.reset()
  assert.deepEqual(seen,[slot.id])
})
test('response selection waits for the complete replay to be parsed by the current xterm',()=>{
  const [slot]=makeSlots(1)
  const writes=[],ready=[]
  slot.term={write:(bytes,done)=>writes.push({bytes,done})}
  slot.replayThrough=257
  const show=()=>ready.push(slot.epoch)
  writeTerminalFrame(slot,{cursor:256,data:btoa('first')},show)
  assert.equal(writes[0].done,undefined)
  writeTerminalFrame(slot,{cursor:257,data:btoa('last')},show)
  assert.equal(slot.replayThrough,257)
  slot.epoch++
  writes[1].done()
  assert.deepEqual(ready,[])
  writeTerminalFrame(slot,{cursor:258,data:btoa('new')},show)
  assert.equal(slot.replayThrough,257)
  writes[2].done()
  assert.equal(slot.replayThrough,0)
  assert.deepEqual(ready,[2])
})
test('mixed console batches isolate an expired lease and ignore stale frames after reconnect',async()=>{
  const slots=makeSlots(3)
  const output=[],expired=[]
  const reader=terminalReader({
    targets:()=>slots,
    read:async batch=>{
      if(batch.some(c=>c.id==='tty0'))throw Error('TERMINAL_GONE')
      if(batch[0].id==='tty2')slots[2].epoch++
      return batch
    },
    receive:s=>output.push(s.id),
    expired:s=>expired.push(s.id),
    delay:flush,
  })
  reader.pump()
  await flush()
  reader.reset()
  assert.deepEqual(output,['tty1'])
  assert.deepEqual(expired,['tty0'])
})
test('a lease handoff drains queued input, freezes new writes and restores the terminal on failure',async()=>{
  const gate=Promise.withResolvers()
  const [slot]=makeSlots(1)
  slot.tail=gate.promise
  slot.term={options:{disableStdin:false}}
  slot.blocked=false
  const calls=[]
  const pending=parkConsole(slot,async id=>{calls.push(id);throw Error('busy')},()=>assert.fail(),()=>assert.fail())
  assert.equal(slot.term.options.disableStdin,true)
  assert.deepEqual(calls,[])
  await assert.rejects(parkConsole(slot),/TERMINAL_CLOSED/)
  gate.resolve()
  await assert.rejects(pending,/busy/)
  assert.equal(slot.term.options.disableStdin,false)
  assert.deepEqual(calls,['tty0'])
  await parkConsole(slot,async()=>({lease:'saved'}),v=>calls.push(v.lease),async s=>calls.push(s.id))
  assert.deepEqual(calls,['tty0','saved',null])
})
test('studio handoff stays on one line without terminal or bidi control sequences', () => {
  assert.equal(transferLine('안녕\r\n다음\t작업\u001b[200~\u0007\u202e'), '안녕 다음 작업 [200~')
  assert.throws(() => transferLine('  \r\n'))
  assert.throws(() => transferLine('x'.repeat(2049)))
  for (const cmd of [
    ' /login',
    '!dir',
    '@secrets',
    '\\go',
    'api_key=abcdefghijk',
    'Bearer abcdefghijklmnopqrst',
    '-----BEGIN PRIVATE KEY-----',
  ])
    assert.throws(() => transferLine(cmd))
})
test('local-only and automated workflow output has no export action', () => {
  assert.equal(canExport({ input: {} }), true)
  for (const value of [
    { localOnly: true },
    { localInference: true },
    { automation: {} },
    { botId: 'abc' },
    { graph: { localOnly: true } },
  ])
    assert.equal(canExport({ input: value }), false)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { managedDuplex } from '../daemon/rust-duplex.ts'
import { inEngine,m6,quarantined } from '../daemon/rust-host.ts'

const options={skip:!m6||process.platform!=='win32', timeout:12000}
const cwd=import.meta.dirname,env={SystemRoot:process.env.SystemRoot}
const launch=(script:string,signal=new AbortController().signal,timeoutMs=5000)=>
  managedDuplex(process.execPath,['-e',script],{cwd,env,signal,timeoutMs})

test('M6 duplex keeps bidirectional Unicode RPC bytes separate from control, stderr and exit',options,async()=>{
  const proc=await launch("process.stdin.pipe(process.stdout);process.stderr.write('diagnostic')")
  const received:Buffer[]=[], diagnostics:Buffer[]=[]
  proc.stdout.on('data',b=>received.push(b))
  proc.stderr.on('data',b=>diagnostics.push(b))
  const sent=['{"id":1}\n','한글과 기호 💤\r\n','z'.repeat(84000)+'\n']
  try{
    for(const s of sent) proc.stdin.write(s)
    proc.stdin.end()
  }finally{await proc.shutdown()}
  assert.equal(proc.exitCode,0)
  assert.equal(Buffer.concat(received).toString(),sent.join(''))
  assert.equal(Buffer.concat(diagnostics).toString(),'diagnostic')
  assert.equal(quarantined(),false)
})
test('M6 duplex cancellation closes a live job tree before returning its registration',options,async()=>{
  const controller=new AbortController()
  await inEngine('duplex',controller,async()=>{
    const proc=await launch("console.log(process.pid);setInterval(()=>{},1000)")
    const [pid]=await once(proc.stdout,'data')
    const finished=once(proc,'close')
    controller.abort()
    await finished
    await proc.shutdown()
    assert.equal(proc.exitCode,43)
    assert.throws(()=>process.kill(Number(pid),0),{code:'ESRCH'})
  })
  assert.equal(quarantined(),false)
})
test('M6 duplex honors the monotonic deadline and rejects stale tool identity before registration',options,async()=>{
  const opts={cwd,env,timeoutMs:5000,signal:new AbortController().signal,fingerprint:'stale'}
  await assert.rejects(managedDuplex(process.execPath,['-e','process.exit(0)'],opts),{code:'PROFILE_CHANGED'})
  const proc=await launch('setInterval(()=>{},1000)',undefined,600)
  await once(proc,'close')
  await proc.shutdown()
  assert.ok(proc.exitCode===45||proc.exitCode===43)
  assert.equal(quarantined(),false)
})

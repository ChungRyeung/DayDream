import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {test} from 'node:test'
import {NativeRecovery} from '../daemon/native-recovery.ts'
import {pack,unpack} from '../daemon/native-panel.ts'
import {Problem} from '../shared/contracts.ts'

const key='a'.repeat(64)
function windowFor(reader:NonNullable<ConstructorParameters<typeof NativeRecovery>[1]>){
  const calls:Parameters<typeof reader>[]=[]
  let form:string[]=[]
  const window=new NativeRecovery({busy:()=>false,send:s=>{
    if(s.startsWith('FORM\t'))form=s.trimEnd().split('\t')
  }},async(...args)=>{calls.push(args);return reader(...args)})
  window.start()
  return {window,calls,
    click:(i:number,value?:string,rev=form[1])=>window.receive(['ACT',rev,String(i),...(value===undefined?[]:[pack(value)])].join('\t')),
    snapshot:()=>({title:unpack(form[2]),text:unpack(form[3]),rev:form[1],count:Number(form[5])})}
}
test('recovery never sends a fingerprint in the editable fields and commits only the previewed action',async()=>{
  for(const prefix of ['','file-','batch-'])for(const keep of [false,true]){
    const receipt=prefix+randomUUID()
    const {calls,click,snapshot}=windowFor((id,_keep,confirm)=>Promise.resolve(!id?
      {ownershipConfirmed:true,unresolved:[receipt]}:confirm?{state:'done'}:{confirm:key,actual:[{content:'hidden'}]}))
    assert.deepEqual(calls,[])
    await click(0)
    await click(keep?1:0,receipt)
    const preview=snapshot()
    assert.doesNotMatch(preview.text,/hidden|aaaaaa/)
    assert.equal(calls.length,2)
    await click(0)
    assert.deepEqual(calls.at(-1),[receipt,keep,key])
    assert.match(snapshot().text,/done/)
    await click(0,undefined,preview.rev)
    assert.equal(calls.length,3)
    assert.match(snapshot().text,/NATIVE_FORM_EXPIRED/)
  }
})
test('children must finish before a batch can close, unsupported choices never reach the offline reader',async()=>{
  const batch='batch-'+randomUUID()
  const {click,snapshot,calls}=windowFor(id=>Promise.resolve(id?{action:'recover-children-first',pending:[randomUUID()]}:{ownershipConfirmed:true,unresolved:[batch]}))
  await click(0)
  await click(1,randomUUID())
  assert.equal(calls.length,1)
  await click(0)
  await click(1,batch)
  assert.match(snapshot().text,/자식/)
  await click(0)
  assert.ok(calls.every(args=>!args[2]))
})
test('recovery-only transfer resume is bound to the database and expires on conflict',async()=>{
  const {click,snapshot,calls}=windowFor(async(_receipt,_keep,confirm)=>{
    if(confirm)throw new Problem(409,'TRANSFER_STALE')
    return {ownershipConfirmed:true,pending:['one'],confirm:key}
  })
  await click(0)
  assert.match(snapshot().title,/전환 종료/)
  await click(0)
  assert.deepEqual(calls.at(-1),[undefined,true,key])
  assert.match(snapshot().text,/TRANSFER_STALE/)
  await click(0)
  assert.equal(calls.filter(args=>args[2]).length,1)
})

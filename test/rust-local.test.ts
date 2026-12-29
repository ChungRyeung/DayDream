import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import test from 'node:test'
import { localAdapter } from '../daemon/local-models.ts'
import { nativeOwner, readOwner } from '../daemon/rust-local.ts'
import { m6, quarantined } from '../daemon/rust-host.ts'
import type { ProviderRequest } from '../daemon/provider-types.ts'

test('M6 admissions bind executable identity, process birth, method and route',()=>{
  const op={method:'GET' as const,path:'/api/status'}
  const fields=['M6OWNER1','C:\\models\\ollama.exe','1.2.3','913','638111234567891234',
    'f'.repeat(56),op.method,op.path]
  const read=(rows:string[])=>readOwner(rows.join('\n')+'\n',op)
  const granted=read(fields)
  for(const i of [1,2,3,4,5]){
    const changed=fields.slice()
    changed[i]=['','D:\\apps\\ollama.exe','1.2.4','912','638111234567891235','e'.repeat(56)][i]
    assert.notEqual(read(changed).identity,granted.identity)
  }
  for(let i=0;i<fields.length;i++)assert.throws(()=>read(fields.slice(0,i)),/LOCAL_OWNER_UNVERIFIED/)
  for(const [index,v] of ['M5','relative','bad\nline','0','-4','ffff','POST','/api/chat'].entries()){
    const invalid=fields.slice()
    invalid[index]=v
    assert.throws(()=>read(invalid),/LOCAL_OWNER_UNVERIFIED/)
  }
})

// A private ephemeral server tests actual byte ordering without either model.
// The injected OS checks are never exposed by the installed adapter.
test('M6 stale owner, paused permit or cancelled request cannot send an LM Studio prompt',async t=>{
  const name='toy-model'
  const model={type:'llm',key:name,size_bytes:8192,format:'gguf',max_context_length:8192,
    loaded_instances:[{id:name,config:{context_length:4096}}]}
  const wire:string[]=[],grants:string[]=[]
  const listener=createServer(async(req,res)=>{
    const actual=req.socket.remotePort+' '+req.method+' '+req.url
    wire.push(actual)
    const reply=(data:unknown)=>res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(data))
    if(req.url==='/api/v1/models')return reply({models:[model]})
    const chunks:Buffer[]=[]
    for await(const data of req)chunks.push(data)
    const body=JSON.parse(Buffer.concat(chunks).toString())
    const {fingerprint}=JSON.parse(body.messages.at(-1).content)
    const content=JSON.stringify({fingerprint,summary:'updated',question:'',edits:[{path:'a.ts',content:'export const n=2\n'}]})
    reply({model:name,choices:[{finish_reason:'stop',message:{role:'assistant',content,tool_calls:[]}}],
      usage:{prompt_tokens:40,completion_tokens:10}})
  })
  listener.listen(0,'127.0.0.1')
  await once(listener,'listening')
  t.after(()=>{listener.closeAllConnections();listener.close()})
  const address=listener.address()
  assert(address&&typeof address!=='string')
  for(const mode of ['denied','cancel','stale','allow']){
    const ctrl=new AbortController()
    const input:ProviderRequest={model:name,instruction:'Set n to 2',cwd:'C:\\unused',
      signal:ctrl.signal,localOnly:true,files:[{path:'a.ts',content:'export const n=1\n'}],onSession:()=>assert.fail()}
    const adapter=localAdapter('lmstudio',{
      port:address.port,owner:async()=>({identity:'test-owner',version:'1.2.3',executable:'test.exe',linkDisabled:true}),
      weights:async()=>false,
      authorize:async(provider,peer,_signal,owner,op)=>{
        assert.equal(provider,'lmstudio')
        assert.equal(owner.identity,'test-owner')
        if(op.method==='POST'){
          if(mode==='denied')throw Object.assign(Error('LOCAL_CONNECTION_CHANGED'),{code:'LOCAL_CONNECTION_CHANGED'})
          if(mode==='cancel'){ctrl.abort();return}
          if(mode==='stale'){input.instruction='different';return}
        }
        grants.push(peer+' '+op.method+' '+op.path)
      },
    })
    const profile=await adapter.probe()
    assert.equal(profile.available,true)
    const task=adapter.generate(profile,input)
    if(mode==='allow'){
      assert.equal((await task).edits[0].path,'a.ts')
    }else{
      await assert.rejects(task,mode==='denied'?/LOCAL_CONNECTION_CHANGED/:mode==='cancel'?/CANCELLED/:/LOCAL_STALE_PROPOSAL/)
    }
    assert.deepEqual(wire,grants)
  }
  assert.equal(wire.filter(row=>row.includes(' POST ')).length,1)
  assert.equal(new Set(wire.slice(-3).map(line=>line.split(' ')[0])).size,1)
})

const compiled=['Job','Engine','Owner'].every(k=>existsSync(new URL('../dist/DayDream-'+k+'-windows-x64.exe',import.meta.url)))
test('M6 native managed owner rejects forbidden operations and invalid client IDs without a TCP connection',
  {skip:!m6||!compiled||process.platform!=='win32'},async()=>{
    const signal=AbortSignal.timeout(10000)
    await assert.rejects(nativeOwner('ollama',12345,signal,{method:'POST',path:'/api/pull'}),/LOCAL_OWNER_UNVERIFIED/)
    await assert.rejects(nativeOwner('lmstudio',0,signal),/LOCAL_OWNER_UNVERIFIED/)
    assert.equal(quarantined(),false)
  })

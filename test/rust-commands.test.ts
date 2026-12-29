import assert from 'node:assert/strict'
import {test} from 'node:test'
import {join} from 'node:path'
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {randomBytes,randomUUID} from 'node:crypto'
import {parseArgs} from 'node:util'

test('M8 PC command and terminal contract',{skip:process.env.DAYDREAM_M8!=='1'},async t=>{
  // Set a new profile before resolving shared/local.ts, even if the user ran
  // the suite from an existing installation.
  const temp=mkdtempSync(join(import.meta.dirname,'cli8-'))
  t.after(()=>rmSync(temp,{recursive:true,force:true}))
  process.env.LOCALAPPDATA=temp
  process.env.AC_HOME=join(temp,'DayDream-M8','profile')
  process.env.DAYDREAM_M6_ROOT=join(temp,'DayDream-M8','projects')
  process.env.AC_STUDIO_PREVIEW='1'
  process.env.AC_EDITION='full'
  delete process.env.DAYDREAM_M8_LAUNCH
  mkdirSync(process.env.AC_HOME,{recursive:true})
  mkdirSync(process.env.DAYDREAM_M6_ROOT,{recursive:true})
  const {nativeArgs,policy,current,nativeError,bindings,retryPermitted}=await import('../cli/rust-cli.ts')
  const {remoteOptions}=await import('../cli/remote.ts')
  const {challenge,hashBody,tokenPath}=await import('../shared/local.ts')

  await t.test('256 argument layouts preserve UTF-16 strings, empty values, repeated options and -- literals',async()=>{
    for(let bits=0;bits<256;bits++){
      const args=['run','single']
      if(bits&1)args.unshift('--json')
      if(bits&2)args.push('--model','demo')
      if(bits&4)args.push('--model=foo=bar')
      if(bits&8)args.push('--test=','--file','한글 😀.mjs')
      if(bits&16)args.push('--skill','cli','--skill=help')
      if(bits&32)args.push('--file=-start','--file','-')
      if(bits&64)args.push('--dry-run')
      if(bits&128)args.push('--','--json','--model=x','line\n2')
      const parsed=parseArgs({args,allowPositionals:true,options:{
        json:{type:'boolean'},model:{type:'string'},test:{type:'string',multiple:true},
        skill:{type:'string',multiple:true},file:{type:'string',multiple:true},'dry-run':{type:'boolean'}
      }})
      const actual=await nativeArgs(args)
      assert.equal(actual.route,'operation')
      assert.deepEqual(actual.parsed,parsed)
    }
  })
  await t.test('launcher, JSON, optional HTTPS, invalid verbs and exit status',async()=>{
    assert.equal((await nativeArgs([],true)).route,'native')
    assert.equal((await nativeArgs(['web','--json'],true)).parsed.positionals[0],'ui')
    assert.equal((await nativeArgs(['cli','--json'],true)).route,'summary')
    assert.equal((await nativeArgs(['recovery'],true)).route,'recovery')
    assert.equal((await nativeArgs(['open',randomUUID(),'--code'])).route,'target')
    for(const args of [['token','rotate','--json'],['undo','oops'],['up','--remote-origin'],
          ['native','--help-me'],['tui','--json=1'],['bogus']]){
      await assert.rejects(nativeArgs(args),/INVALID_COMMAND/)
    }
    for(const [code,status,want] of [
      ['FAILED',0,1],['INVALID_INPUT',0,2],['STALE_CONFIRMATION',0,3],['FAILED',403,4],
      ['DAEMON_OFFLINE',0,5],['PROJECT_LOCKED',409,6],['STALE_APPROVAL',423,6]] as const){
      assert.equal(nativeError(code,status),want)
    }
    assert.throws(()=>remoteOptions('https://pc.example','8768'),/REMOTE_PORT_INVALID/)
    assert.throws(()=>remoteOptions('http://pc.example'),/REMOTE_ORIGIN_INVALID/)
    assert.deepEqual(remoteOptions('https://pc.example/'),{origin:'https://pc.example',port:8766})
    const help=spawnSync(process.execPath,['cli/main.ts','cli','help','--json'],{cwd:join(import.meta.dirname,'..'),
      env:{...process.env,DAYDREAM_M8_LAUNCH:'1'},encoding:'utf8',windowsHide:true,timeout:10000})
    assert.equal(help.status,0,help.stderr)
    const output=JSON.parse(help.stdout)
    assert.equal(output.commands.length,32)
    assert.equal(output.exitCodes.length,7)
    const guide=spawnSync(process.execPath,['cli/main.ts','cli','help'],{cwd:join(import.meta.dirname,'..'),
      env:{...process.env,DAYDREAM_M8_LAUNCH:'1'},encoding:'utf8',windowsHide:true,timeout:10000})
    assert.equal(guide.status,0,guide.stderr)
    assert.match(guide.stdout,/DayDream-M8\.cmd cli approve/)
    assert.doesNotMatch(guide.stdout,/\\daydream\.cmd/i)
  })
  await t.test('timeouts, terminal modifiers and fresh versions gate the exact receipt and bot rule',async()=>{
    assert.equal((await policy('/advice/send',true)).timeout,130000)
    assert.equal((await policy('/flows/plan',true)).timeout,90000)
    assert.equal((await policy('/health',false)).timeout,10000)
    const apply='/runs/'+randomUUID()+'/apply'
    assert.deepEqual(await policy(apply,true),{timeout:1100000,action:'apply',record:false})
    const intent={path:apply,hash:'hash',key:'key',unreceived:true}
    assert.equal(await retryPermitted(apply,true,true,[intent],intent),false)
    assert.equal(await retryPermitted('/runs',true,true,[{...intent,path:'/runs'}],intent),true)
    const keys=bindings()
    assert.equal(keys.keys['\x02'],'prefix')
    assert.equal(keys.keys['\x1b[A'],'up')
    assert.equal(keys.prefixMs,5000)
    assert.equal(keys.refreshMs,1100)
    const undo={runId:'r',receiptId:'id',action:'undo',version:3,receiptVersion:5}
    const state={stateVersion:3,allowedActions:['undo'],receiptId:'id',receiptVersion:5}
    assert.equal(await current(undo,state),true)
    assert.equal(await current(undo,{...state,receiptVersion:4}),false)
    assert.equal(await current(undo,{...state,allowedActions:[]}),false)
    assert.equal(await current({...undo,deadline:'2001-01-01T00:00:00.000Z'},state),false)
    const rule={botId:'bot',generation:2,ruleId:'rule',version:9,enabled:false}
    const now={id:'bot',generation:2,rules:[{id:'rule',version:9,enabled:false}],paused:false}
    assert.equal(await current(rule,now),true)
    assert.equal(await current(rule,{...now,paused:true}),false)
    assert.equal(await current({...rule,generation:1},now),false)
  })
  await t.test('U9 · dropped Apply response reuses only the bound durable outcome and never posts again',async t=>{
    const token=randomBytes(32).toString('hex')
    writeFileSync(tokenPath,token,{flag:'wx'})
    const {connect,pending}=await import('../cli/client.ts')
    const runId=randomUUID(),body={stateVersion:4,reviewHash:'approved',generation:2}
    const result={id:randomUUID(),state:'applied',runId}
    let effects=0,reads=0,key='',mismatch=false
    t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
      const path=new URL(url).pathname
      if(path.startsWith('/api/hello/'))return Response.json({proof:challenge(token,path.split('/').at(-1)!)})
      const headers=init.headers as Record<string,string>
      assert.equal(headers['X-Canvas'],token)
      if(init.method==='POST'){
        assert.equal(path,'/api/runs/'+runId+'/apply')
        assert.equal(headers['Idempotency-Key'],key)
        effects++
        throw Error('SIMULATED_RESPONSE_LOSS')
      }
      reads++
      assert.equal(path,'/api/requests/'+key)
      return Response.json({receipt:{key,runId,target:runId,action:'apply',status:'applied',
        bodyHash:mismatch?'different':hashBody(body),result}})
    })
    const client=await connect()
    const send=()=>client.send('/runs/'+runId+'/apply',body,k=>key=k)
    assert.deepEqual(await send(),result)
    assert.equal(effects,1)
    assert.equal(reads,1)
    assert.deepEqual(pending(),[])
    mismatch=true
    await assert.rejects(send(),/SIMULATED_RESPONSE_LOSS/)
    assert.deepEqual(pending(),[key])
    assert.equal(effects,2)
    assert.equal(reads,2)
  })
})

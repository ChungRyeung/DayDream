import {after,test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {assignment,canvasAssignment} from '../shared/contracts.ts'
import {sha,hashBody} from '../shared/local.ts'
import {assignmentMeta,contextWidths,rangeMeta,compareBoundRole} from '../daemon/rust-contract.ts'
import {closeRules,rustRule,ruleStats} from '../daemon/rust-rules.ts'
import {portion} from '../daemon/session-points.ts'

const exe=join(import.meta.dirname,'..','dist','DayDream-Rules-windows-x64.exe')
const skip=process.platform!=='win32'||process.arch!=='x64'||!existsSync(exe)||process.env.DAYDREAM_RUST_RULES==='off'
after(closeRules)

test('U1 handoff metadata preserves no goal and distinguishes split UTF-16 units',()=>{
  const goal='가😀B'
  assert.equal(portion(goal,{start:1,end:3},false),'😀')
  assert.throws(()=>portion(goal,{start:1,end:2},false),/INVALID_SOURCE_RANGE/)
  assert.throws(()=>portion(goal,{start:2,end:3},false),/INVALID_SOURCE_RANGE/)
  assert.equal(JSON.stringify(rangeMeta(goal,{start:1,end:3})).includes('😀'),false)
  for(const n of [0,1,24575,24576,24577]){
    const widths=contextWidths('a'.repeat(n))
    assert.deepEqual(widths,[n,0,0,0])
  }
  const text=JSON.stringify({a:"😀한글\n\u0000\\",missing:undefined,b:'߿\ud800'})
  assert.equal(contextWidths(text).reduce((size,n,i)=>size+(i+1)*n,0),Buffer.byteLength(text))
})
test('U1 Rust agrees with source ranges and the 24 KiB JSON limit',{skip},async()=>{
  const source='가😀B 뒷'
  for(let start=-1;start<=source.length;start++)for(let end=0;end<=source.length+1;end++){
    const input={start,end}
    let ok=true
    try{portion(source,input,false)}catch(e){assert.match((e as Error).message,/INVALID_SOURCE_RANGE/);ok=false}
    assert.equal(await rustRule('contract.range',rangeMeta(source,input)),ok)
  }
  for(const n of [24575,24576,24577]){
    const text='한😀\u0000\n߿'
    const extra=n-Buffer.byteLength(JSON.stringify({decision:text}))
    const encoded=JSON.stringify({decision:text+'a'.repeat(extra)})
    assert.equal(Buffer.byteLength(encoded),n)
    assert.equal(await rustRule('contract.context',contextWidths(encoded)),n<=24576)
  }
})

test('U2 normal and paid canvas assignment shapes match Zod without exposing model or hook names',{skip},async()=>{
  const input={provider:'ollama',model:'local-example',skills:['example.skill'],hooks:['example.hook']}
  const rows:unknown[]=[input,null,[],{},false,
    ...[true,false,null,undefined,'true',1].map(localCheck=>({...input,localCheck})),
    ...[0,1,2,6,7,2.2].map(localSteps=>({...input,localSteps})),
    ...[255,256,4096,4097,0.1].map(outputTokens=>({...input,outputTokens})),
    ...['',' ','-bad',' x ','한','\n','a\u007fb','😀'.repeat(128),'😀'.repeat(129),'😀'.repeat(256),'😀'.repeat(257),'é'.repeat(129)].map(model=>({...input,model})),
    ...['openai-api','gemini-api','anthropic-api','xai-api','manual','codex','claude','gemini','isolated','lmstudio'].map(provider=>({provider})),
    ...['xhigh','max','unknown',false].map(effort=>({...input,effort})),
    ...[[],[''],['folder'],Array(16).fill('a'),Array(17).fill('a'),['😀'.repeat(1025)],['😀'.repeat(2048)],['😀'.repeat(2049)]].map(hooks=>({...input,hooks})),
    {...input,localDetail:false},{...input,required:false},{...input,unexpected:true}]
  for(const canvas of [false,true])for(const row of rows){
    const meta=assignmentMeta(row,canvas)
    assert.doesNotMatch(JSON.stringify(meta),/example|unexpected/)
    const reference=(canvas?canvasAssignment:assignment).safeParse(row).success
    assert.equal(await rustRule('contract.assignment',meta),reference,JSON.stringify(row)?.slice(0,80))
  }
  assert.equal(await compareBoundRole({provider:'codex'},false),true)
  assert.equal(ruleStats().find(s=>s.name==='contract.assignment')?.matched,1)
})

test('U8 Rust preserves raw request bytes and UTF-16 sorted object keys independently',{skip},async()=>{
  const inputs=[
    {second:2,first:{b:false,a:1},values:[1,2]},
    {first:{a:1,b:false},second:2,values:[1,2]},
    {first:{a:1,b:false},second:2,values:[2,1]},
    {'\uE000':'\u0000\n\t','😀':'\/"\\','02':1,'2':4,'10':null,'4294967295':3},
    {empty:{},array:[],text:'한글 \u2028\u2029',value:Number.MAX_SAFE_INTEGER},
  ]
  const rows=[]
  for(const input of inputs){
    const row=await rustRule('contract.json',input) as {raw:string;canonical:string}
    assert.equal(row.raw,JSON.stringify(input))
    assert.equal(sha(row.canonical),hashBody(input))
    rows.push(row)
  }
  assert.notEqual(sha(rows[0].raw),sha(rows[1].raw))
  assert.equal(rows[0].canonical,rows[1].canonical)
  assert.notEqual(rows[1].canonical,rows[2].canonical)
})

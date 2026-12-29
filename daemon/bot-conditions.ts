import {nodeRuntime,executionPin,m6} from './rust-host.ts'
import { lstatSync,realpathSync,openSync,closeSync,readFileSync,fstatSync } from 'node:fs'
import { mkdtemp,rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute,relative,resolve,join } from 'node:path'
import { hashBody,sha } from '../shared/local.ts'
import { looksSecret,Problem } from '../shared/contracts.ts'
import { runManaged } from './runner.ts'
import type { TextFile } from './workspace.ts'

// The user registers one local predicate by basename. Never evaluate an
// executable path, shell option or expression supplied by a webhook or bot.
const worker=String.raw`
import {runInNewContext} from 'node:vm'
if (!process.permission || ['fs.read','fs.write','net','child','worker','addons'].some(k=>process.permission.has(k))) process.exit(2)
let json=''
process.stdin.setEncoding('utf8')
for await (const c of process.stdin)json+=c
try {
  const {source,meta}=JSON.parse(json)
  const code=source.replace(/^\s*export\s+default\s+/,'const predicate = ')
  const ok=runInNewContext('"use strict";\n'+code+'\n;predicate('+JSON.stringify(meta)+')',
    Object.create(null),{timeout:1500,microtaskMode:'afterEvaluate',contextCodeGeneration:{strings:false,wasm:false}})
  process.exitCode=ok===true?0:ok===false?3:2
} catch { process.exitCode=2 }
`
const args=['--permission','--disable-proto=throw','--disallow-code-generation-from-strings',
  '--max-old-space-size=64','--input-type=module','-e',worker]
const inside=(base:string,path:string)=>{
  const rel=relative(base,path)
  return !isAbsolute(rel)&&!/^\.{2}(?:[\\/]|$)/.test(rel)
}
export function registeredCondition(name:string|undefined,dir:string) {
  const root=process.env.DAYDREAM_BOT_PRECHECK_DIR
  if(!root||!name||!/^[a-z][a-z0-9_-]{0,47}$/.test(name))throw new Problem(409,'BOT_CONDITION_REQUIRED')
  try {
    const base=resolve(root)
    if(!isAbsolute(root)||base.startsWith('\\\\')||inside(realpathSync.native(dir),base)||
      !lstatSync(base).isDirectory()||relative(base,realpathSync.native(base)))throw Error()
    const path=join(base,name+'.mjs')
    const before=lstatSync(path,{bigint:true})
    if(!before.isFile() || before.nlink!==1n || before.size>8192n || relative(path,realpathSync.native(path)))throw Error()
    const fd=openSync(path,'r')
    try {
      const opened=fstatSync(fd,{bigint:true})
      if(opened.ino!==before.ino || opened.dev!==before.dev || opened.size!==before.size)throw Error()
      const source=new TextDecoder('utf8',{fatal:true}).decode(readFileSync(fd))
      const after=fstatSync(fd,{bigint:true})
      if(opened.mtimeNs!==after.mtimeNs || opened.ctimeNs!==after.ctimeNs || opened.size!==after.size ||
        !/^\s*export\s+default\s+/.test(source)||looksSecret(source)||/[\x00\u202a-\u202e\u2066-\u2069]/.test(source))throw Error()
      return {source,command:[nodeRuntime(),'--permission','등록된 메타데이터 조건',path],
        fingerprint:hashBody([path,sha(source),nodeRuntime(),process.version,...(m6?[executionPin()]:[]),args]),tests:[]}
    } finally {closeSync(fd)}
  } catch {throw new Problem(409,'BOT_CONDITION_CHANGED')}
}
export async function runCondition(name:string|undefined,dir:string,pin:string,files:TextFile[],
  changed:boolean,source:string,guard:()=>void,signal:AbortSignal) {
  const cwd=await mkdtemp(join(tmpdir(),'daydream-condition-'))
  try {
    const current=registeredCondition(name,dir)
    if (current.fingerprint!==pin)throw Error('BOT_AUTHORITY_CHANGED')
    const meta={changed,trigger:source,files:files.map(f=>({path:f.path,bytes:Buffer.byteLength(f.content)}))}
    const result=await runManaged(nodeRuntime(),args,{
      cwd,env:{SystemRoot:process.env.SystemRoot},signal,timeoutMs:5000,maxBytes:2048,
      input:JSON.stringify({source:current.source,meta}),
      beforeStart:async()=>{
        guard()
        if(registeredCondition(name,dir).fingerprint!==pin)throw Error('BOT_AUTHORITY_CHANGED')
      },
    })
    guard()
    if(result.code===3)return false
    if(result.code!==0)throw Error('PRECHECK_FAILED')
    return true
  } finally {await rmdir(cwd).catch(()=>{})}
}

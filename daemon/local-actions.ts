import {nodeRuntime} from './rust-host.ts'
import { webcrypto } from 'node:crypto'
import { join } from 'node:path'
import { access } from 'node:fs/promises'
import { Problem } from '../shared/contracts.ts'
import { gitPlumbing, type TextFile, verifyCopy } from './workspace.ts'
import { runManaged } from './runner.ts'

// Requests read immutable views of the model's own authorized input. Computing
// each window's digest in the crypto pool can finish out of order; Promise.all
// restores request order before building the following message.
export async function readWindows(rows:string[],files:TextFile[],signal:AbortSignal,onReady:(index:number)=>void){
  const sources=new Map(files.map(f=>[f.path,f.content]))
  return Promise.all(rows.map(async(row,i)=>{
    signal.throwIfAborted()
    const match=/^@read (.+)#L(\d+)-L(\d+)$/.exec(row)
    const text=match&&sources.get(match[1])
    if(!match||typeof text!=='string')throw new Problem(403,'LOCAL_OUT_OF_SCOPE')
    const from=Number(match[2]),to=Number(match[3])
    const lines=text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g)??[]
    if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<1||to<from||to-from>=240)
      throw new Problem(409,'LOCAL_READ_RANGE')
    if(to>lines.length)return {order:i+1,status:'out_of_range' as const,lines:lines.length}
    const bytes=Buffer.from(lines.slice(from-1,to).join(''))
    const digest=Buffer.from(await webcrypto.subtle.digest('SHA-256',bytes)).toString('hex')
    signal.throwIfAborted()
    onReady(i+1)
    return {order:i+1,status:'read' as const,bytes:bytes.length,digest}
  }))
}

const gitArgs=['diff','--no-index','--no-ext-diff','--no-textconv','--no-renames','--numstat','--','a','b']
const args=(path:string)=>['--check','--input-type='+(path.endsWith('.cjs')?'commonjs':'module'),'-']
export function inspectPlan(action:'git'|'syntax',candidate:TextFile[],changed:string[],visible:Set<string>){
  if(changed.some(path=>!visible.has(path)))throw new Problem(403,'LOCAL_OUT_OF_SCOPE')
  const files=candidate.filter(f=>changed.includes(f.path)&&/\.[cm]?js$/.test(f.path))
  if(action==='syntax'&&(!files.length||files.length>8))throw new Problem(409,'LOCAL_SYNTAX_SCOPE')
  const commands=action==='git'?['git '+gitArgs.join(' ')]:
    files.map(f=>'node '+args(f.path).join(' ')+' (stdin '+f.path+')')
  return {commands,run:async(root:string,base:TextFile[],signal:AbortSignal,guard:()=>Promise<void>)=>{
    await guard()
    await verifyCopy(join(root,'a'),base)
    await verifyCopy(join(root,'b'),candidate)
    signal.throwIfAborted()
    if(action==='git'){
      if(await access(join(root,'.git')).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e}))
        throw new Problem(409,'UNSAFE_PATH')
      await guard()
      const data=await gitPlumbing(root,gitArgs,[1],65536)
      signal.throwIfAborted()
      const stats=data.toString('utf8').trimEnd().split('\n').map(row=>/^(\d+)\t(\d+)\t/.exec(row))
      if(!stats.length||stats.some(s=>!s))throw new Problem(409,'INVALID_REPORT')
      return {action,files:stats.length,additions:stats.reduce((n,s)=>n+Number(s![1]),0),
        deletions:stats.reduce((n,s)=>n+Number(s![2]),0)}
    }
    const results=[]
    for(const file of files){
      // stdin syntax analysis only. Do not evaluate the source or load NODE_OPTIONS.
      const result=await runManaged(nodeRuntime(),args(file.path),{cwd:root,
        env:{SystemRoot:process.env.SystemRoot},input:file.content,signal,timeoutMs:4000,
        beforeStart:guard,maxBytes:32768})
      if(result.code!==0&&(result.code!==1||!result.stderr.includes('SyntaxError:')))
        throw new Problem(409,'INVALID_REPORT')
      results.push({path:file.path,syntax:result.code===0?'accepted':'syntax_error'})
    }
    return {action,results}
  }}
}

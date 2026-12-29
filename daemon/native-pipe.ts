// A PC-launched child gets a dedicated pair of inherited streams. No listener,
// browser credentials, PTY handles or provider environment enter the child.
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {lstatSync, readFileSync, realpathSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {Problem} from '../shared/contracts.ts'

export type NativeGraph = {
  runId:string
  saved?:boolean
  title:string
  nodes:{id:string;name:string;provider:string;state:string;x:number;y:number;attempt:string;parent:string;model?:string}[]
  edges:{from:number;to:number;label:string}[]
}
export type NativeLink = {node:number;session:string;call:string;cols:number;rows:number;through:number}
export type NativePage = {after:number;cursor:number;state:string;more:boolean;skipped:boolean;data:string}
export type NativeWindow = {
  /** Daemon-private child identity. Never exposed by the PC API. */
  readonly processId?:number
  readonly closed:boolean
  readonly busy:boolean
  graph(data:NativeGraph):void
  select(index:number):void
  bind(slot:number,link:NativeLink|null):void
  page(slot:number,data:NativePage):void
  close():void
}

function invalid():never {throw new Problem(409,'NATIVE_VIEW_PROTOCOL')}
function number(n:number,max=Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(n)||n<0||n>max) invalid()
  return n
}
function text(value:string,limit=512) {
  if(!value)return '-'
  if(!value.isWellFormed()||Buffer.byteLength(value)>limit)invalid()
  return Buffer.from(value).toString('hex')
}
function caption(value='',length=80) {
  return text([...value.replace(/[\p{Cc}\p{Bidi_Control}]/gu,' ')].slice(0,length).join(''))
}
function position(n:number){
  if(!Number.isFinite(n))invalid()
  return Math.round(Math.min(1_000_000,Math.max(-1_000_000,n)))
}
function line(...parts:(string|number)[]) {
  const payload=parts.join('\t')+'\n'
  if(payload.length>2*1024*1024)invalid()
  return payload
}

// Also used by the isolated real-ConPTY smoke test.
export class NativeWire {
  private epochs = Array<number>(8).fill(0)
  private linked = Array<boolean>(8).fill(false)
  private identities = ''
  private count = 0
  graph(data:NativeGraph) {
    const {runId,nodes,edges}=data
    if(!runId||!nodes.length||nodes.length>256||edges.length>1024)invalid()
    const key=JSON.stringify([!!data.saved,runId,nodes.map(n=>n.id)])
    if ((this.identities && this.identities!==key)||new Set(nodes.map(n=>n.id)).size!==nodes.length)invalid()
    this.identities=key
    this.count=nodes.length
    const fields:(string|number)[]=[data.saved?'F':'G',text(runId),caption(data.title),nodes.length,edges.length]
    for(const n of nodes) {
      if(!n.id)invalid()
      fields.push(text(n.id),caption(n.name),caption(n.provider),caption(n.state),position(n.x),position(n.y),
        text(n.attempt),text(n.parent),caption(n.model))
    }
    for(const e of edges) fields.push(number(e.from,this.count-1),number(e.to,this.count-1),caption(e.label))
    return line(...fields)
  }
  select(index:number) {return line('S',number(index,this.count-1))}
  bind(slot:number,link:NativeLink|null) {
    number(slot,7)
    const epoch=++this.epochs[slot]
    this.linked[slot]=!!link
    if(!link)return line('U',slot,epoch)
    if(!link.session||!link.call||!link.cols||!link.rows)invalid()
    return line('B',slot,epoch,number(link.node,this.count-1),text(link.session),text(link.call),
      number(link.cols,420),number(link.rows,190),number(link.through))
  }
  page(slot:number,page:NativePage) {
    number(slot,7)
    if(!this.linked[slot]||!['starting','running','exited','failed'].includes(page.state)||page.data.length>174764)invalid()
    const bytes=Buffer.from(page.data,'base64')
    if(bytes.length>131072||bytes.toString('base64')!==page.data)invalid()
    return line('P',slot,this.epochs[slot],number(page.after),number(page.cursor),page.state,
      Number(page.more),Number(page.skipped),bytes.toString('hex')||'-')
  }
}

const source=dirname(dirname(fileURLToPath(import.meta.url)))
// The shell may spell a Windows path with a different case than the disk
// (e.g. when launched via %TEMP%). A junction or symlink is never a match.
function originalPath(path:string){
  const actual=realpathSync.native(path)
  if(actual===path)return true
  if(actual.toLowerCase()!==path.toLowerCase())return false
  for(let dir=dirname(path);dir!==dirname(dir);dir=dirname(dir)){
    if(lstatSync(dir).isSymbolicLink())return false
  }
  return true
}
export function localBinary(kind:'Native'|'Rules'|'Job'|'Pty'|'Owner'|'Engine'|'Storage'|'Effects'|'Backup'='Native'){
  const executable=join(source,'dist','DayDream-'+kind+'-windows-x64.exe')
  try {
    if(process.platform!=='win32'||process.arch!=='x64')throw Error()
    for(const p of [executable,executable+'.sha256']){
      const stat=lstatSync(p)
      if(!stat.isFile()||stat.nlink!==1||stat.size>(p===executable?32*1024*1024:128)||!originalPath(p))throw Error()
    }
    const expected=readFileSync(executable+'.sha256','ascii').trim().toLowerCase()
    if(!/^[0-9a-f]{64}$/.test(expected)||createHash('sha256').update(readFileSync(executable)).digest('hex')!==expected)throw Error()
    return executable
  } catch {
    throw new Problem(503,'NATIVE_VIEW_UNAVAILABLE')
  }
}

export async function launchNative(onPick:(index:number)=>void,onExit:()=>void):Promise<NativeWindow>{
  const exe=localBinary()
  const root=process.env.SystemRoot||'C:\\Windows'
  const child=spawn(exe,['--observe'],{
    stdio:['pipe','pipe','ignore'],shell:false,cwd:join(root,'System32'),windowsHide:false,
    env:{SystemRoot:root,WINDIR:root,PATH:join(root,'System32')},
  })
  return new Promise((resolve,reject)=>{
    const wire=new NativeWire()
    let ready=false,closed=false,pending='',picks=0,until=0
    const timeout=setTimeout(()=>stop('NATIVE_VIEW_PROTOCOL'),4500)
    function stop(reason='NATIVE_VIEW_EXPIRED'){
      if(closed)return
      closed=true
      clearTimeout(timeout)
      child.stdin.destroy()
      child.stdout.destroy()
      if(child.exitCode===null&&!child.killed)child.kill()
      if(!ready)reject(new Problem(503,reason))
      else onExit()
    }
    function send(packet:string){
      if(closed||child.stdin.writableLength+packet.length>4*1024*1024){stop();return}
      child.stdin.write(packet)
    }
    const api:NativeWindow={
      processId:child.pid,
      get closed(){return closed},
      get busy(){return closed||child.stdin.writableNeedDrain||child.stdin.writableLength>262144},
      select:i=>send(wire.select(i)),graph:g=>send(wire.graph(g)),
      bind:(slot,link)=>send(wire.bind(slot,link)),page:(slot,page)=>send(wire.page(slot,page)),close:()=>stop(),
    }
    child.once('error',()=>stop('NATIVE_VIEW_UNAVAILABLE'))
    child.once('exit',()=>stop())
    child.stdin.on('error',()=>stop())
    child.stdout.on('error',()=>stop())
    child.stdout.on('data',(chunk:Buffer)=>{
      if(closed)return
      pending+=chunk.toString('utf8')
      const lines=pending.split('\n')
      pending=lines.pop()!
      if(pending.length>64||lines.length>256){stop('NATIVE_VIEW_PROTOCOL');return}
      try {
        for(const cmd of lines){
          if(!ready){
            if(cmd!=='READY\t2')invalid()
            ready=true
            clearTimeout(timeout)
            resolve(api)
          }else{
            const match=/^PICK\t(\d{1,3})$/.exec(cmd)
            if(!match)invalid()
            const now=Date.now()
            if(now>=until){until=now+1000;picks=0}
            if(++picks>128)invalid()
            const index=Number(match[1])
            wire.select(index)
            onPick(index)
          }
        }
      }catch{stop('NATIVE_VIEW_PROTOCOL')}
    })
    send('H\t2\n')
  })
}

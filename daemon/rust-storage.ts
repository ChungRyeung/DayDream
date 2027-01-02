// Synchronous facade for the SQLite subset used by Store and Ownership.
// Rust alone owns the connection, its lock and every transaction in M7.
import type {DatabaseSync} from 'node:sqlite'
import {MessageChannel, type MessagePort, receiveMessageOnPort, Worker} from 'node:worker_threads'
import {dirname,join,relative} from 'node:path'
import {existsSync,lstatSync,readFileSync,realpathSync} from 'node:fs'
import {Problem} from '../shared/contracts.ts'
import {sha} from '../shared/local.ts'
import {executionBinary, m7, m8, m9, quarantineExecution, storageDecisions, storageProcess} from './rust-host.ts'
import {preflightOwnership,registryPath} from './ownership.ts'

const modes={probe:10,instance:11,registry:12,create:13,canvas:14,report:15,snapshot:16,transfer:17}
type Mode=keyof typeof modes
type Cell=number|string|null
type Row=Record<string,Cell>
const max=128*1024*1024
let serial=0
type Bridge={port:MessagePort;worker:Worker;latch:Int32Array;refs:number;lost:boolean}
let shared:Bridge|undefined
function connect(){
  const {port1:port,port2}=new MessageChannel()
  const latch=new Int32Array(new SharedArrayBuffer(12))
  const root=process.env.SystemRoot??'C:\\Windows'
  const worker=new Worker(new URL('./storage-worker.ts',import.meta.url),{
    workerData:{port:port2,latch},transferList:[port2],execArgv:[],
    env:{SystemRoot:root,WINDIR:root,PATH:join(root,'System32')},
  })
  const bridge:Bridge={port,worker,latch,refs:0,lost:false}
  const lost=()=>{
    if(bridge.refs>0){
      bridge.lost=true
      quarantineExecution()
    }
  }
  worker.on('error',lost)
  worker.on('message',lost)
  worker.on('exit',lost)
  worker.unref()
  port.unref()
  return bridge
}
function preserve():never{throw new Problem(503,'M7_PROFILE_PRESERVE')}
function unknown(bridge:Bridge):never{
  bridge.lost=true
  quarantineExecution()
  throw new Problem(503,'M7_STORAGE_UNKNOWN')
}
function packet(op:number,sql:string,args:Cell[]){
  const size=9+Buffer.byteLength(sql)+args.reduce<number>((n,v)=>n+(v===null?1:typeof v==='number'?9:5+Buffer.byteLength(v)),0)
  if(size-4>max||args.length>32)throw new Problem(413,'M7_STORAGE_LIMIT')
  const b=Buffer.allocUnsafeSlow(size)
  b.writeUInt32LE(size-4)
  b[4]=op
  let pos=5
  const text=(s:string)=>{
    if(s.includes('\0')||!s.isWellFormed())throw new Problem(400,'INVALID_INPUT')
    const count=b.write(s,pos+4,'utf8')
    b.writeUInt32LE(count,pos)
    pos+=4+count
  }
  text(sql)
  for(const value of args){
    if(value===null)b[pos++]=0
    else if(typeof value==='number'&&Number.isSafeInteger(value)){
      b[pos++]=1
      b.writeBigInt64LE(BigInt(value),pos);pos+=8
    }else if(typeof value==='string'){
      b[pos++]=2
      text(value)
    }else throw new Problem(400,'INVALID_INPUT')
  }
  return b
}
function decode(b:Buffer){
  let pos=5
  const int=()=>{const n=b.readUInt32LE(pos);pos+=4;return n}
  const long=()=>{
    const n=Number(b.readBigInt64LE(pos));pos+=8
    if(!Number.isSafeInteger(n))throw Error()
    return n
  }
  const text=()=>{
    const n=int()
    if(pos+n>b.length)throw Error()
    const s=b.toString('utf8',pos,pos+n);pos+=n
    return s
  }
  const changes=int(),lastInsertRowid=long(),cols=int(),length=int()
  if(cols>128||length>1_000_000)throw Error()
  const names=Array.from({length:cols},text)
  const rows:Row[]=[]
  for(let i=0;i<length;i++){
    const row:Row=Object.create(null)
    for(const name of names){
      const type=b[pos++]
      if(type===0)row[name]=null
      else if(type===1)row[name]=long()
      else if(type===2)row[name]=text()
      else throw Error()
    }
    rows.push(row)
  }
  if(pos!==b.length)throw Error()
  return {rows,changes,lastInsertRowid}
}
function verifyPath(path:string){
  if(relative(dirname(path),realpathSync.native(dirname(path))))preserve()
  for(const suffix of ['','-wal','-shm','-journal']){
    const file=path+suffix
    const stat=lstatSync(file,{throwIfNoEntry:false})
    if(stat&&(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||relative(file,realpathSync.native(file))))preserve()
  }
}
export function storageDb(path:string,mode:Mode):DatabaseSync{
  if(!m7)throw new Problem(409,'M7_REQUIRED')
  verifyPath(path)
  const exe=executionBinary('Storage')
  if(!exe)preserve()
  const id=++serial,bridge=shared??=connect()
  bridge.refs++
  let closed=false,transaction=false
  const exchange=(op:number,frame:Buffer)=>{
    if(closed)throw new Error('DATABASE_CLOSED')
    if(bridge.lost||Atomics.load(bridge.latch,1))unknown(bridge)
    Atomics.store(bridge.latch,0,0)
    let data:Buffer
    try{
      bridge.port.postMessage({id,frame,exe:op>=10?exe:undefined,closing:op===5},[frame.buffer as ArrayBuffer])
      if(Atomics.wait(bridge.latch,0,0,op===6?6000:30000)==='timed-out')unknown(bridge)
      const msg=receiveMessageOnPort(bridge.port)?.message
      if(!(msg instanceof Uint8Array)||Atomics.load(bridge.latch,1))unknown(bridge)
      data=Buffer.from(msg.buffer,msg.byteOffset,msg.byteLength)
    }catch{return unknown(bridge)}
    return data
  }
  const call=(op:number,sql='',args:Cell[]=[])=>{
    const data=exchange(op,packet(op,sql,args))
    const errcode=data.readInt32LE()
    transaction=!!data[4]
    if(errcode===1001)preserve()
    if(errcode)throw Object.assign(Error('SQLITE_'+errcode),{code:'ERR_SQLITE_ERROR',errcode})
    try{return decode(data)}catch{return unknown(bridge)}
  }
  function detach(){
    storageDecisions(id)
    storageProcess(id)
    closed=true
    if(--bridge.refs===0){
      shared=undefined
      bridge.port.close()
      void bridge.worker.terminate()
    }
  }
  try{call(modes[mode],path)}catch(e){detach();throw e}
  storageProcess(id,Atomics.load(bridge.latch,2)>>>0)
  if(m8&&(mode==='canvas'||mode==='create'))storageDecisions(id,input=>{
    // Reframe [size, rule] as [size, 6, rule] without touching transaction state.
    const frame=Buffer.allocUnsafeSlow(input.length+1)
    frame.writeUInt32LE(frame.length-4,0)
    frame[4]=6
    input.copy(frame,5,4)
    return exchange(6,frame)
  })
  return {
    get isTransaction(){return transaction},
    exec(sql:string){call(1,sql)},
    prepare(sql:string){
      const all=(...args:Cell[])=>call(3,sql,args).rows
      // Never materialize an entire backup or activity history for iterate().
      // Transfer reads use a single locked connection; keep the original
      // ORDER BY, LIMIT and bindings inside the subquery.
      function* iterate(...args:Cell[]){
        if(!sql.startsWith('SELECT ')){yield* all(...args);return}
        let offset=0,limit=64
        const paged='SELECT * FROM ('+sql+') LIMIT ? OFFSET ?'
        for(;;){
          let page:Row[]
          try{page=call(3,paged,[...args,limit,offset]).rows}
          catch(e){
            if((e as {errcode?:number}).errcode!==18||limit===1)throw e
            limit=Math.max(1,Math.floor(limit/2))
            continue
          }
          yield* page
          if(page.length<limit)return
          offset+=page.length
        }
      }
      return {
        get:(...args:Cell[])=>call(2,sql,args).rows[0],
        all,iterate,
        run(...args:Cell[]){
          const {changes,lastInsertRowid}=call(4,sql,args)
          return {changes,lastInsertRowid}
        },
      }
    },
    close(){if(!closed)try{if(!bridge.lost)call(5)}finally{detach()}},
  } as unknown as DatabaseSync
}

export type StorageInventory={
  schema:number;reader:number;requests:number;events:number;claims:number;receipts:number;pending:number
}
export function inspectProfile(dir:string,inspect?:(db:DatabaseSync)=>void,registry=registryPath): StorageInventory{
  let db:DatabaseSync|undefined
  try{
    db=storageDb(join(dir,'canvas.sqlite'),'probe')
    const profileId=String(db.prepare('SELECT id FROM profile').get()?.id??'')
    const marker=join(dir,'profile.v2')
    verifyPath(marker)
    if(!/^[a-f0-9]{32}$/.test(profileId)||!existsSync(marker)||readFileSync(marker,'utf8')!==profileId)preserve()
    const count=(query:string)=>Number(db!.prepare(query).get()?.n)
    const inventory:StorageInventory={schema:2,reader:0,
      requests:count('SELECT count(*) n FROM requests'),events:count('SELECT count(*) n FROM events'),
      claims:count("SELECT count(DISTINCT json_extract(data,'$.runId')) n FROM requests WHERE json_extract(data,'$.action')='apply'"),
      receipts:0,pending:0}
    const claim=db.prepare("SELECT data FROM requests WHERE owner='pc' AND key=?")
    function request(key:string){
      const row=claim.get(key)
      if(!row)preserve()
      return JSON.parse(String(row.data))
    }
    const rows=db.prepare('SELECT kind,key,data,digest FROM objects ORDER BY rowid')
    for(const row of rows.iterate()){
      const raw=String(row.data)
      if(sha(raw)!==row.digest)preserve()
      if(row.kind==='profile-compatibility')inventory.reader=JSON.parse(raw).protection
      if(['receipt','file-receipt','file-group'].includes(String(row.kind))){
        const value=JSON.parse(raw)
        inventory.receipts++
        if(value.pending||value.request||['preparing','pending','partial','applying','undoing','recovery_required'].includes(value.state))
          inventory.pending++
        if(row.kind==='receipt'){
          if(value.applyRequest){
            const original=request(value.applyRequest)
            if(original.action!=='apply'||original.target!==value.runId||original.runId!==value.runId||
                (original.result?.id&&original.result.id!==value.id))preserve()
          }
          if(value.request){
            const active=request(value.request)
            if(active.status!=='accepted'||active.runId!==value.runId||
              !['apply','undo','recover'].includes(active.action)||
              active.target!==(active.action==='apply'?value.runId:value.id))preserve()
          }
        }else if(row.kind==='file-receipt'&&value.request){
          const prior=request(value.request)
          if(!['local-files','offline-file-recovery'].includes(prior.action)||prior.result?.receiptId!==value.id)preserve()
        }else if(row.kind==='file-group'&&value.pending){
          const pending=request(value.pending)
          if(!value.lease||pending.status!=='accepted'||pending.result?.group!==value.id||
            !['pc-file-group','pc-group-resume','pc-group-stop','pc-group-undo'].includes(pending.action))preserve()
        }
      }
    }
    if(!inventory.reader&&(inventory.requests||inventory.events||inventory.receipts))preserve()
    // The private M7 profile always uses the sibling ownership registry.
    // Explicit fixture paths can instead bind their registry at Engine startup.
    const privateProfile=m9||!relative(dir,join(dirname(registryPath),'profile'))
    if(inventory.receipts&&privateProfile&&
        !existsSync(join(registryPath,'registry.sqlite')))throw new Problem(503,'REGISTRY_MISSING')
    const read=db.prepare('SELECT data,digest FROM objects WHERE kind=? AND key=?')
    preflightOwnership(profileId,dir,(kind,id)=>{
      const row=read.get(kind,id)
      if(!row||sha(String(row.data))!==row.digest)preserve()
      return JSON.parse(String(row.data))
    },privateProfile?registryPath:registry)
    inspect?.(db)
    return inventory
  }catch(e){
    if(e instanceof Problem)throw e
    return preserve()
  }finally{db?.close()}
}

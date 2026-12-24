import { relative, resolve } from 'node:path'
import type { Store } from './store.ts'
import { sha,hashBody } from '../shared/local.ts'
import { type Run, Problem } from '../shared/contracts.ts'
import { readSelectedFile, verifyCopy, type TextFile } from './workspace.ts'
import { attemptRoot } from './attempt-space.ts'

type Submitted = { role:string; sub:string; files:{path:string;digest:string}[]; at:string }
type Notice = { runId:string; role:string; folder:string; changed:string[]; at:string; uncertain:boolean }
const kind='submitted-editor'
export function rememberEdit(store:Store,r:Run,role:string,folder:string,files:TextFile[]){
  const sub=relative(attemptRoot(store,r.attemptId),folder)
  if(sub!=='handoff'&&!/^s\d+-[a-f0-9]{7}[/\\]operator-[a-f0-9-]{36}$/i.test(sub))
    throw new Problem(409,'STALE_HANDOFF')
  const previous=store.find<Submitted[]>(kind,r.id)??[]
  store.save(kind,r.id,[...previous.filter(row=>row.sub!==sub),{role,sub,at:new Date().toISOString(),
    files:files.map(f=>({path:f.path,digest:sha(f.content)}))}])
}

export function editMonitor(store:Store){
  let pending:Promise<Notice[]>|undefined
  let next=0,position=0
  const notices=new Map<string,Notice[]>()
  async function scan(selected?:string){
    const ids=store.keys(kind)
    const batch=new Set<string>()
    if(selected&&ids.includes(selected))batch.add(selected)
    for(let n=0;n<Math.min(6,ids.length);n++)batch.add(ids[(position++)%ids.length])
    for(const runId of batch){
      const r=store.get(runId)
      const rows:Notice[]=[]
      for(const item of store.read<Submitted[]>(kind,runId)){
        if(item.sub!=='handoff'&&!/^s\d+-[a-f0-9]{7}[/\\]operator-[a-f0-9-]{36}$/i.test(item.sub))continue
        const changed:string[]=[]
        let folder='',uncertain=false
        try{
          folder=resolve(attemptRoot(store,r.attemptId),item.sub)
          const files:TextFile[]=[]
          for(const entry of item.files){
            const {file}=await readSelectedFile(folder,entry.path)
            if(sha(file.content)!==entry.digest)changed.push(file.path)
            files.push(file)
          }
          await verifyCopy(folder,files)
        }catch{uncertain=true}
        if(uncertain||changed.length)rows.push({runId,role:item.role,at:item.at,folder,changed,uncertain})
      }
      notices.set(runId,rows)
    }
    return [...notices.values()].flat()
  }
  return async(selected?:string)=>{
    if(!pending||Date.now()>=next){
      next=Infinity
      pending=scan(selected).finally(()=>{next=Date.now()+4000})
    }
    const rows=await pending
    return {rows,revision:hashBody(rows)}
  }
}

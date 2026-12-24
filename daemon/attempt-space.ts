import { join, relative, resolve, isAbsolute, parse, sep } from 'node:path'
import { mkdir, statfs, access } from 'node:fs/promises'
import { constants, existsSync, lstatSync, realpathSync } from 'node:fs'
import { Problem, type Run } from '../shared/contracts.ts'
import { secureHome } from './profile.ts'
import type { Store } from './store.ts'

type Pin={parent:string;identity:string}
const configured=()=>[...new Set((process.env.DAYDREAM_WORK_ROOTS??'').split(';').map(p=>p.trim())
  .filter(p=>/^[A-Za-z]:[\\/]/.test(p)&&!p.slice(2).includes(':')).slice(0,8)
  .map(p=>resolve(p,'DayDream-work')))]
function identity(p:string){
  const st=lstatSync(p,{bigint:true})
  if(st.isSymbolicLink()||!st.isDirectory()||relative(realpathSync.native(p),p))
    throw new Problem(409,'ATTEMPT_SPACE_CHANGED')
  return [st.dev,st.ino,st.birthtimeNs].join('/')
}
function inside(root:string,p:string){
  const sub=relative(root,p)
  return !isAbsolute(sub)&&sub!=='..'&&!sub.startsWith('..'+sep)
}
// Keep previously assigned volumes protected even if removed from the next launch.
// Protection never makes an old location eligible for new work or opens it.
const remembered=new Set<string>()
export function rememberWorkRoots(store:Store){
  for(const key of store.keys('attempt-space')){
    const p=store.find<Pin>('attempt-space',key)?.parent
    if(p&&isAbsolute(p)&&parse(p).base.toLowerCase()==='daydream-work')remembered.add(resolve(p))
  }
}
export const managedWorkRoots=()=>[...new Set([...configured(),...remembered])]
export const protectedWorkRoot=(dir:string)=>managedWorkRoots().some(p=>inside(dir,p)||inside(p,dir))
const opened=new Map<string,string>()
export function attemptRoot(store:Store,id:string){
  if(!/^[a-f0-9-]{36}$/i.test(id))throw new Problem(409,'INVALID_ATTEMPT')
  const pin=store.find<Pin>('attempt-space',id)
  if(!pin)return join(store.dir,'attempts',id)
  if(!configured().includes(pin.parent)||identity(pin.parent)!==pin.identity||!existsSync(join(pin.parent,'.ac-owner')))
    throw new Problem(409,'ATTEMPT_SPACE_CHANGED')
  if(opened.get(pin.parent)!==pin.identity){
    secureHome(pin.parent)
    opened.set(pin.parent,pin.identity)
  }
  return join(pin.parent,id)
}
export function clientAttempt(home:string,id:string,folder:string){
  const base=[join(home,'attempts'),...configured()].map(p=>join(p,id)).find(p=>inside(p,folder))
  if(!base||relative(base,realpathSync.native(base)))throw new Problem(409,'STALE_HANDOFF')
  return base
}
export function attemptForSlot(s:Store,cwd:string){
  for(const part of resolve(cwd).split(sep)){
    if(/^[a-f0-9-]{36}$/i.test(part)&&inside(attemptRoot(s,part),cwd))return part
  }
}
export async function chooseAttempt(s:Store,r:Run){
  const fallback=join(s.dir,'attempts'), project=resolve(r.input.dir)
  await mkdir(fallback,{recursive:true})
  if(s.find('attempt-space',r.attemptId))return attemptRoot(s,r.attemptId)
  const choices: (Pin&{same:number;free:number})[]=[]
  for(const parent of [fallback,...configured()]){
    if(inside(project,parent)||inside(parent,project))continue
    try{
      if(parent!==fallback){
        if(inside(s.dir,parent)||inside(parent,s.dir)||(existsSync(parent)&&!existsSync(join(parent,'.ac-owner'))))continue
        secureHome(parent)
        opened.set(parent,identity(parent))
      }
      const before=identity(parent)
      await access(parent,constants.W_OK|constants.R_OK)
      const fs=await statfs(parent),free=fs.bavail*fs.bsize
      if(free<64*1024*1024||identity(parent)!==before)continue
      choices.push({parent,identity:before,free,same:Number(!relative(parse(project).root,parse(parent).root))})
    }catch{continue}
  }
  const best=choices.sort((a,b)=>b.same-a.same||b.free-a.free)[0]
  if(!best)throw new Problem(409,'NO_PRIVATE_SPACE')
  if(best.parent!==fallback){
    s.save('attempt-space',r.attemptId,{parent:best.parent,identity:best.identity})
    remembered.add(best.parent)
  }
  return attemptRoot(s,r.attemptId)
}

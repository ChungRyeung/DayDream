// M9 owns the original profile only after the Rust cutover journal and its
// registry witness agree. Do not promote the presence of a marker to a grant.
import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {lstatSync,realpathSync,existsSync} from 'node:fs'
import {isAbsolute,join,relative,resolve,sep} from 'node:path'
import {Problem} from '../shared/contracts.ts'
import type {Store} from './store.ts'
import type {Bot,Item,Rule} from './bot-state.ts'

export const m9=process.env.DAYDREAM_M9==='1'
// Stop legacy entry points of this build from reopening a preparing or
// activated profile, including during the gap between two offline commands.
export function requireProfileEngine(dir:string){
  if(!m9&&['prepared','active'].some(name=>existsSync(join(dir,'.daydream-m9',name))))
    throw new Problem(503,'M9_CUTOVER_REQUIRED')
}
export const automationEnabled=!m9||process.env.DAYDREAM_M9_AUTOMATION==='1'
export const automationNote=automationEnabled?'':'예약·파일 감시·외부 이벤트가 정지되어 있습니다. 규칙을 검토하고 데몬을 종료한 뒤 DayDream.exe --enable-automation workbench로 재개하세요.'
const generation=process.env.DAYDREAM_M9_GENERATION

const fail=():never=>{throw new Problem(503,'M9_CUTOVER_REQUIRED')}
export function activeProfile(home:string,exe:string){
  const {AC_HOME,LOCALAPPDATA,SystemRoot}=process.env
  if(!generation||!/^[a-f0-9]{64}$/.test(generation)||!AC_HOME||!LOCALAPPDATA||
    !isAbsolute(AC_HOME)||!isAbsolute(LOCALAPPDATA)||relative(home,AC_HOME)||
    process.env.AC_STUDIO_PREVIEW==='1'||process.env.DAYDREAM_M6_ROOT) return fail()
  const system=SystemRoot??'C:\\Windows'
  try{
    if(relative(realpathSync.native(home),home)||!lstatSync(home).isDirectory())return fail()
    const probe=spawnSync(exe,['--cutover','status'],{
      cwd:join(system,'System32'),env:{SystemRoot:system,WINDIR:system,PATH:join(system,'System32'),
        LOCALAPPDATA,AC_HOME:home},windowsHide:true,shell:false,timeout:15000,maxBuffer:65536,encoding:'utf8'})
    if(probe.error||probe.status!==0)return fail()
    const proof=JSON.parse(probe.stdout)
    if(proof.state!=='active'||proof.generation!==generation||!(/^[a-f0-9]{32}$/.test(proof.profile)))return fail()
    return String(proof.profile)
  }catch{return fail()}
}
function within(root:string,path:string){
  const d=relative(root,path)
  return !isAbsolute(d)&&d!=='..'&&!d.startsWith('..'+sep)
}
export function projectDirectory(path:string){
  const home=process.env.AC_HOME,local=process.env.LOCALAPPDATA
  try{
    if(!home||!local||!/^[A-Za-z]:[\\/]/.test(path)||path.length<=3||path.length>2048||
        path.slice(2).split(/[\\/]/).some(p=>/[ .]$|[:\0]/.test(p)))throw Error()
    const dir=realpathSync.native(path),stat=lstatSync(path)
    if(!stat.isDirectory()||stat.isSymbolicLink()||dir.length<=3||relative(dir,resolve(path)))throw Error()
    const protectedDirs=[home,join(local,'AgentCanvas-ownership'),join(local,'DayDream-Drafts')]
    if(protectedDirs.some(p=>within(p,dir)||within(dir,p)))throw Error()
    return dir
  }catch{throw new Problem(403,'M9_PROJECT_REQUIRED')}
}

// Executed once per activation, before HTTP, terminal and schedule listeners.
// A crash before commit leaves the previous generation intact. PC history,
// pending delivery records and bot conversations stay available for review.
export function reconcileCutover(store:Store){
  if(!m9||store.recoveryOnly)return
  if(!generation)return fail()
  store.tx(()=>{
    if(store.find<string>('native-cutover','generation')===generation)return
    const at=new Date().toISOString()
    const current=store.find<number>('remote-auth','generation')??0
    if(!Number.isSafeInteger(current)||current<0||current>=Number.MAX_SAFE_INTEGER)return fail()
    store.save('remote-auth','generation',current+1)
    store.save('remote','access',{epoch:randomUUID(),runs:{},flows:{}})
    for(const id of store.keys('remote-device')){
      const d=store.read<{revokedAt?:string}>('remote-device',id)
      store.save('remote-device',id,{...d,revokedAt:d.revokedAt??at,tokenHash:''})
    }
    for(const id of store.keys('personal-bot')){
      const bot=store.read<Bot>('personal-bot',id)
      if(bot.shared)store.save('personal-bot',id,{...bot,shared:false,version:bot.version+1})
    }
    for(const id of store.keys('bot-rule')){
      const rule=store.read<Rule>('bot-rule',id)
      if(!rule.logs.some(entry=>entry.status==='queued'))continue
      for(const entry of rule.logs){
        if(entry.status!=='queued')continue
        entry.status='skipped'
        entry.reason='M9_REVIEW_REQUIRED'
      }
      store.save('bot-rule',id,rule)
    }
    for(const id of store.keys('bot-item')){
      const item=store.read<Item>('bot-item',id)
      if(item.question?.deadline||item.pending&&!item.runId){
        const q=item.question
        const question=q&&{text:q.text,choices:q.choices,node:q.node,guidance:q.guidance}
        store.save('bot-item',id,{...item,question,answer:undefined,pending:false,
          status:q?'needs_response':'waiting',reason:'M9_REVIEW_REQUIRED',version:item.version+1})
      }
    }
    store.save('native-cutover','generation',generation)
  })
}

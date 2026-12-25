import {lstat,readdir,realpath} from 'node:fs/promises'
import {join,win32} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {stripVTControlCharacters} from 'node:util'
import {home} from '../shared/local.ts'
import {environment,executableRevision,probeCloud} from './cloud.ts'
import {openPty} from './conpty.ts'
import type {Quota} from './usage-report.ts'

const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
// Claude displays local wall time, sometimes without a date or year. Only
// resolve an unambiguous future instant in the stated local window.
function resetTime(text:string,at:number,window:number){
  const m=/^Resets(?:([a-z]{3})(\d{1,2}),)?(\d{1,2})(?::(\d{2}))?(am|pm)?\(([\w/+-]+)\)/i.exec(text)
  if(!m||m[6]!==Intl.DateTimeFormat().resolvedOptions().timeZone)return
  const month=m[1]?months.indexOf(m[1]):undefined
  const h=Number(m[3]),min=Number(m[4]??0)
  if(month===-1||min>59||(m[5]?h<1||h>12:h>23))return
  const hr=m[5]?h%12+(m[5].toLowerCase()==='pm'?12:0):h
  const start=new Date(at)
  const matches:number[]=[]
  for(let d=0;d<=Math.ceil(window/1440);d++){
    const date=new Date(start.getFullYear(),start.getMonth(),start.getDate()+d,hr,min)
    if(month!=null&&(date.getMonth()!==month||date.getDate()!==Number(m[2])))continue
    if(date.getHours()!==hr||date.getMinutes()!==min||+date<=at||+date>at+window*60000)continue
    if(new Date(+date+3600000).getHours()===hr||new Date(+date-3600000).getHours()===hr)return
    matches.push(+date)
  }
  return matches.length===1?matches[0]:undefined
}

// Only recognize the CLI's two plan rows. Never treat credits, per-model
// limits, recent conversation summaries or the local activity table as usage.
export function claudePlanRows(frame:string,at:number):Quota[]{
  const text=stripVTControlCharacters(frame).replace(/\s/g,'')
  if(!/Usage/i.test(text)||/Failedtoloadusagedata/i.test(text))return []
  const rows:Quota[]=[]
  for(const [label,window] of [['Currentsession',300],['Currentweek(allmodels)',10080]] as const){
    const pos=text.lastIndexOf(label)
    if(pos===-1)continue
    const fragment=text.slice(pos+label.length,pos+label.length+200)
    const read=/^[\u2580-\u259fX·.─-]{0,130}(\d{1,3}(?:\.\d+)?)%used/i.exec(fragment)
    if(!read||Number(read[1])>100)continue
    const percent=Number(read[1])
    rows.push({window,percent,reset:resetTime(fragment.slice(read[0].length),at,window),reached:percent===100})
  }
  return rows
}

const folder=join(home,'claude-usage')
async function verifyFolder(){
  if(!/^[a-z]:[\\/]/i.test(folder)||!(await lstat(folder)).isDirectory()||
    win32.normalize(await realpath(folder)).toLowerCase()!==folder.toLowerCase()||
    (await readdir(folder)).length)throw Error('USAGE_DIR')
}

export async function claudeAccountUsage(){
  const profile=await probeCloud('claude')
  const status=(status:string)=>({status,at:Date.now()})
  if(!profile.executable)return status('offline')
  if(!profile.available||profile.auth!=='claude.ai')
    return status(profile.reasons.includes('CLAUDE_LOGIN_REQUIRED')?'login':'unavailable')
  if(await executableRevision(profile.executable)!==profile.cliRevision)return status('unavailable')
  try{await verifyFolder()}catch{return status('setup')}
  // Leave the generation adapter's environment unchanged. The umbrella
  // switch also blocks /usage. Keep telemetry, crash reporting and updates off.
  const env=environment('claude',process.env)
  delete env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
  env.DISABLE_ERROR_REPORTING='1'
  env.DISABLE_FEEDBACK_COMMAND='1'
  let frames:Buffer[]=[],bytes=0,ended=false
  const terminal=await openPty({
    executable:profile.executable,cwd:folder,env,cols:120,rows:52,
    args:['--safe-mode','--setting-sources','','--settings','{"disableAllHooks":true}','--tools','','--strict-mcp-config'],
    onData:b=>{
      bytes+=b.length
      if(bytes>512*1024)throw Error('FRAME_LIMIT')
      frames.push(b)
    },
    onExit:()=>{ended=true},
  })
  const until=Date.now()+23000
  const screen=()=>stripVTControlCharacters(Buffer.concat(frames).toString('utf8')).replace(/\s/g,'')
  const blocked=(s:string)=>/trustthisfolder|safetycheck|Entertoconfirm|log(?:in|out)|sign(?:in|out)|bypasspermissions/i.test(s)
  try{
    // A trust, authentication or setup prompt must be handled outside the
    // dashboard by the user. Never send Enter to an unexpected prompt.
    while(!ended&&Date.now()<until){
      await wait(200)
      const s=screen()
      if(blocked(s))return status('setup')
      if(!s.includes('ClaudeCode')||!s.includes('safe-mode')||!/[>❯]/.test(s)||!s.includes('shortcuts'))continue
      await verifyFolder()
      frames=[]
      terminal.write(Buffer.from('/usage'))
      await wait(1000)
      const menu=screen()
      if(ended||blocked(menu)||!menu.includes('/usage'))return status('no-report')
      await verifyFolder()
      terminal.write(Buffer.from('\r'))
      let partial:Quota[]=[]
      while(!ended&&Date.now()<until){
        await wait(300)
        const frame=Buffer.concat(frames).toString('utf8')
        if(/Failedtoloadusagedata/i.test(screen()))return status('no-report')
        partial=claudePlanRows(frame,Date.now())
        if(partial.length===2||partial.length&&screen().includes('Esctocancel'))break
      }
      return partial.length?{...status('connected'),limits:partial}:status('no-report')
    }
    return status('no-report')
  }finally{
    frames=[]
    terminal.close()
  }
}

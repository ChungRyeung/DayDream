// Offline comparison of four previously generated benchmark reports. The
// program has no provider client and never opens a project or executes cases.
import { open, lstat } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { checkedDirectory } from '../daemon/workspace.ts'

const modes = ['single','local','mixed','parallel']
const kinds = new Set(['wrong-expectation','missing-test','multi-file','legacy-failure','conflict','bug'])
const digest = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const revision = (s) => typeof s === 'string' && (/^[0-9a-f]{40}$/.test(s) || digest(s))
const number = (n) => Number.isFinite(n) && n >= 0
const count = (n) => Number.isSafeInteger(n) && n >= 0
function requireField(ok, code = 'INVALID_REPORT') {
  if (!ok) throw Error(code)
}

async function readReport(name) {
  requireField(/\.json$/i.test(name) && !/^(?:[\\/]{2}|[a-z]:[^\\/])/i.test(name) &&
    !name.replace(/^[a-z]:/i,'').includes(':'), 'LOCAL_JSON_REQUIRED')
  const path = resolve(name)
  await checkedDirectory(dirname(path))
  const stat = await lstat(path,{bigint:true})
  requireField(stat.isFile() && stat.nlink===1n && stat.size>0n && stat.size<=8n*1024n*1024n)
  const file = await open(path,'r')
  try {
    const data=Buffer.alloc(Number(stat.size)+1)
    const {bytesRead}=await file.read(data)
    const end=await file.stat({bigint:true})
    requireField(stat.ino===end.ino && stat.dev===end.dev && stat.ctimeNs===end.ctimeNs &&
      stat.size===end.size && bytesRead===Number(stat.size))
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,bytesRead)))
  } finally { await file.close() }
}

function tokens(row) {
  const u=row.usage
  if(!u || !count(row.calls) || row.calls===0) return null
  if(count(u.input_tokens) && count(u.output_tokens) && row.calls===1)
    return u.input_tokens+u.output_tokens
  if(count(u.input) && count(u.output) && u.unknown===0) return u.input+u.output
  return null
}
function metric(rows, get, median=false) {
  const values=rows.map(get).filter(number).sort((a,b)=>a-b)
  if (!values.length) return null
  const mid=Math.floor(values.length/2)
  const value=median ? (values[mid]+values[Math.floor((values.length-1)/2)])/2 :
    values.reduce((total,n)=>total+n,0)
  return {value,reportedCases:values.length}
}
function verdict(row) {
  if (row.error) return 'error'
  if (row.blocked) return 'blocked'
  if (!row.success) return 'failed'
  requireField(row.originalIntact===true,'ORIGINAL_NOT_PRESERVED')
  if (row.kind==='conflict') {
    requireField(row.state==='review_blocked' && row.reason==='MERGE_CONFLICT')
    return 'preserved'
  }
  requireField(row.state==='waiting_approval' && row.hiddenPassed===true,'HOLDOUT_REQUIRED')
  return 'passed'
}

async function main(paths) {
  requireField(paths.length===4,'FOUR_REPORTS_REQUIRED')
  const reports=new Map()
  for(const path of paths) {
    const r=await readReport(path)
    requireField(r?.dataset==='owner-supplied' && modes.includes(r.mode),'REAL_REPORTS_ONLY')
    requireField(!reports.has(r.mode),'DUPLICATE_MODE')
    requireField(digest(r.taskDigest) && digest(r.suiteDigest) &&
      typeof r.local==='string' && r.local.length && typeof r.node==='string' &&
      typeof r.version==='string' && /^\d+\.\d+\.\d+$/.test(r.version) &&
      typeof r.platform==='string' && typeof r.architecture==='string' &&
      Array.isArray(r.rows) && r.rows.length===10)
    const data=new Map()
    for (const row of r.rows) {
      requireField(row?.method===r.mode && typeof row.success==='boolean' &&
        typeof row.name==='string' && /^[a-z][a-z0-9_-]{0,47}$/.test(row.name) && !data.has(row.name))
      requireField(row.originalIntact!==false,'ORIGINAL_NOT_PRESERVED')
      requireField(revision(row.sourceCommit) && revision(row.commit) && digest(row.inputHash) &&
        digest(row.baselineDigest) && kinds.has(row.kind),'MISSING_BASELINE')
      data.set(row.name,row)
    }
    requireField(new Set(r.rows.map(x=>x.inputHash)).size===10,'DUPLICATE_INPUT')
    reports.set(r.mode,{meta:r,data})
  }
  const {meta, data}=reports.get('single')
  const cases=[...data.keys()].sort()
  const methods={}
  for (const mode of modes) {
    const other=reports.get(mode)
    for (const field of ['version','node','platform','architecture','suiteDigest','taskDigest','local'])
      requireField(meta[field]===other.meta[field],'ENVIRONMENT_OR_SUITE_CHANGED')
    const rows=cases.map(name=>{
      const row=other.data.get(name)
      requireField(row && ['kind','sourceCommit','inputHash','commit','baselineDigest']
        .every(k=>row[k]===data.get(name)[k]),'BASELINE_CHANGED')
      return row
    })
    const results=rows.map(verdict)
    const total=key=>metric(rows,r=>r[key])
    const median=key=>metric(rows,r=>r[key],true)
    methods[mode]={
      outcomes:Object.fromEntries(['passed','preserved','blocked','failed','error'].map(k=>
        [k,results.filter(x=>x===k).length])),
      calls:total('calls'),reportedTokens:metric(rows,tokens),
      manualInterventions:total('manualInterventions'),userWaitMs:total('userWaitMs'),
      medianFirstStatusMs:median('firstStatusMs'),medianReviewMs:median('reviewMs'),
      medianTotalMs:median('totalMs'),medianTemporaryBytes:median('diskBytes'),
      intactCases:rows.filter(row=>row.originalIntact===true).length,
    }
  }
  // Do not export project names, model aliases, paths, full run records,
  // prompts, model replies or source commits in this shareable summary.
  return { version:meta.version, dataset:'owner-supplied',caseCount:cases.length,methods,
    cases:cases.map((name,index)=>({case:index+1,kind:data.get(name).kind,
      outcomes:Object.fromEntries(modes.map(mode=>[mode,verdict(reports.get(mode).data.get(name))]))})) }
}
main(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{
  const known=['FOUR_REPORTS_REQUIRED','LOCAL_JSON_REQUIRED','INVALID_REPORT','REAL_REPORTS_ONLY',
    'DUPLICATE_MODE','DUPLICATE_INPUT','ORIGINAL_NOT_PRESERVED','MISSING_BASELINE','BASELINE_CHANGED',
    'ENVIRONMENT_OR_SUITE_CHANGED','HOLDOUT_REQUIRED']
  console.error(known.includes(error.message)?error.message:'CANNOT_READ_REPORT')
  process.exitCode=1
})

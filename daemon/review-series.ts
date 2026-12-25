import type { FastifyInstance } from 'fastify'
import {join} from 'node:path'
import {mkdtemp,rm} from 'node:fs/promises'
import {z} from 'zod'
import {id,Problem,port,looksSecret,clean} from '../shared/contracts.ts'
import {hashBody} from '../shared/local.ts'
import {readPrepared} from './review.ts'
import {approvedPath,diffTrees,type TextFile} from './workspace.ts'
import {projectId} from './project-policy.ts'
import type {Engine} from './engine.ts'
import type {Store} from './store.ts'

const input=z.strictObject({
  runIds:z.array(id).min(1).max(32).refine(v=>new Set(v).size===v.length),
})
const decision=input.extend({
  revision:z.number().int().nonnegative(),
  fingerprint:z.string().regex(/^[a-f0-9]{64}$/),
  verdict:z.enum(['checked','changes_requested']),
  note:z.string().trim().min(1).max(1500).refine(s=>clean(s)===s&&!looksSecret(s)&&
    !/(?:cookie|password|passwd|authorization|secret|토큰|비밀번호)\s*[:=]/i.test(s)),
})
const book='pc-review-series-v1'
type Assessment={at:string;verdict:string;note:string;fingerprint:string;revision:number}
type Piece={path:string;before:string|null;after:string|null}

// Only compose a path when its complete before/after chain is available.
// Never apply a historical patch to the current working directory.
export function composeSeries(sets:Piece[][]){
  const paths=new Map<string,Piece>(),conflicts=new Set<string>(),repeated=new Set<string>()
  for(const changes of sets){
    for(const item of changes){
      const key=approvedPath(item.path).toLowerCase()
      const last=paths.get(key)
      if(!last)paths.set(key,{...item})
      else{
        repeated.add(item.path)
        if(last.path!==item.path||last.after!==item.before)conflicts.add(item.path)
        else last.after=item.after
      }
    }
  }
  const before:TextFile[]=[],after:TextFile[]=[]
  for(const row of paths.values()){
    if(row.before===row.after)continue
    if(row.before!==null)before.push({path:row.path,content:row.before})
    if(row.after!==null)after.push({path:row.path,content:row.after})
  }
  return {before,after,conflicts:[...conflicts],repeated:[...repeated]}
}
function series(store:Store,ids:string[]){
  const runs=ids.map(id=>store.get(id))
  const project=projectId(runs[0].input.dir)
  if(runs.some(r=>r.collected||r.sessionState==='deleted'||projectId(r.input.dir)!==project))
    throw new Problem(403,'SERIES_SCOPE')
  const key=hashBody([project,[...ids].sort()])
  let bytes=0
  const sets:Piece[][]=[]
  const entries=runs.map(r=>{
    let patch='',basis='none'
    if(r.review&&r.input.scope==='applicable'){
      const p=readPrepared(store,r)
      const from=new Map(p.ours.map(f=>[f.path,f.content]))
      const to=new Map(p.final.map(f=>[f.path,f.content]))
      const pieces=r.review.changed.map(path=>{
        const before=from.get(path)??null,after=to.get(path)??null
        bytes+=Buffer.byteLength(before??'')+Buffer.byteLength(after??'')
        return {path,before,after}
      })
      sets.push(pieces)
      basis='final'
      patch=p.patch
    }else if(r.patchHash){
      basis='proposal'
      patch=store.patch(r.id)
    }
    bytes+=Buffer.byteLength(patch)
    if(bytes>8*1024*1024)throw new Problem(413,'SERIES_LIMIT')
    if(looksSecret(patch))throw new Problem(403,'SECRET_DETECTED')
    return {id:r.id,version:r.stateVersion,state:r.state,receipt:r.receiptState,review:r.review?.reviewHash,
      original:r.receiptId,patch,basis,hash:r.review?.finalHash??r.patchHash,check:r.review?.check.status??r.check.status,
      files:r.review?.changed??r.changed??[],
      reviews:(r.team?.reviews??[]).map(v=>({role:v.roleId,target:v.targetHash,attempt:v.attemptId,
        model:r.team?.roles[v.roleId]?.attemptId===v.attemptId?r.team.roles[v.roleId].actualModel??r.team.roles[v.roleId].model:undefined,
        scope:v.scope,verdict:v.verdict,findings:v.findings.length}))}
  })
  const fingerprint=hashBody(entries)
  const previous=store.find<Assessment[]>(book,key)??[]
  const {before,after,repeated,conflicts}=composeSeries(sets)
  const continuous=entries.every(row=>row.basis==='final'&&
    (row.state==='applied'&&row.receipt==='applied'||row.state==='waiting_approval'&&!row.original))&&!conflicts.length
  return {key,before,after,report:{entries,continuous,repeated,conflicts,fingerprint,previous,revision:previous[0]?.revision??0}}
}
export function registerReviewSeries(app:FastifyInstance,engine:Engine){
  const {store}=engine
  for(const save of [false,true]){
    app.post('/api/review-series/'+(save?'note':'view'),async req=>{
      if(req.headers.origin!=='http://127.0.0.1:'+port||req.headers['sec-fetch-site']!=='same-origin'||req.headers['x-canvas-recorded'])
        throw new Problem(403,'STUDIO_PC_ONLY')
      if(save){
        const b=decision.parse(req.body)
        return store.tx(()=>{
          const {key,report}=series(store,b.runIds)
          if(report.revision!==b.revision||report.fingerprint!==b.fingerprint)throw new Problem(409,'STALE_SERIES')
          if(!report.entries.some(row=>row.patch))throw new Problem(409,'NO_PATCH')
          const note={at:new Date().toISOString(),fingerprint:b.fingerprint,revision:b.revision+1,verdict:b.verdict,note:b.note}
          store.save(book,key,[note,...report.previous.slice(0,29)])
          return note
        })
      }
      const b=input.parse(req.body)
      const {before,after,report}=series(store,b.runIds)
      if(!report.continuous||!before.length&&!after.length)return {...report,delta:''}
      const scratch=await mkdtemp(join(engine.home,'review-series-'))
      try{
        const delta=await diffTrees(before,after,join(scratch,'changes'))
        if(looksSecret(delta))throw new Problem(403,'SECRET_DETECTED')
        if(report.fingerprint!==series(store,b.runIds).report.fingerprint)throw new Problem(409,'STALE_SERIES')
        return {...report,delta}
      }finally{await rm(scratch,{recursive:true,force:true,maxRetries:3})}
    })
  }
}

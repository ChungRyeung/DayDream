import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { clean,id,looksSecret,isPaid,paidProviders,Problem } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { directProfile,adviceInstruction,requestAdvice } from './direct-api.ts'
import { guardClaudeWorkspace,requiresLocalInference } from './provider-policy.ts'
import { getOperator } from './workflow-tty.ts'
import { assertProjectAttempt } from './project-policy.ts'
import {registerConsultation} from './pc-consultation.ts'
import type { Engine } from './engine.ts'

const nodeId=z.string().regex(/^(?:role:)?[a-zA-Z0-9_-]{1,64}$/)
const intent=z.strictObject({node:nodeId,questionId:id,provider:z.enum(paidProviders),
  model:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/),input:z.string().trim().min(1).max(4096)})
const valid=(s:string)=>s.isWellFormed()&&s===clean(s)&&!looksSecret(s)&&
  !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|\b[a-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:Users|home|root)\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:token|authorization|password|secret|api[_-]?key|cookie)\s*[:=]/i.test(s)
type Entry={provider:string;model:string;hash:string;at:string;status:string;inputTokens?:number;outputTokens?:number}
type Reader=(req:FastifyRequest)=>string
export function registerAdvice(app:FastifyInstance,engine:Engine,key:Reader,param:Reader){
  const store=engine.store
  const waiting=(req:FastifyRequest|string,node:string)=>{
    if(typeof req!=='string'&&(req.headers.origin||req.headers['sec-fetch-site']))throw new Problem(403,'ADVISOR_PC_REQUIRED')
    const run=store.get(typeof req==='string'?req:param(req)),i=run.input
    if(!run.team||i.automation||i.localOnly||requiresLocalInference(i)||run.collected||
      run.receiptId||run.state!=='running')throw new Problem(403,'ADVISOR_PC_REQUIRED')
    const live=getOperator(engine,run.id).view(run)
    assertProjectAttempt(store,run)
    const history=store.find<Entry[]>('canvas-advice',run.id)??[]
    if(node.startsWith('role:')){
      const role=node.slice(5),target=run.team.roles[role]
      if(!target||!live.paused||!live.participants.includes(role)||!live.editable.includes(role)||
        live.pending[role]||!['ollama','lmstudio'].includes(target.provider)||
        !['code','test','A','B'].includes(target.nodeRole??target.id))throw new Problem(409,'SUBTASK_TARGET_INVALID')
      const q={questionId:target.attemptId,expiresAt:new Date(Date.now()+900000).toISOString()}
      return {run,q,advisor:'panel',history,revision:live.revision,
        n:{config:{question:'이 작업에 적합한 구현 단계와 주의사항을 제안해 주세요.',choices:[]}}}
    }
    if(i.recipe!=='canvas'||run.paused)throw new Problem(403,'ADVISOR_PC_REQUIRED')
    const q=run.team.human?.[node],n=i.graph?.nodes.find(x=>x.id===node&&x.kind==='Human')
    if(!n?.config.duringRun||!n.config.advisor||n.config.advisor==='off'||!q||q.answer||
        Date.parse(q.expiresAt)<=Date.now()||!n.config.question||!valid(n.config.question))
      throw new Problem(409,'STALE_QUESTION')
    const advisor=n.config.advisor
    return {run,q,n,advisor,history,revision:undefined}
  }
  const route='/api/runs/:id/advice'
  registerConsultation(app,engine,key,param,(id,node,question)=>{
    const {run,q,advisor}=waiting(id,node)
    if(advisor!=='gemini'||q.questionId!==question)throw new Problem(409,'STALE_QUESTION')
    return {expires:Date.parse(q.expiresAt),scope:hashBody([run.id,run.attemptId,run.graphHash,
      run.team?.instructionHash,node,q.questionId])}
  })
  app.get(route,async req=>{
    const {node}=z.strictObject({node:nodeId}).parse(req.query)
    const {run,q,n,advisor,history,revision}=waiting(req,node)
    const options=advisor==='panel'&&process.env.DAYDREAM_CANVAS_API==='1'?
      paidProviders.flatMap(provider=>{
        if(provider==='gemini-api'&&process.env.DAYDREAM_GEMINI_PROFESSIONAL!=='1')return []
        const p=directProfile(provider)
        return p.available?p.models.map(model=>({provider,model})):[]
      }):[]
    return {questionId:q.questionId,question:n.config.question,choices:n.config.choices??[],expiresAt:q.expiresAt,
      advisor,options,history,revision,canRequest:engine.slots.get(run.id)?.team?.canRequestAdvice()??false,
      scope:hashBody([run.id,run.attemptId,run.graphHash,run.team?.instructionHash,node,q.questionId,revision])}
  })
  app.post(route+'/native',async req=>{
    const b=z.strictObject({node:nodeId,questionId:id,advisor:z.enum(['gemini','antigravity']),agree:z.literal(true)}).parse(req.body)
    const {run,q,advisor}=waiting(req,b.node)
    if(q.questionId!==b.questionId||advisor!==b.advisor)throw new Problem(409,'STALE_QUESTION')
    const team=engine.slots.get(run.id)!.team!
    const {fresh}=store.claim(key(req),'owner-native-advice',run.id,b,()=>({id:run.id}))
    if(!fresh)throw new Problem(409,'STALE_DECISION')
    // The native CLI calls this gate at dispatch. It does not send token counts back.
    const settle=team.ownerAdvice(b.advisor,undefined,b.node)
    settle.sent()
    settle(undefined)
    return {ok:true}
  })
  const tickets=new Map<string,{pin:string;expires:number}>()
  function prepare(req:FastifyRequest,b:z.infer<typeof intent>){
    const {run,q,advisor,history}=waiting(req,b.node)
    if(advisor!=='panel'||q.questionId!==b.questionId||process.env.DAYDREAM_CANVAS_API!=='1'||
        !isPaid(b.provider)||!valid(b.input)||history.length>=4||
        (b.provider==='gemini-api'&&process.env.DAYDREAM_GEMINI_PROFESSIONAL!=='1'))
      throw new Problem(403,'DIRECT_SCOPE_DENIED')
    if(b.provider==='anthropic-api')guardClaudeWorkspace(run.input)
    const p=directProfile(b.provider)
    if(!p.available||!p.fingerprint||!p.models.includes(b.model))throw new Problem(409,'PROFILE_CHANGED')
    if(!engine.slots.get(run.id)?.team?.canRequestAdvice())throw new Problem(409,'BUDGET_EXHAUSTED')
    const pin=hashBody([run.id,run.attemptId,run.graphHash,run.team?.instructionHash,history,b,adviceInstruction,p.fingerprint])
    return {pin,run,history,profile:p.fingerprint,expires:Date.parse(q.expiresAt)}
  }
  app.post(route+'/preview',async req=>{
    const b=intent.parse(req.body),plan=prepare(req,b)
    for(const [k,v] of tickets)if(v.expires<=Date.now())tickets.delete(k)
    if(tickets.size>=32)throw new Problem(409,'CONSULT_BUSY')
    const token=randomUUID(),expires=Math.min(plan.expires,Date.now()+90000)
    tickets.set(token,{pin:plan.pin,expires})
    return {token,expires,system:adviceInstruction,ordinal:plan.history.length+1,outputLimit:4096}
  })
  const busy=new Set<string>()
  app.post(route+'/send',async req=>{
    const {token,agree,...b}=intent.extend({token:id,agree:z.literal(true)}).parse(req.body)
    const {pin,run,history,profile,expires}=prepare(req,b)
    const t=tickets.get(token)
    tickets.delete(token)
    if(!agree||!t||t.pin!==pin||t.expires<=Date.now()||busy.has(run.id))throw new Problem(409,'STALE_DECISION')
    const stop=engine.slots.get(run.id)!.controller.signal
    const record:Entry={provider:b.provider,model:b.model,hash:hashBody(b.input),at:new Date().toISOString(),status:'unknown'}
    const save=()=>store.save('canvas-advice',run.id,[...history,record])
    const {fresh}=store.claim(key(req),'advice-send',run.id,{pin,token},()=>{save();return {id:run.id}})
    if(!fresh)throw new Problem(409,'DIRECT_RESULT_UNKNOWN')
    const settle=engine.slots.get(run.id)!.team!.ownerAdvice(b.provider,b.model,b.node)
    busy.add(run.id)
    try{
      const signal=AbortSignal.any([stop,AbortSignal.timeout(Math.max(1,expires-Date.now()))])
      const result=await requestAdvice(b.provider,b.model,profile,b.input,signal,settle.sent)
      settle(result)
      record.inputTokens=result.input_tokens
      record.outputTokens=result.output_tokens
      record.status='received'
      save()
      const current=waiting(req,b.node)
      if(current.q.questionId!==b.questionId||current.run.team?.instructionHash!==run.team?.instructionHash)
        throw new Problem(409,'STALE_QUESTION')
      const answer=result.answer.replace(/[\r\n\t]+/g,' ')
      if(!valid(answer))throw new Problem(409,'DIRECT_UNEXPECTED_OUTPUT')
      return {...result,answer}
    }finally{busy.delete(run.id);settle(undefined)}
  })
}

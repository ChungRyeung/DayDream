import {z} from 'zod'
import type {FastifyInstance,FastifyRequest} from 'fastify'
import {clean,id,looksSecret,port,Problem} from '../shared/contracts.ts'
import {hashBody} from '../shared/local.ts'
import type {Engine} from './engine.ts'
import {geminiConsultation} from './cloud.ts'
import {resources} from './resource-policy.ts'
import {m6} from './rust-host.ts'

// Each explicitly approved turn occupies one agent slot. Do not hold slots
// while a person is reading a reply, or queue a send beyond the PC request.
export async function adviceLease(engine:Engine,run:string,node:string,provider:string,model:string|undefined,
  stop:AbortSignal,expires:number){
  const signal=AbortSignal.any([stop,AbortSignal.timeout(Math.min(7000,Math.max(1,expires-Date.now())))])
  try{
    const release=await resources(engine.store).acquire({kind:'agent',run,role:node.replace(/^role:/,''),
      provider,model,local:false},signal)
    if(!signal.aborted&&expires>Date.now()&&m6){
      try{
        const team=engine.slots.get(run)?.team
        if(!team)throw new Problem(409,'STALE_QUESTION')
        await team.reserveAdvice()
      }catch(e){release();throw e}
    }
    if(!signal.aborted&&expires>Date.now())return release
    release()
  }catch(e){
    if(!signal.aborted)throw e
  }
  throw new Problem(409,stop.aborted||expires<=Date.now()?'STALE_QUESTION':'PROVIDER_BUSY')
}

type Reader=(req:FastifyRequest)=>string
type Scope={scope:string;expires:number}
type Room=Scope&{ref:string;run:string;node:string;question:string;model:string;answers:string[]
  state:'pending'|'ready'|'failed'|'complete';stop:AbortController;signal:AbortSignal
  next?:(question?:string)=>void;finish?:((usage:unknown)=>void)&{sent:()=>void}}
const common={node:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),question:id,ref:id}
const body=z.discriminatedUnion('action',[
  z.strictObject({...common,action:z.literal('read')}),
  z.strictObject({...common,action:z.literal('end')}),
  z.strictObject({...common,action:z.literal('ask'),agree:z.literal(true),
    turn:z.number().int().min(0).max(3),model:z.string().regex(/^gemini-[a-z0-9][a-z0-9._-]{0,95}$/),
    input:z.string().trim().min(1).max(4096)})
])
const safe=(s:string)=>s.isWellFormed()&&s===clean(s)&&!looksSecret(s)&&
  !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|\b[a-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:Users|home|root)\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:token|authorization|password|secret|api[_-]?key|cookie)\s*[:=]/i.test(s)
export function registerConsultation(app:FastifyInstance,engine:Engine,key:Reader,param:Reader,
  check:(run:string,node:string,question:string)=>Scope){
  const rooms=new Map<string,Room>()
  const queued=new Map<string,{ref:string;stop:AbortController}>()
  const end=(s:Room)=>{
    rooms.delete(s.scope)
    s.stop.abort()
    s.next?.()
    s.next=undefined
    s.answers.length=0
    s.finish?.(undefined)
    s.finish=undefined
  }
  function assertLive(s:Room){
    if(s.signal.aborted||s.expires<=Date.now()||rooms.get(s.scope)!==s||
      check(s.run,s.node,s.question).scope!==s.scope)throw new Problem(409,'STALE_QUESTION')
  }
  const expire=setInterval(()=>{
    for(const s of rooms.values())try{assertLive(s)}catch{end(s)}
  },3000)
  expire.unref()
  app.addHook('onClose',async()=>{
    clearInterval(expire)
    for(const turn of queued.values())turn.stop.abort()
    for(const s of rooms.values())end(s)
  })
  const view=(s:Room)=>({model:s.model,state:s.state,answers:[...s.answers],expires:s.expires})
  // No CLI session IDs, authentication data, transcripts or pending prompts
  // are placed in the outbox. Every turn needs a fresh, explicit PC action.
  async function run(s:Room,first:string){
    try{
      await geminiConsultation(s.model,async turn=>{
        assertLive(s)
        if(turn===0)return first
        if(turn!==s.answers.length)throw new Error('STALE_QUESTION')
        return new Promise<string|undefined>(resolve=>{s.next=resolve;s.state='ready'})
      },async()=>{assertLive(s);s.finish?.sent()},(text,usage)=>{
        assertLive(s)
        const answer=text.replace(/[\r\n\t]+/g,' ').trim()
        if(!answer||!safe(answer)||answer.length>8192)throw new Error('BRIEF_UNSAFE')
        s.answers.push(answer)
        s.finish?.(usage)
        s.finish=undefined
      },s.signal)
      s.state='complete'
    }catch{s.state='failed'}
    finally{s.finish?.(undefined);s.finish=undefined;s.next=undefined}
  }
  app.post('/api/runs/:id/advice/conversation',async req=>{
    if(req.headers.origin!=='http://127.0.0.1:'+port||req.headers['sec-fetch-site']!=='same-origin'||req.headers['x-canvas-recorded'])
      throw new Problem(403,'ADVISOR_PC_REQUIRED')
    const b=body.parse(req.body),runId=param(req)
    const scope=check(runId,b.node,b.question)
    const existing=rooms.get(scope.scope)
    const pending=queued.get(scope.scope)
    if((existing&&existing.ref!==b.ref)||(pending&&pending.ref!==b.ref))throw new Problem(409,'PROVIDER_BUSY')
    if(b.action==='end'){
      pending?.stop.abort()
      if(existing)end(existing)
      return {state:'empty'}
    }
    if(existing)assertLive(existing)
    if(b.action==='read')return existing?view(existing):{state:'empty'}
    if(pending)throw new Problem(409,'PROVIDER_BUSY')
    if(!safe(b.input)||/[@!]|^\s*\//.test(b.input))throw new Problem(400,'BRIEF_UNSAFE')
    if((existing&&(!existing.next||existing.state!=='ready'||existing.model!==b.model||
      existing.answers.length!==b.turn))||(!existing&&b.turn!==0))throw new Problem(409,'STALE_DECISION')
    const slot=engine.slots.get(runId)
    if(!slot?.team?.canRequestAdvice())throw new Problem(409,'BUDGET_EXHAUSTED')
    if(!existing&&rooms.size>=4)throw new Problem(409,'PROVIDER_BUSY')
    const stop=new AbortController()
    const signal=AbortSignal.any([stop.signal,slot.controller.signal,AbortSignal.timeout(Math.max(1,scope.expires-Date.now()))])
    queued.set(scope.scope,{ref:b.ref,stop})
    let release:(()=>void)|undefined
    try{
      release=await adviceLease(engine,runId,b.node,'gemini',b.model,signal,scope.expires)
      if(signal.aborted||engine.slots.get(runId)!==slot||check(runId,b.node,b.question).scope!==scope.scope||
         rooms.get(scope.scope)!==existing)throw new Problem(409,'STALE_QUESTION')
      if(existing)assertLive(existing)
      if(!existing&&rooms.size>=4)throw new Problem(409,'PROVIDER_BUSY')
      if(!slot.team.canRequestAdvice())throw new Problem(409,'BUDGET_EXHAUSTED')
      if(!engine.store.claim(key(req),'owner-conversation',runId,{hash:hashBody(b),scope},()=>({id:runId})).fresh)
        throw new Problem(409,'STALE_DECISION')
      const settle=slot.team.ownerAdvice('gemini',b.model,b.node),done=release
      const finish=Object.assign((usage:unknown)=>{try{settle(usage)}finally{done()}},{sent:settle.sent})
      if(existing){
        existing.finish=finish
        existing.state='pending'
        const deliver=existing.next!
        existing.next=undefined
        release=undefined
        deliver(b.input)
        return view(existing)
      }
      const room:Room={...scope,run:runId,node:b.node,question:b.question,ref:b.ref,model:b.model,
        stop,signal,answers:[],state:'pending',finish}
      rooms.set(room.scope,room)
      release=undefined
      void run(room,b.input).catch(()=>{room.state='failed'})
      return view(room)
    }finally{queued.delete(scope.scope);release?.()}
  })
}

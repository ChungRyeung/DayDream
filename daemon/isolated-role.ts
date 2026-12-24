import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { id, Problem } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import type { Engine } from './engine.ts'
import { getOperator } from './workflow-tty.ts'
import { requiresLocalInference } from './provider-policy.ts'
import { assertProjectAttempt, projectFor } from './project-policy.ts'

const roleName=z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/)
const digest=z.string().regex(/^[a-f0-9]{64}$/)
const submit=z.strictObject({
  action:z.literal('submit'),role:roleName,attempt:id,call:id,image:z.string().regex(/^sha256:[0-9a-f]{64}$/),
  instructionHash:digest,results:z.array(z.strictObject({
    path:z.string().min(1).max(512),before:digest,after:digest,
  })).min(1).max(32),
})
const action=z.discriminatedUnion('action',[
  submit,z.strictObject({action:z.literal('take'),role:roleName,binding:digest}),
])

// Only a PC CLI can request this transition. This route never runs Docker,
// accepts commands or imports paths. All changes follow ordinary PC handoff.
export function registerIsolatedRole(app:FastifyInstance,engine:Engine,param:(req:FastifyRequest)=>string){
  function current(req:FastifyRequest,role:string){
    if(req.headers.origin||req.headers['sec-fetch-site']||requiresLocalInference())
      throw new Problem(403,'STUDIO_PC_ONLY')
    const runId=param(req),run=engine.store.get(runId)
    const agent=run.team?.roles[role]
    if(!run.team||!agent||agent.sourceAttempt||!['ollama','lmstudio'].includes(agent.provider)||
       !['code','test','A','B'].includes(agent.nodeRole??role)||run.input.scope==='read_only'||
       requiresLocalInference(run.input)||run.collected||run.team.proceed)
      throw new Problem(403,'ISOLATED_ROLE_DENIED')
    assertProjectAttempt(engine.store,run)
    const project=projectFor(run.input.dir,engine.store)
    const live=getOperator(engine,runId)
    if(live.paused||live.revising||run.state!=='running')throw new Problem(409,'LIVE_CONTROL_DENIED')
    const state=live.view(run)
    const turn=state.console.turns.find(t=>t.role===role&&t.attempt===agent.attemptId)
    const direct=turn?.interactive&&!turn.attached&&!turn.placed&&turn.canRepeat&&agent.provider==='ollama'
    const queued=agent.state==='queued'&&state.editable.includes(role)&&!live.tty.planned(agent)&&
       !state.console.pendingNative.includes(role)&&!turn
    const phase=turn?.changing?'preparing':turn?.editing?(turn.editPath?'editing':'preparing'):
       queued?'queued':turn?.canEdit?'automatic':direct?'unattached':
       !turn&&['queued','running'].includes(agent.state)?'preparing':'unavailable'
    const scope={runId,role,attempt:agent.attemptId,call:turn?.call,phase,
      provider:agent.provider,model:agent.model,files:agent.files,projectRevision:project?.revision,
      plan:run.team.planHash,base:run.input.expectedHash}
    return {live,project,agent,scope:{...scope,binding:hashBody(scope)}}
  }
  const path='/api/runs/:id/isolated-role'
  app.get(path,async req=>{
    const {role}=z.strictObject({role:roleName}).parse(req.query)
    return current(req,role).scope
  })
  app.post(path,async req=>{
    const body=action.parse(req.body)
    const {live,scope,agent}=current(req,body.role)
    const {runId,role,attempt,call,phase}=scope
    if(body.action==='take'){
      if(body.binding!==scope.binding)throw new Problem(409,'STALE_HANDOFF')
      if(phase==='queued')live.tty.armEdit(agent)
      else if(call&&(phase==='automatic'||phase==='unattached'))
        live.tty.restart({runId,role,attempt,call},'',false,true,true)
      else throw new Problem(409,'ISOLATED_ROLE_NOT_READY')
      return {accepted:true}
    }
    if(phase!=='editing'||body.call!==call||body.attempt!==attempt)throw new Problem(409,'STALE_HANDOFF')
    const guard=()=>{
      const latest=current(req,role)
      if(latest.live!==live||latest.scope.binding!==scope.binding)
        throw new Problem(409,'STALE_HANDOFF')
      const allowed=latest.project?.enabled?latest.project.writePaths:undefined
      if(allowed&&body.results.some(f=>!allowed.includes(f.path)))throw new Problem(403,'PROJECT_WRITE_DENIED')
    }
    guard()
    await live.tty.collectEdit({runId,role,attempt,call:body.call},{image:body.image,
      instructionHash:body.instructionHash,results:body.results,guard})
    return {accepted:true}
  })
}

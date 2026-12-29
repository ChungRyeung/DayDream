import { join } from 'node:path'
import { handoffPaths, looksSecret, Problem, type AgentRole, type Run } from '../shared/contracts.ts'
import { recordToolOutput } from './tool-output.ts'
import { hashBody, sha } from '../shared/local.ts'
import type { ProviderRequest, Proposal } from './provider-types.ts'
import { candidatePlan, diffTrees, type Snapshot, type TextFile } from './workspace.ts'
import { checkSlot, requireCheckBoundary, validCases } from './checks.ts'
import { suiteHash } from './verify.ts'
import { sensitivePath } from './review.ts'
import { lockSelected } from './dependencies.ts'
import type {Store} from './store.ts'
import { readWindows,inspectPlan } from './local-actions.ts'

type Callbacks={
  invoke:(request: ProviderRequest)=>Promise<Proposal>
  guard:()=>Promise<void>
  approve:(binding:string,patch:string,commands:string[]|undefined,cwd:string)=>Promise<void>
  checkHook:(phase:'beforeCheck'|'afterCheck')=>Promise<void>
  phase:(phase:string)=>void
  canRepeat?:()=>boolean
  checkWork?:(runCheck:()=>ReturnType<typeof checkSlot>)=>ReturnType<typeof checkSlot>
}
type Flow=NonNullable<ProviderRequest['localFlow']>

// No tool callback can supply a command, change the destination, or request new disk paths.
// All read windows come from the immutable in-memory snapshot or the last reviewed draft.
export async function localLoop(
  store:Store,run:Run,attemptDir:string,snap:Snapshot,request:ProviderRequest,
  tests:string[],carried:boolean,ops:Callbacks,role?:AgentRole,
):Promise<Proposal>{
  const {input}=run
  const policy=role??input
  const limit=policy.localSteps
  if(!limit||limit<2||limit>6||input.automation||input.localInference||
      (!!role!==!!run.team)||!['ollama','lmstudio'].includes(policy.provider??''))
    throw new Problem(403,'LOCAL_TOOLS_PC_REQUIRED')
  const test=role&&(role.nodeRole??role.id)==='test'
  if(role&&(request.task||!!request.appendTests!==test||role.sourceAttempt||
    !['code','test','A','B'].includes(role.nodeRole??role.id)||
    request.files.some(f=>!role.files.includes(f.path))))
    throw new Problem(403,'LOCAL_OUT_OF_SCOPE')
  const removed=new Set([...(request.remove??[]),...(request.moves??[]).map(m=>m.from)])
  const references=request.files.filter(f=>request.readOnly?.includes(f.path)&&!removed.has(f.path))
  const allowed=new Set(role?request.files.filter(f=>!request.readOnly?.includes(f.path)).map(f=>f.path):handoffPaths(input))
  if(role){
    for(const p of removed)allowed.delete(p)
    for(const p of [...(request.create??[]),...(request.moves??[]).map(m=>m.to)]){
      if(test||(role.writePaths&&!role.writePaths.includes(p)))throw new Problem(403,'LOCAL_OUT_OF_SCOPE')
      allowed.add(p)
    }
  }
  if(!allowed.size&&!removed.size)throw new Problem(403,'LOCAL_OUT_OF_SCOPE')
  const seen=new Set<string>()
  let report:Flow['report']
  let reads:string[]|undefined
  let draft:TextFile[]|undefined
  let summary=''
  let checks=0
  let actions=0
  const pendingCorrections=new Set<string>()
  let toolResult:unknown
  const operatorCanCheck=!!policy.localCheck && !!tests.length
  if(role&&operatorCanCheck&&!tests.every(path=>request.files.some(f=>f.path===path)))
    throw new Problem(403,'LOCAL_OUT_OF_SCOPE')
  for(let i=0;i<limit;i++){
    await ops.guard()
    const flow:Flow={remaining:ops.canRepeat&&!ops.canRepeat()?0:limit-i-1,allowCheck:operatorCanCheck&&checks<2,
      reads,report,draft:!!draft,inspect:actions<2,toolResult}
    const current:ProviderRequest={
      ...request,localOnly:true,localFlow:flow,
      ...(draft?{files:[...draft,...references],readOnly:references.map(f=>f.path),create:undefined,moves:undefined,remove:undefined}:{}),
    }
    const answer=await ops.invoke(current)
    request.signal.throwIfAborted()
    // A PC edit lease takes precedence over further model/tool work. Only
    // complete draft text can be offered to the existing handoff protocol.
    if(!role&&store.get(run.id).editLease?.status==='requested'){
      if(answer.localRejected?.length||pendingCorrections.size)throw new Problem(409,'LOCAL_CORRECTION_REQUIRED')
      if(!draft)return answer
      const changes=new Map(answer.edits.map(f=>[f.path,f]))
      return {...answer,edits:draft.map(f=>changes.get(f.path)??f)}
    }
    if(answer.question){
      const rows=answer.question.split(/\r?\n/).map(row=>row.trim())
      if(!flow.remaining || rows.length>16 || !rows.every(row=>/^@read .+#L\d+-L\d+$/.test(row)))
        return answer
      const hash=hashBody([rows,draft])
      if(seen.has(hash))return answer
      seen.add(hash)
      const view=current.files.filter(f=>!current.moves?.some(m=>m.from===f.path)&&!current.remove?.includes(f.path))
      for(const move of current.moves??[]){
        const from=current.files.find(f=>f.path===move.from)
        if(from&&allowed.has(move.to))view.push({path:move.to,content:from.content})
      }
      const windows=await readWindows(rows,view,request.signal,n=>ops.phase('local_read_ready_'+n))
      toolResult={requests:rows,windows}
      await ops.guard()
      reads=rows.filter((_,i)=>windows[i].status==='read')
      if(!reads.length)throw new Problem(409,'LOCAL_READ_RANGE')
      if(reads.length!==rows.length)ops.phase('local_read_partial')
      request.onLocalTurn?.({kind:'read',requests:reads})
      ops.phase('local_read_requested')
      continue
    }
    if(answer.edits.some(f=>!allowed.has(f.path)||looksSecret(f.content)))throw new Problem(403,'UNSAFE_EDIT')
    if(test&&answer.edits.some(f=>{
      const original=request.files.find(x=>x.path===f.path)
      return !original||!f.content.startsWith(original.content)
    }))throw new Problem(403,'TEST_APPEND_ONLY')
    for(const f of answer.edits)pendingCorrections.delete(f.path)
    for(const f of answer.localRejected??[])pendingCorrections.add(f.path)
    if(!answer.localRejected&&pendingCorrections.size)throw new Problem(409,'LOCAL_CORRECTION_REQUIRED')
    const chain:NonNullable<Proposal['localChain']>=answer.localChain??(answer.localInspect?
      [{action:answer.localInspect,after:[]}]:answer.localCheckRequested?[{action:'check',after:[]}]:[])
    if(!draft&&!chain.length&&!answer.localRejected)return answer
    const prior=draft??request.files
    const carry=prior.filter(f=>allowed.has(f.path)&&!answer.edits.some(e=>e.path===f.path)&&
      (draft||carried||snap.files.some(base=>base.path===f.path&&base.content!==f.content)))
    const {candidate,changed}=candidatePlan(snap,[...carry,...answer.edits])
    draft=candidate.filter(f=>allowed.has(f.path))
    if(draft.length!==allowed.size)throw new Problem(409,'LOCAL_OUT_OF_SCOPE')
    summary=[summary,answer.summary].filter(Boolean).join('\n').slice(-4096)
    if(answer.localRejected&&!chain.length){
      if(!flow.remaining)throw new Problem(409,'LOCAL_TOOL_LIMIT')
      toolResult={status:'partial',retained:answer.edits.map(f=>f.path),rejected:answer.localRejected,
        message:'No dependent tools were run. Fix the rejected files using the new catalog.'}
      reads=[]
      report=undefined
      ops.phase('local_partial_waiting_correction')
      continue
    }
    if(!chain.length)return {...answer,edits:draft,summary}
    if(!flow.remaining||!allowed.size||chain.length>8||
      checks+chain.filter(step=>step.action==='check').length>2||
      actions+chain.filter(step=>step.action==='git'||step.action==='syntax').length>2)
      throw new Problem(409,'LOCAL_TOOL_LIMIT')
    const results:{order:number;action:string;after:number[];status:'ok'|'failed'|'skipped';result?:unknown}[]=[]
    const trace=(stopped?:'cancelled'|'failed')=>{
      if(!answer.localChain)return
      request.onLocalTurn?.({kind:'chain',steps:[...results,...chain.slice(results.length).map((step,index)=>({
        order:results.length+index+1,action:step.action,after:step.after,
        status:stopped?(index?'skipped':stopped):'pending',
      }))]})
    }
    trace()
    try{
      const readSteps=chain.map((step,i)=>({...step,index:i})).filter(step=>step.action==='read')
      const readRows=readSteps.map(step=>step.row!)
      const windows=await readWindows(readRows,[...draft,...references],request.signal,
        n=>ops.phase('local_read_ready_'+(readSteps[n-1].index+1)))
      reads=readRows.filter((_,j)=>windows[j].status==='read')
      report=undefined
      await ops.guard()
      for(const [index,step] of chain.entries()){
        request.signal.throwIfAborted()
        const finish=(status:'ok'|'failed'|'skipped',result?:unknown)=>{
          results.push({order:index+1,action:step.action,after:step.after,status,result})
          trace()
        }
        if(step.action==='read'){
          const read=windows[readSteps.findIndex(v=>v.index===index)]
          finish(read.status==='read'?'ok':'failed',{...read,order:index+1,row:step.row})
          continue
        }
        if(answer.localRejected||step.after.some(n=>results[n-1]?.status!=='ok')){
          finish('skipped',answer.localRejected?'incomplete_edits':'dependency_failed')
          ops.phase('local_'+step.action+'_skipped')
          continue
        }
        const action=step.action==='check'?undefined:step.action
        if(action?!flow.inspect:!flow.allowCheck)throw new Problem(409,'LOCAL_TOOL_LIMIT')
        const inspect=action?inspectPlan(action,candidate,changed,new Set([...allowed,...removed])):undefined
        // Provisional checks follow the same project, suite and approval boundaries
        // as final checks. Their outcome never qualifies a change for application.
        const locked=candidate.some(f=>lockSelected(f.path))
        const sensitive=changed.some(sensitivePath)||(locked&&changed.some(path=>
          [...snap.files,...candidate].some(f=>f.path.endsWith('/package.json')&&
              path.startsWith(f.path.slice(0,-'package.json'.length)))))
        if(!inspect&&input.scope==='proposal_only'&&sensitive)
          throw new Problem(409,'CHECK_INPUT_CHANGED')
        const mode=inspect?undefined:requireCheckBoundary({...input,localOnly:true})
        const digest=inspect?hashBody([candidate,inspect.commands]):suiteHash(candidate,tests)
        if(seen.has(digest))throw new Problem(409,'LOCAL_REPEATED_TOOL')
        seen.add(digest)
        await ops.guard()
        if(inspect)actions++;else checks++
        const prefix='local-draft-'+(role?role.attemptId+'-':'')+(actions+checks)
        const patch=await diffTrees(snap.files,candidate,join(attemptDir,prefix))
        const binding=hashBody(['local-draft',run.id,run.attemptId,role?.attemptId,role?.id,input.planHash,
          !!policy.localDetail,i,digest,sha(patch)])
        const manifest=(files:TextFile[])=>files.map(f=>({path:f.path,hash:sha(f.content)}))
        store.save('local-draft',run.attemptId+'/'+prefix,{
          binding,base:manifest(snap.files),candidate:manifest(candidate),
        })
        await ops.checkHook('beforeCheck')
        await ops.guard()
        await ops.approve(binding,patch,inspect?.commands,inspect?join(attemptDir,prefix):join(attemptDir,prefix,'slot'))
        await ops.guard()
        if(inspect&&action){
          ops.phase('local_'+action+'_running')
          toolResult=await inspect.run(join(attemptDir,prefix),snap.files,request.signal,ops.guard)
          await ops.guard()
          request.onLocalTurn?.({kind:'inspect',action,results:toolResult})
          await ops.checkHook('afterCheck')
          const failed=action==='syntax'&&!!(toolResult as {results?:{syntax:string}[]}).results?.some(v=>v.syntax==='syntax_error')
          finish(failed?'failed':'ok',toolResult)
          ops.phase('local_'+action+'_completed')
          continue
      }
      toolResult=undefined
      if(digest!==suiteHash(candidate,tests))throw new Problem(409,'CHECK_INPUT_CHANGED')
      ops.phase('local_check_running')
      const work=()=>checkSlot(join(attemptDir,prefix,'slot'),candidate,tests,request.signal,
        undefined,mode,store,digest,{run:run.id,role:role?.id??'single'})
      const cases=await (ops.checkWork?ops.checkWork(work):work())
      if(!cases?.length||!validCases(cases))throw new Problem(409,'INCOMPLETE_REPORT')
      await ops.checkHook('afterCheck')
      await ops.guard()
      report=recordToolOutput(store,run,role?.id??'single',prefix,digest,cases,
        [...draft,...references],!!policy.localDetail,undefined,role?{roleAttempt:role.attemptId}:undefined)
      request.onLocalTurn?.({kind:'check',...report})
      ops.phase('local_check_completed')
      finish(report.failed||report.skipped?'failed':'ok',{passed:report.passed,failed:report.failed,skipped:report.skipped})
      }
    }catch(error){
      trace(request.signal.aborted?'cancelled':'failed')
      throw error
    }
    if(answer.localChain)toolResult={steps:results,...(answer.localRejected?
      {status:'partial',retained:answer.edits.map(f=>f.path),rejected:answer.localRejected}:{})}
    if(answer.localRejected)ops.phase('local_partial_waiting_correction')
    await ops.guard()
  }
  throw new Problem(409,'LOCAL_TOOL_LIMIT')
}

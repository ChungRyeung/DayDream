// UI actions close over an exact snapshot. User-entered values never select
// a session, a command endpoint or an approval target.
import { randomUUID } from 'node:crypto'
import { active, view, decision, hookDecision, type Run } from '../shared/contracts.ts'
import type { Engine } from './engine.ts'
import { command } from './live-control.ts'
import { getOperator, operatorCommand } from './workflow-tty.ts'
import type { NativeTerminal } from './native-terminal.ts'
import { button,deny,type Panel,type Values,type Button } from './native-panel.ts'
import { reviewPages } from './native-review.ts'

export type Snapshot=ReturnType<typeof capture>&{permission?:{title:string;pages:string[];page:number;buttons:Button[]}}
export function capture(engine:Engine, r:Run, role:string, terminal:NativeTerminal){
  const live=engine.slots.get(r.id)?.team?.live.view(r)
  const turn=live?.console.turns.find(t=>t.role===role)
  const target=turn && {runId:r.id,role,attempt:turn.attempt,call:turn.call}
  const session=target && terminal.sessions(r.id).find(s=>s.role===role&&s.attempt===target.attempt&&s.call===target.call)
  return {r,role,live,turn,target,session}
}
export function roleLabel({r,role,turn}:Snapshot){
  const agent=r.team?.roles[role]
  return [role,agent?.provider,agent?.actualModel??agent?.model,agent?.state,
    agent?.attemptId?'시도 '+agent.attemptId.slice(0,8):'',turn?'호출 '+turn.call.slice(0,8):''].filter(Boolean).join('  ·  ')
}
function header(s:Snapshot){
  const {r,live}=s
  return [r.input.dir,r.input.goal,'',r.state+' · '+r.phase+' · '+r.id,
    roleLabel(s),live?'호출 '+live.budget.used+' / '+live.budget.limit+'    대기 '+live.questions.length+'건':'',
    r.question||r.summary||''].filter(Boolean).join('\r\n')
}
export function overview(s:Snapshot):Panel{
  const {live,r,role}=s
  const actions=[button('cli','참여 CLI'),button('control','작업 개입'),button('review','변경 검토'),button('run','새로고침')]
  const activity=live?.events.slice(-18).map(e=>[e.at.slice(11,19),e.role,e.kind,e.text].filter(Boolean).join('  ')).join('\n')
  const roster=Object.values(r.team?.roles??{}).map(a=>[
    a.id===role?'▶':'·',a.id,a.provider,a.state,a.question??a.summary?.slice(0,320)].filter(Boolean).join(' ')).join('\n')
  return {title:'실행 현황  ·  '+r.state,text:[header(s),roster,activity?.slice(-24000)].filter(Boolean).join('\n\n'),actions}
}
function assertFresh(engine:Engine,s:Snapshot) {
  const r=engine.store.get(s.r.id)
  if(r.attemptId!==s.r.attemptId||r.supersededBy||r.collected||engine.stopped||
    r.sessionState&&r.sessionState!=='open'||r.input.automation||r.input.localInference)deny('STALE_RUN')
  return r
}
function change(engine:Engine,s:Snapshot,action:string,fields:object={}){
  const r=assertFresh(engine,s)
  const live=getOperator(engine,r.id)
  const c=command.parse({action,revision:s.live?.revision,...fields})
  engine.store.claim(randomUUID(),'live-control',r.id,c,()=>{live.change(c,r);return {id:r.id}})
}
function cmd(engine:Engine,s:Snapshot,action:string,fields:object={}){
  const r=assertFresh(engine,s)
  return operatorCommand(engine,r.id,{action,role:s.role,attempt:s.turn?.attempt,
    call:s.turn?.call,...fields})
}
const back=button('control','개입 메뉴')
const line={key:'text',label:'입력 내용',value:'',multiline:true}
function permission(s:Snapshot,title:string,text:string,buttons:Button[]){
  // Keep one immutable rendering while paging, including the exact hook
  // definitions in effect when the operator opened this request.
  const escaped=text.replaceAll('\r\n','\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))
  s.permission={title,pages:reviewPages(escaped),page:0,buttons}
  return pageOf(s,0)
}
function pageOf(s:Snapshot,delta:number):Panel{
  const p=s.permission
  if(!p||p.pages[p.page+delta]===undefined)deny()
  p.page+=delta
  const last=p.page===p.pages.length-1
  return {title:p.title+(p.pages.length>1?'  '+(p.page+1)+' / '+p.pages.length:''),
    text:p.pages[p.page],actions:[
      ...(p.page?[button('op.prev','이전 쪽')]:[]),
      ...(last?p.buttons:[button('op.next','다음 쪽')]),back]}
}
export function controlMenu(engine:Engine,s:Snapshot):Panel{
  const {r,live,role,turn}=s
  const actor=r.team?.roles[role]
  const question=live?.questions.find(q=>q.role===role)
  const info=header(s)
  const paused=live?.paused||live?.pausing||(!r.team&&r.paused)
  const tool=r.state==='waiting_tool_approval'?r.tool:undefined
  const hook=r.state==='waiting_hook_approval'?r.hookRequest:undefined
  const actions:Button[]=[]
  if(tool||hook)actions.push(button('op.permission',tool?'검사·도구 요청':'훅 요청'))
  if(question)actions.push(button('op.question','질문 응답'))
  if(turn?.excerpt)actions.push(button('op.excerpt','추가 전송 요청'))
  if(live?.controllable){
    actions.push(paused?button('op.resume','계속'):button('op.pause','일시정지'))
    if(actor)actions.push(button('op.role','역할 개입'))
  }
  const slot=engine.slots.get(r.id)
  if(!r.team&&slot){
    if(r.state==='running'&&!r.paused&&r.editLease?.status!=='requested')actions.push(button('op.pause','일시정지'))
    if(r.state==='paused'&&slot.decide)actions.push(button('op.resume','계속'))
    if(r.state==='waiting_handoff'&&slot.decide&&view(r).allowedActions.includes('handoff'))
      actions.push(button('op.handoff','인계 결과 수집','편집 사본의 변경을 수집할까요?'))
  }
  if(active.includes(r.state)&&r.state!=='cancelling')actions.push(button('op.stop','실행 중단','이 실행을 취소할까요?\n'+r.id))
  actions.push(button('run','실행 현황'))
  const questions=live?.questions.map(q=>'답변 대기 · '+q.role+'  '+q.question).join('\n')
  return {title:'작업 개입',text:[info,questions,paused?'일시정지 중 · 진행 중인 작업은 끝날 수 있습니다.':'',
    '왼쪽에서 역할을 선택하세요. 이미 전송한 작업은 중지 후 재호출이 필요할 수 있습니다.'].filter(Boolean).join('\n\n'),actions}
}

export async function control(engine:Engine,s:Snapshot,action:string,v:Values):Promise<Panel|undefined>{
  const {r,live,role,target,turn}=s
  const actor=r.team?.roles[role]
  const question=live?.questions.find(q=>q.role===role)
  const revision=r.stateVersion
  const info=header(s)
  const paused=live?.paused||live?.pausing||(!r.team&&r.paused)
  const tool=r.state==='waiting_tool_approval'?r.tool:undefined
  const hook=r.state==='waiting_hook_approval'?r.hookRequest:undefined
  if(action==='control')return controlMenu(engine,s)
  const current=assertFresh(engine,s)
  if(s.permission&&['op.once','op.disable','op.allow','op.deny'].includes(action)&&
    (s.permission.page!==s.permission.pages.length-1||!s.permission.buttons.some(b=>b.id===action)))deny()
  if(action==='op.prev'||action==='op.next'){
    if(current.stateVersion!==revision)deny('STALE_DECISION')
    return pageOf(s,action==='op.prev'?-1:1)
  }
  if(action==='op.stop'){
    engine.store.claim(randomUUID(),'cancel',r.id,{stateVersion:revision},()=>engine.cancel(r.id,revision))
    engine.signalCancel(r.id)
  }else if(action==='op.resume'||action==='op.pause'||action==='op.handoff'){
    const op=action==='op.pause'?'pause':action==='op.resume'?'resume':'handoff'
    if(r.team)change(engine,s,op)
    else {
      engine.store.claim(randomUUID(),op,r.id,{stateVersion:revision},()=>engine.control(r.id,revision,op))
      if(op!=='pause')engine.signalDecision(r.id,op)
    }
  }else if(action==='op.role'&&actor){
    const actions:Button[]=[]
    if(live?.editable.includes(role)){
      actions.push(button('op.note','다음 지시 저장','선택한 역할의 다음 호출에 이 지시를 포함할까요?'))
      if(live.pending[role])actions.push(button('op.clear','지시 삭제'))
      if(!turn&&!live.console.pendingNative.includes(role)&&['claude','codex','ollama'].includes(actor.provider))
        actions.push(button('op.arm',live.console.armed.includes(role)?'자동 실행 전환':'직접 참여 예약','다음 호출의 참여 방식을 바꿀까요?'))
    }
    if(!paused&&turn?.steerable)actions.push(button('op.steer','현재 턴에 전달','현재 호출에 추가 지시를 보낼까요?'))
    if(turn?.canSwitch)actions.push(button('op.restart',turn.interactive?'자동 재호출':'CLI로 재호출','현재 호출을 중단하고 선택한 방식으로 다시 시작할까요? 이전 호출의 비용이 발생했을 수 있습니다.'))
    if(!paused&&turn?.canEdit)actions.push(button('op.edit','수동 인계','현재 호출을 중지하고 격리된 편집 사본을 준비할까요?'))
    if(!paused&&turn?.editing)actions.push(button('op.collect','편집 결과 수집','해당 사본의 변경을 수집할까요?'))
    return {title:'역할 개입 · '+role,text:[info,turn?.editPath,live?.pending[role]&&'대기 중인 지시\n'+live.pending[role],
      !actions.length?'현재 단계에서 허용된 역할 조작이 없습니다.':'지시 입력은 지시 전달 또는 재호출 때만 사용합니다.'].filter(Boolean).join('\n\n'),
      fields:[line],actions:[...actions,back]}
  }else if(action==='op.note'||action==='op.clear'){
    change(engine,s,action==='op.note'?'instruct':'clear',{role,...(action==='op.note'?{text:v.text}:{})})
  }else if(action==='op.arm'&&actor&&live){
    await operatorCommand(engine,r.id,{action:'schedule',role,attempt:actor.attemptId,revision:live.console.revision,
      interactive:!live.console.armed.includes(role)})
  }else if(action==='op.steer')await cmd(engine,s,'steer',{submission:randomUUID(),text:v.text})
  else if(action==='op.restart'&&turn)await cmd(engine,s,'restart',{interactive:!turn.interactive,text:v.text})
  else if(action==='op.edit'||action==='op.collect')await cmd(engine,s,action==='op.edit'?'edit':'submitEdit')
  else if(action==='op.question'&&question){
    return {title:'질문 · '+role,text:[roleLabel(s),question.question,question.expiresAt,'선택한 역할에만 전달합니다.'].join('\n\n'),
      fields:[line],actions:[button('op.answer','답변 전송','질문을 한 역할에 답변을 보낼까요?'),button('op.defer','응답 보류','이번 질문을 보류할까요?'),back]}
  }else if((action==='op.answer'||action==='op.defer')&&question){
    change(engine,s,action==='op.answer'?'answerRole':'deferRole',{role,attempt:question.attempt,questionId:question.questionId,
      ...(action==='op.answer'?{text:v.text,scope:'role'}:{})})
  }else if(action==='op.excerpt'&&turn?.excerpt){
    const e=turn.excerpt
    return {title:'추가 전송 검토',text:[roleLabel(s),e.tool,e.path+' '+e.first+'–'+e.last,e.preview,e.expiresAt].join('\n'),
      actions:[...(paused?[]:[button('op.share','한 번 허용','화면에 표시한 범위를 이 호출에 전달할까요?')]),button('op.skip','거절'),back]}
  }else if((action==='op.share'||action==='op.skip')&&turn?.excerpt&&target){
    await cmd(engine,s,'excerpt',{requestId:turn.excerpt.id,fingerprint:turn.excerpt.fingerprint,allow:action==='op.share'})
  }else if(action==='op.permission'&&hook){
    const d=await engine.hookInfo(r)
    const details=JSON.stringify({request:hook,selected:d.selected,drift:d.drift},null,2)
    return permission(s,'훅 실행 검토',details,[button('op.once','한 번 허용','표시한 훅을 이번에만 실행할까요?'),
      ...(d.canDisable?[button('op.disable','훅 제외','이 실행에서 훅을 제외할까요?')]:[])])
  }else if(hook&&(action==='op.once'||action==='op.disable')){
    const body=hookDecision.parse({stateVersion:revision,fingerprint:hook.fingerprint,decision:action==='op.once'?'allow_once':'disable'})
    engine.store.claim(randomUUID(),'hook',r.id,body,()=>engine.hookDecision(r.id,body))
    engine.signalDecision(r.id,body.decision)
  }else if(action==='op.permission'&&tool){
    const details=JSON.stringify({...tool,reviewPatch:undefined},null,2)+'\n\n'+(tool.reviewPatch??'')
    const paid=tool.command[0]==='paid.node'
    const allowed=!paid&&(!tool.sensitive||!!tool.binding)
    return permission(s,'검사·도구 승인',(paid?'별도 전송 범위와 비용을 확인해야 합니다.\n':allowed?'':'이 요청의 허용은 PC Studio에서 진행하세요.\n')+details,
      [...(paid?[button('plan.payment','유료 요청 검토')]:allowed?[button('op.allow','이번만 허용','표시된 검사 또는 도구를 이번 한 번만 실행할까요?')]:[]),button('op.deny','거절','이 요청을 거절할까요?')])
  }else if(tool&&(action==='op.allow'||action==='op.deny')){
    if(action==='op.allow'&&(tool.command[0]==='paid.node'||tool.sensitive&&!tool.binding))deny()
    const body=decision.parse({stateVersion:revision,fingerprint:tool.fingerprint,decision:action==='op.allow'?'allow_once':'deny',
      acceptedChanges:action==='op.allow'&&tool.sensitive?tool.binding:undefined})
    engine.store.claim(randomUUID(),'decide',tool.id,body,()=>engine.decide(tool.id,revision,tool.fingerprint,body.decision))
    engine.signalDecision(r.id,body.decision)
  }else deny()
  return undefined
}

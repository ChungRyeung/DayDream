import {view,type Run} from '../shared/contracts.ts'
import type {LiveControl} from './live-control.ts'
import type {NativeApi} from './native-api.ts'
import {button,deny,type Panel} from './native-panel.ts'
import {field,fmt,focus,idx,lines,pick,roleTitle,yes,type LocalActions} from './native-focus-common.ts'
import {advice} from './native-focus-advice.ts'
import {liveAudience} from './rust-graph.ts'

type Live=ReturnType<LiveControl['view']>
type Send=(action:string,body?:object)=>Promise<Panel>
const control=button('control','역할 개입')
const messages=button('focus.messages','메시지')
const back=[button('focus.steer','개입 목록'),focus]
const done=(text='지시를 접수했습니다. 메시지에서 진행 상황을 확인하세요.'):Panel=>({title:'접수 완료',text,actions:[messages,...back]})
const text=field('text','전달할 내용','',true)

function questions(ui:LocalActions,api:NativeApi,r:Run,role:string,send:Send,live?:Live):Panel{
  const path='/runs/'+r.id
  const waiting=Object.entries(r.team?.human??{}).filter(([,q])=>!q.answer&&Date.parse(q.expiresAt)>Date.now())
  const fields=[],actions=[]
  if(waiting.length){
    fields.push(pick('node','사람의 판단',waiting.map(([node],i)=>[String(i),node]),String(waiting.findIndex(([k])=>k===role))))
    actions.push(ui.action('human','Human 노드',v=>{
      const [node,q]=idx(waiting,v.node)
      const n=r.input.graph?.nodes.find(n=>n.id===node)?.config
      return {title:'판단 요청 · '+node,text:lines(n?.question,q.expiresAt),
        fields:[n?.choices?.length?pick('answer','최종 선택',n.choices.map(x=>[x,x])):field('answer','답변','',true)],
        actions:[ui.action('replyHuman','답변 전송',async w=>{
          await api(path+'/human',{node,questionId:q.questionId,answer:w.answer})
          return done('선택한 Human 노드에 답변했습니다.')
        },'이 답변으로 실행을 계속할까요?'),
        ...(n?.advisor&&n.advisor!=='off'?[ui.action('advisor','자문 요청',()=>advice(ui,api,r,node,q.questionId))]:[]),...back]}
    }))
  }
  if(live?.questions.length){
    const qs=live.questions
    fields.push(pick('q','담당자의 질문',qs.map((q,i)=>[String(i),q.role+' · '+q.question]),String(qs.findIndex(q=>q.role===role))))
    actions.push(ui.action('answer','전달 범위',async v=>{
      const q=idx(qs,v.q)
      const audience=await liveAudience(r,live)
      const target={role:q.role,attempt:q.attempt,questionId:q.questionId}
      const scopes:[string,string][]=[['role',q.role+'만']]
      if(q.resumeCodex)scopes.push(['resume','같은 Codex 대화 재개'])
      if(audience.sharedAllowed)scopes.push(['shared','공통 지시'])
      q.options.forEach((o,i)=>scopes.push([String(i),'연관 역할 · '+o.ids.join(' + ')]))
      return {title:roleTitle(r,q.role),text:lines(q.question,q.expiresAt,q.resumeCodex&&'같은 대화 유효 기간 '+q.resumeUntil,
        audience.sharedAllowed&&'공통 지시 수신자  '+audience.sharedRecipients.join(' / '),q.options.length?fmt(q.options):''),
        fields:[pick('scope','수신 범위',scopes),text],actions:[ui.action('reply','답변 전달',w=>{
          if(!scopes.some(([key])=>key===w.scope))deny()
          const scope=w.scope==='shared'?'shared':/^\d+$/.test(w.scope)?'dependent':'role'
          return send('answerRole',{...target,text:w.text,scope,...(scope==='dependent'?{audience:idx(q.options,w.scope).digest}:{}),
            ...(w.scope==='resume'?{resumeCodex:true}:{})})
        },'선택한 범위로 답하고 필요한 작업을 다시 실행할까요?'),
        ui.action('defer','답변 보류',()=>send('deferRole',target),'답변을 보류할까요?'),...back]}
    }))
  }
  if(live?.checkRevision){
    const {stateVersion,options}=live.checkRevision
    actions.push(ui.action('revise','검사 중 수정',()=>({title:'검사 중 수정 범위',text:fmt(options),
      fields:[pick('option','영향받는 역할',options.map((o,i)=>[String(i),o.ids.join(' + ')])),text],
      actions:[ui.action('sendRevision','지시하고 재시작',v=>send('reviseCheck',{stateVersion,audience:idx(options,v.option).digest,text:v.text}),
        '해당 검사 결과를 무효화하고 다시 실행할까요?'),...back]})))
  }
  if(view(r).allowedActions.includes('proceed'))actions.push(ui.action('proceed','계속 진행',async()=>{
    await api(path+'/proceed',{stateVersion:r.stateVersion})
    return done()
  },'현재 결과로 다음 단계를 진행할까요?'))
  return {title:'질문 · 수정 · 판단',text:lines(r.question,r.reason,!actions.length&&'대기 중인 질문이 없습니다.',
    ...waiting.map(([node,q])=>node+' · '+q.expiresAt),...live?.questions.map(q=>q.role+' · '+q.question)??[]),fields,actions:[...actions,control,...back]}
}

function consultation(ui:LocalActions,api:NativeApi,r:Run,role:string,live:Live,send:Send):Panel{
  const local=live.participants.filter(k=>['ollama','lmstudio'].includes(r.team!.roles[k].provider))
  const opts=(ids:string[])=>ids.map(k=>[k,roleTitle(r,k)] as [string,string])
  const targets=local.filter(k=>live.editable.includes(k)&&!live.pending[k]&&['code','test','A','B'].includes(r.team!.roles[k].nodeRole??k))
  const destination=pick('destination','결과 예약',[['','예약 안 함'],...opts(targets)])
  const prior=live.events.filter(e=>e.kind==='advice'&&e.attempt===live.attempt)
  const source=pick('source','앞선 답변 참조',[['','참조 안 함'],...prior.slice(-100).map(e=>[String(e.seq),'#'+e.seq+' '+e.role+' '+e.text] as [string,string])])
  const actors=pick('actor','질문 수신자',opts(live.participants),role)
  const actions=[]
  actions.push(ui.action('consult','한 명에게 질문',()=>({
    title:'읽기 전용 자문',text:lines('질문 본문을 선택한 모델에 보냅니다. 앞선 답변은 다른 로컬 담당자에게만 전달할 수 있습니다.',
      '결과 예약에는 앞선 답변이 필요합니다.',...prior.slice(-100).map(e=>'#'+e.seq+'   '+e.role+'\n'+e.text)),
    fields:[actors,source,destination,text],
    actions:[ui.action('consultSend','질문 보내기',v=>send('consult',{role:v.actor,text:v.text,destination:v.destination||undefined,fromSeq:v.source?Number(v.source):undefined}),
      '선택한 모델을 한 번 호출할까요?'),...back]})))
  const leads=[...local,...live.oneTimeLeads.map(a=>a.id)]
  if(local.length&&leads.length>1)actions.push(ui.action('pair','역할 간 토론',()=>({
    title:'읽기 전용 토론',text:lines('2회는 시작 → 상대, 3회는 시작 → 상대 → 시작 순서입니다. 추가 담당자는 쉼표로 구분하세요.',
      'Codex는 직접 작성한 첫 질문 한 번만 가능합니다. 2회로 설정하고 앞선 답변 참조는 끄세요. 나머지 단계는 로컬에서만 진행합니다.',
      ...opts(local).map(([,s])=>s),...prior.slice(-100).map(e=>'#'+e.seq+'   '+e.role+'\n'+e.text)),
    fields:[pick('lead','시작',opts(leads),role),pick('peer','로컬 상대',opts(local),local.find(x=>x!==role)),
      pick('rounds','횟수',[['2','2회'],['3','3회']]),field('more','추가 로컬 역할 · 최대 4명'),source,destination,text,
      ...(live.oneTimeLeads.length?[yes('agree','Codex 1회 동의')]:[])],
    actions:[ui.action('pairSend','토론 시작',v=>{
      const lead=live.oneTimeLeads.find(x=>x.id===v.lead)
      if(lead&&(v.agree!=='yes'||v.rounds!=='2'||v.source))deny('LIVE_CONTROL_DENIED')
      const followUp=v.more.trim()?v.more.trim().split(/[ ,]+/):[]
      if(v.lead===v.peer||followUp.some(k=>!local.includes(k)))deny('LOCAL_ONLY_REQUIRED')
      return send('exchange',{role:v.lead,partner:v.peer,rounds:Number(v.rounds),followUp,source:v.source?Number(v.source):undefined,
        destination:v.destination||undefined,text:v.text,...(lead?{codexConsent:{attempt:lead.attempt,model:lead.model,once:true}}:{})})
    },'선택한 참여자에게 순서대로 답변을 전달하며 토론을 실행할까요?'),...back]})))
  if(local.length&&!live.blockedBatch)actions.push(ui.action('batch','병렬 하위 업무',()=>({
    title:'로컬 병렬 배정',text:lines('한 줄에 역할=업무 형식으로 입력하세요. 선택 업무에는 역할 앞에 ?를 붙이세요. 최대 6명입니다.',...opts(local).map(([,s])=>s)),
    fields:[field('members','담당자별 지시','',true),field('timeout','제한 시간 · 10~300초','60')],
    actions:[ui.action('batchSend','병렬 실행',v=>{
      const members=v.members.trim().split(/\r?\n/).map(line=>{
        const m=/^(\??)([\w-]+)\s*=\s*(.+)$/.exec(line.trim())
        if(!m||!local.includes(m[2]))deny('LOCAL_ONLY_REQUIRED')
        return {role:m[2],attempt:r.team!.roles[m[2]].attemptId,text:m[3],required:m[1]!=='?'}
      })
      return send('batch',{members,timeout:Number(v.timeout)})
    },'선택한 로컬 역할을 동시에 호출할까요?'),...back]})))
  if(live.adviceDestinations.length)actions.push(ui.action('apiAdvice','선택형 API 자문',v=>{
    const id=v.target
    if(!live.adviceDestinations.includes(id))deny()
    return advice(ui,api,r,'role:'+id,r.team!.roles[id].attemptId)
  }))
  return {title:'추가 협업',text:lines('일시 정지 상태에서 읽기 전용으로 진행됩니다. 호출 예산과 전달 범위를 확인하세요.',fmt(live.budget)),
    fields:live.adviceDestinations.length?[pick('target','API 답변 검토 대상',opts(live.adviceDestinations),role)]:[],actions:[...actions,messages,...back]}
}

export function intervene(ui:LocalActions,api:NativeApi,r:Run,role:string,live?:Live):Panel{
  const path='/runs/'+r.id
  const send:Send=async(action,body={})=>{
    if(!live?.controllable)deny('LIVE_CONTROL_CLOSED')
    await api(path+'/live',{action,revision:live.revision,...body})
    return done()
  }
  const actions=[ui.action('questions','질문·판단',()=>questions(ui,api,r,role,send,live))]
  if(r.input.nativeCodex&&r.state==='running')actions.push(ui.action('codex','Codex 지시',()=>({
    title:'진행 중인 Codex 턴',text:fmt(r.steering),fields:[text],actions:[ui.action('codexSend','현재 턴에 전달',async v=>{
      await api(path+'/steer',{stateVersion:r.stateVersion,text:v.text})
      return done()
    },'진행 중인 Codex에 추가 지시를 전송할까요?'),...back]})))
  if(live?.controllable){
    actions.push(ui.action('meter','토큰 한도',()=>({title:'현재 실행의 토큰 한도',text:fmt(live.budget),
      fields:[field('limit','토큰 · 0은 해제',String(live.budget.tokenLimit??0))],
      actions:[ui.action('meterSet','한도 변경',v=>{
        if(!/^\d+$/.test(v.limit))deny()
        return send('meter',{limit:Number(v.limit)})
      },'현재 실행의 토큰 한도를 변경할까요?'),...back]})))
    if(live.paused&&live.participants.length&&!live.consulting)actions.push(ui.action('cooperate','추가 협업',()=>consultation(ui,api,r,role,live,send)))
    if(live.consulting)actions.push(ui.action('stopExchange','자문 중단',()=>send('cancelExchange'),'진행 중인 자문을 중단할까요?'))
    if(live.blockedBatch&&!live.consulting)actions.push(ui.action('ackBatch','미완료 확인',()=>send('ackBatch',{group:live.blockedBatch}),
      '미완료 하위 업무를 확인했습니까? 작업 재개는 별도입니다.'))
  }
  return {title:'개입 · '+role,text:lines(roleTitle(r,role),r.question,r.reason,
    live&&!live.paused?'추가 협업은 역할 개입에서 일시 정지한 뒤 사용할 수 있습니다.':'',
    live&&fmt({questions:live.questions,pending:live.pending,paused:live.paused,consulting:live.consulting,blockedBatch:live.blockedBatch,budget:live.budget}),
    live?.blockedBatch?fmt(live.events.filter(e=>e.group===live.blockedBatch)):'',r.team?.human&&fmt(r.team.human)),
    actions:[...actions,control,messages,focus]}
}

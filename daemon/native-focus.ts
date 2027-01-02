// Focus views are read-only until an explicit, version-bound form action.
import {pcCommand} from '../cli/rust-cli.ts'
// Terminal I/O always returns to Workbench's original role selector and lease.
import {view,type AgentRole,type Run} from '../shared/contracts.ts'
import {distribute,leadPlan} from '../web/delegate.js'
import type {Engine} from './engine.ts'
import type {LiveControl} from './live-control.ts'
import type {NativeApi} from './native-api.ts'
import {button,deny,type Panel,type Values} from './native-panel.ts'
import {graph,nodes} from './native-view.ts'
import {LocalActions,desk,field,fmt,focus,lines,open,pick,roleTitle,shorten,usage} from './native-focus-common.ts'
import {focusNotes,focusSeries} from './native-focus-review.ts'
import {intervene} from './native-focus-control.ts'
import {NativeUsage} from './native-usage.ts'
import {swarmTask} from './swarm.ts'

type Live=ReturnType<LiveControl['view']>
type Message=Live['events'][number]
const names=['변경','로그','폴더','컨텍스트','스킬','훅']
const tabs=button('focus.tabs','여섯 탭')
const roles=button('focus.roles','역할·시도')
const steer=button('focus.steer','지시·질문')
const notes=button('focus.notes','줄 의견·수정')
const cli=button('cli','참여 CLI')
const tools=button('focus.tools','작업 도구')
const review=button('review','변경 검토')
const transfer=(e:Message)=>lines('#'+e.seq+'  '+e.at.slice(11,19)+'   '+(e.from.join(' + ')||e.role)+' → '+e.to+'   '+e.kind+
  (e.group?' · 묶음 '+e.group:'')+(e.parent?' · 응답 #'+e.parent:''),
  e.files?.length?e.files.join(', ')+(e.bytes==null?'':' · '+e.bytes+' B'):'',e.text)
function describe(a:AgentRole){
  return lines([a.id,a.provider,a.actualModel??a.model,a.state,a.verdict].filter(Boolean).join(' · '),a.attemptId,
    a.sourceAttempt&&'재사용 '+a.sourceAttempt,a.reason,a.question,a.summary,
    '대상 '+(a.files??[]).join(' · '),a.readPaths&&'읽기 '+a.readPaths.join(' · '),
    a.sendPaths&&'전송 '+a.sendPaths.join(' · '),a.writePaths&&'작성 '+a.writePaths.join(' · '),
    a.referenceDelivery&&'전달 자료\n'+fmt(a.referenceDelivery),a.findings?.length?'검토 의견\n'+fmt(a.findings):'')
}
export class NativeFocus extends LocalActions {
  private engine:Engine
  private api:NativeApi
  private usagePanel:NativeUsage
  private active?:{id:string;attempt:string;role:string}
  private tab=0
  private frozen=false
  private mode='split'
  constructor(engine:Engine,api:NativeApi){
    super('focus')
    this.engine=engine
    this.api=api
    this.usagePanel=new NativeUsage(engine,api)
  }
  dispose(){this.reset();this.usagePanel.clear()}
  private liveInfo(run:Run){
    const live=this.engine.slots.get(run.id)?.team?.live.view(run)
    const events=live?.events??this.engine.store.find<Message[]>('pc-run-live-v1',run.id)??[]
    return {live,events}
  }
  private home(run:Run,role:string):Panel{
    const {live,events}=this.liveInfo(run)
    const team=run.team
    const actor=team?.roles[role]
    const turn=live?.console.turns.find(t=>t.role===role)
    const hdr=lines(run.input.goal,run.input.dir,run.state+' · '+run.phase+'   '+run.id,
      run.reason,run.question,run.summary,
      live?.paused?'배정 일시정지':live?.pausing?'진행 중인 호출 종료 대기':'',
      team&&'호출 '+team.calls+' / '+team.maxCalls+'   대기 질문 '+(live?.questions.length??0),
      turn&&[turn.interactive?'직접 CLI':'자동 호출',turn.attached?'연결됨':'',shorten(turn.call)].filter(Boolean).join(' · '))
    const roster=team&&Object.values(team.roles).map(a=>[role===a.id?'▶':'·',roleTitle(run,a.id),a.state,a.reason||a.question].filter(Boolean).join(' ')).join('\n')
    const recent=events.filter(e=>this.mode==='flow'||e.role===role||e.from.includes(role)||e.to===role).slice(-12).reverse()
    const errors=(run.trace??[]).find(t=>t.state==='failed')
    const sub=lines(errors&&'첫 오류  '+errors.id+' · '+(errors.detail??errors.state),
      run.trace?.slice(-6).map(t=>t.id+' · '+t.state).join(' → '),
      ...team?.candidates.map(c=>c.id+' · '+c.state+' · 검사 '+c.check.status+' '+(c.reason??''))??[],
      ...team?.reviews.map(v=>v.roleId+' · '+(v.required?'필수':'참고')+' · '+v.verdict+'   '+v.summary)??[])
    const text=lines(hdr,' ',roster,sub,this.mode!=='flow'&&actor&&'\n선택한 역할\n'+describe(actor),
      this.mode!=='agent'&&recent.length?'\n최근 전달\n'+recent.map(transfer).join('\n\n'):'',
      this.mode==='split'&&actor?.patch?'\n선택한 역할의 변경\n'+actor.patch:'')
    return {title:'집중 · '+(this.mode==='split'?'분할':this.mode==='agent'?'담당':'흐름')+' · '+role,
      text,actions:[tabs,roles,button('focus.messages','메시지·자료'),steer,notes,cli,tools,
        button('focus.mode',this.mode==='split'?'담당 보기':this.mode==='agent'?'흐름 보기':'분할 보기')]}
  }
  private readTab(r:Run,role:string):Panel{
    const a=r.team?.roles[role]
    const {live,events}=this.liveInfo(r)
    const spec=r.input.graph?.nodes.find(n=>n.id===role)?.config
    const logs=this.tab===1?this.engine.store.events(r.id,Math.max(0,r.latestCursor-100)):[]
    const text=()=>{
      switch(this.tab){
        case 0:return lines('검사 · '+r.check.status,r.check.reason,fmt(r.check),
          ...r.team?.candidates.map(c=>c.id+' · '+c.state+'\n'+fmt(c.check))??[],
          a?.patchHash??r.patchHash,a?.patch??(r.patchHash?this.engine.store.patch(r.id):'저장된 변경이 없습니다.'))
        case 1:return lines('최근 실행 이벤트',...logs.map(e=>[e.seq,e.at,e.phase,e.state,
          e.roleUpdates?.map(v=>v.role+' '+v.state).join(' · ')].filter(Boolean).join('  ')),
          '\n선택 역할 · 공개 진행과 전달',...events.filter(e=>e.role===role||e.from.includes(role)||e.to===role).map(transfer),
          live?.console.recent?.[role]&&fmt(live.console.recent[role]))
        case 2:return lines(r.input.dir,r.workspace?.branch,r.workspace?.head,'기준 '+r.input.base,
          '허용 파일',...r.input.files,'기존 테스트',...r.input.tests,
          '생성 / 이동 / 삭제',fmt({create:r.input.create,moves:r.input.moves,remove:r.input.remove}),a?.workspace,a?.cwd)
        case 3:return lines(r.contextHash,'역할 지시',spec?.instruction,
          '추가 컨텍스트',a?.context??spec?.context,'기억',fmt(a?.memories),'공통 지시',fmt(live?.sharedRules),
          '다음 지시',live?.pending[role],a?.referenceDelivery&&fmt(a.referenceDelivery))
        case 4:return lines('선택한 스킬',fmt(a?.skills??spec?.skills??r.input.skills),
          '역할별 설정',...Object.values(r.team?.roles??{}).map(x=>roleTitle(r,x.id)+' · '+(x.skills?.join(', ')||'없음')))
        default:return lines('선택한 훅',fmt(a?.hooks??spec?.hooks??r.input.hooks),fmt(r.hookRequest),fmt(r.hookEvents))
      }
    }
    return {title:names[this.tab]+' · '+role+' · '+(this.frozen?'고정':'실시간'),text:text(),
      actions:[...names.map((name,i)=>button('focus.tab.'+i,(i===this.tab?'● ':'')+name)),button('focus.freeze',this.frozen?'실시간 복귀':'현재 고정'),focus]}
  }
  live(current:Run,role='single'):Panel|undefined{
    if(this.frozen||!this.same(current,role))return
    const data=this.page==='home'?this.home(current,role):this.page==='tabs'?this.readTab(current,role):undefined
    if(data&&data.text.length>30000){
      // Normal action handling pages long reviews. A periodic refresh must
      // not bypass the frame limit or discard the selected tab.
      data.text=data.text.slice(0,28600).toWellFormed()+'\n\n긴 기록입니다. 화면을 다시 열어 전체 페이지를 확인하세요.'
    }
    return data
  }
  private page=''
  private same(run:Run,role:string){return this.active?.id===run.id&&this.active.attempt===run.attemptId&&this.active.role===role}
  async panel(action:string,v:Values,current?:Run,role='single'):Promise<Panel>{
    if(action.startsWith('usage.')){
      this.reset();this.page=''
      return this.usagePanel.panel(action,v,current)
    }
    this.usagePanel.clear()
    if(!current){
      this.reset()
      return {title:'집중 화면',text:'실행 목록에서 워크플로우를 연 다음 역할을 선택하세요.',actions:[button('list','실행 목록'),button('plan','새 작업'),usage,desk]}
    }
    const r=current
    const valid=this.same(r,role)
    this.page=''
    const entry=['focus.home','focus.tabs','focus.steer','focus.notes','focus.roles','focus.messages','focus.tools','focus.series','focus.edit','focus.delegate','focus.mode','focus.freeze'].includes(action)||/^focus\.tab\.[0-5]$/.test(action)
    if(!entry){
      if(!valid)deny('STALE_RUN')
      return this.invoke(action,v)
    }
    this.reset()
    if(!valid||action!=='focus.freeze')this.frozen=false
    this.active={id:r.id,attempt:r.attemptId,role}
    if(action==='focus.freeze')this.frozen=!this.frozen
    if(action==='focus.tabs'||action==='focus.freeze'||action.startsWith('focus.tab.')){
      if(action.startsWith('focus.tab.'))this.tab=Number(action.at(-1))
      this.page='tabs';return this.readTab(r,role)
    }
    if(action==='focus.mode')this.mode=this.mode==='split'?'agent':this.mode==='agent'?'flow':'split'
    const {live,events}=this.liveInfo(r)
    switch(action){
      case 'focus.home':case 'focus.mode':this.page='home';return this.home(r,role)
      case 'focus.messages':return this.messages(r,role,events)
      case 'focus.roles':return this.roles(r,role)
      case 'focus.delegate':return this.delegate(r,role)
      case 'focus.steer':return intervene(this,this.api,r,role,live)
      case 'focus.notes':return focusNotes(this,this.api,r,role)
      case 'focus.series':return focusSeries(this,this.api,r,this.engine)
      case 'focus.edit':return this.edit(r,role,live)
      case 'focus.tools':return this.tools(r,role)
      default:deny()
    }
  }
  private tools(r:Run,role:string):Panel{
    return {title:'작업 도구 · '+role,text:lines(r.input.dir,'변경과 도구는 현재 실행에만 연결됩니다. 편집 사본을 열기 전에 작업 개입에서 수동 인계를 요청하세요.'),
      actions:[this.action('context','세션 맥락',async()=>({title:'세션과 전달 맥락',text:fmt(await this.api('/runs/'+r.id+'/context')),actions:[tools,focus]})),
        this.action('hooks','훅 승인 내역',async()=>({title:'훅과 변경 감지',text:fmt(await this.api('/runs/'+r.id+'/hooks')),
          actions:[this.action('revoke','저장 승인 회수',async()=>{await this.api('/runs/'+r.id+'/hooks/revoke',{stateVersion:r.stateVersion})
            return {title:'훅 승인 회수',text:'다음 실행부터 다시 확인합니다.',actions:[tools,focus]}},'이 실행에 연결된 훅의 저장 승인을 회수할까요?'),tools,focus]})),
        button('focus.edit','격리 편집'),button('focus.series','누적 리뷰'),button('focus.delegate','스웜 위임'),usage,review,focus]}
  }
  private edit(r:Run,role:string,live?:Live):Panel{
    const turn=live?.console.turns.find(t=>t.role===role&&t.editing)
    const handoff=turn||(!r.team&&r.editLease?.status==='editing')
    const edit=button('focus.edit','격리 편집')
    const root='/runs/'+r.id
    const actor=r.team?.roles[role]
    const target=actor&&['ollama','lmstudio'].includes(actor.provider)&&['code','test','A','B'].includes(actor.nodeRole??role)
    const actions=[this.action('notices','수집 후 변경',async()=>{
      const {rows}=await this.api<{rows:{runId:string}[]}>('/ui/edit-notices?selected='+encodeURIComponent(r.id))
      const own=rows.filter(x=>x.runId===r.id)
      return {title:'편집 사본 · 수집 이후',text:own.length?fmt(own):'수집한 파일의 추가 변경이 감지되지 않았습니다.',actions:[edit,focus]}
    }),button('control','작업 개입'),tools,focus]
    if((handoff||target)&&!r.input.localInference&&!r.input.automation&&r.input.scope!=='read_only'){
      actions.unshift(this.action('scope','격리 범위 확인',async()=>{
        const path=root+(turn?'/isolated-edit':'/isolated-role')+'?role='+encodeURIComponent(role)
        const info=r.team?await this.api(path):{files:r.input.files,attempt:r.attemptId}
        const prefix=pcCommand+' isolate '+r.id+' '
        const args=r.team?' --role '+role:''
        return {title:'소유자 터미널 · 격리 환경',text:lines(
          '기존 PC 터미널에서 DayDream 폴더를 열고 아래 명령을 사용하세요. 준비된 로컬 Docker 이미지가 필요합니다.',
          '선택 파일을 줄이려면 --file 상대경로를 추가하세요. 실행과 변경 저장은 터미널의 미리보기에서 각각 승인합니다.',
          target&&prefix+'agent'+args+' --workflow',handoff&&prefix+'agent'+args,handoff&&prefix+'shell'+args,
          '현재 확인한 범위',fmt(info)),actions:[edit,button('control','작업 개입'),focus]}
      }))
    }
    if(view(r).allowedActions.includes('takeover'))actions.unshift(this.action('takeover','인계 요청',async()=>{
      await this.api('/runs/'+r.id+'/takeover',{stateVersion:r.stateVersion})
      return {title:'인계 요청 완료',text:'사본 준비가 끝나면 격리 편집에서 엽니다.',actions:[button('focus.edit','격리 편집'),focus]}
    },'현재 실행을 수동 편집으로 인계할까요?'))
    if(handoff&&!r.input.localOnly)for(const kind of ['shell','code']){
      actions.unshift(this.action('edit.'+kind,kind==='shell'?'셸 열기':'VS Code 열기',async()=>{
        await this.api('/runs/'+r.id+'/desktop',{kind,attempt:turn?.attempt??r.attemptId,...(turn?{role,call:turn.call}:{})},'POST','studio')
        return this.edit(r,role,live)
      },'이 회차의 격리된 편집 사본을 열까요?'))
    }
    return {title:'격리 편집',text:lines(roleTitle(r,role),turn?.editPath,
      handoff?'작업을 마친 뒤 작업 개입에서 결과를 수집하세요.':'수동 인계가 필요합니다. 지원되는 역할만 편집할 수 있습니다.'),actions}
  }
  private roles(r:Run,role:string):Panel{
    if(!r.team)return {title:'단일 작업',text:lines(r.summary,r.attemptId,r.state),actions:[tools,focus]}
    const data=graph(r,nodes(r))
    const list=[...Object.values(r.team.roles),...r.team.attempts].filter((x,i,a)=>i===a.findIndex(v=>v.attemptId===x.attemptId))
    const roster=data.nodes.map(n=>{
      const a=r.team?.roles[n.id]
      if(!a)return ''
      const lead=n.parent&&r.team?.roles[n.parent]
      let task
      if(lead&&lead.summary&&r.input.graph)try{task=swarmTask(r.input.graph,lead.id,a.id,lead.summary)}catch{}
      return lines((lead?lead.id+' → ':'')+roleTitle(r,a.id)+' · '+a.state,task&&fmt(task))
    })
    return {title:'스웜 · 역할과 이전 시도',text:lines(...roster,'이전 시도는 조회 전용입니다.'),
      fields:list.length?[pick('attempt','역할 · 시도',list.map(a=>[a.attemptId,roleTitle(r,a.id)+' · '+shorten(a.attemptId)+' · '+a.state]),r.team.roles[role]?.attemptId)]:[],
      actions:[...(list.length?[this.action('attempt','시도 상세',v=>{
        const a=list.find(a=>a.attemptId===v.attempt)
        if(!a)deny()
        const active=r.team!.roles[a.id]?.attemptId===a.attemptId
        return {title:(active?'현재':'이전')+' 시도 · '+a.id,text:lines(describe(a),fmt(a.attemptUsage??a.usage),a.patch),actions:[
          this.action('actor','현재 노드 선택',()=>open(r.id,a.id)),roles,focus]}
      })]:[]),button('focus.delegate','스웜 위임'),usage,focus]}
  }
  private messages(r:Run,role:string,events:Message[]):Panel{
    const items=[...events].reverse()
    const routes=r.input.graph?.edges.map(e=>e.from+' → '+e.to)
    return {title:'메시지 · 전달 자료',text:lines(...items.map(transfer),'\n연결 경로',...routes??[],fmt(r.trace)),
      fields:items.length?[pick('seq','전달 선택',items.map(e=>[String(e.seq),'#'+e.seq+' · '+e.from.join(',')+' → '+e.to+' · '+e.kind]))]:[],
      actions:[...(items.length?[this.action('message','전달 상세',v=>{
        const event=items.find(e=>String(e.seq)===v.seq)
        if(!event)deny()
        const actor=r.team?.roles[event.role],prior=items.find(e=>e.seq===event.parent)
        return {title:'전달 #'+event.seq,text:lines(prior&&transfer(prior),transfer(event),fmt(event),actor?.attemptId===event.roleAttempt&&actor?describe(actor):''),
          actions:[...(actor?[this.action('select','관련 노드',()=>open(r.id,actor.id))]:[]),button('focus.messages','메시지'),roles,focus]}
      })]:[]),button('focus.messages','새로고침'),steer,roles,cli,focus]}
  }
  private delegate(r:Run,role:string):Panel{
    const g=r.input.graph
    const agents=g?.nodes.filter(n=>n.kind==='Agent')??[]
    const authors=agents.filter(n=>n.config.role==='code')
    if(!g||!authors.length)return {title:'스웜 위임',text:'작성 역할이 포함된 캔버스를 선택하세요.',actions:[button('canvas.home','캔버스'),focus]}
    const options=agents.filter(n=>['ollama','lmstudio'].includes(n.config.provider??'')&&n.config.model)
    const target=authors.find(a=>a.id===role)??authors[0]
    return {title:'파일 분담과 보조 조사',text:lines('현재 실행을 유지한 채 새 계획을 만듭니다. 파일 순서에 맞춰 같은 그룹에 같은 양의 정수를 부여하세요.',
      ...authors.map(a=>a.id+' · '+(a.config.paths?.length?a.config.paths:r.input.files).join(' / '))),
      fields:[pick('actor','구현 리더',authors.map(n=>[n.id,roleTitle(r,n.id)]),target.id),field('groups','그룹 번호 · 1,2,1'),
        pick('research','로컬 보조 조사',[['','없음'],...options.map(n=>[n.id,roleTitle(r,n.id)] as [string,string])])],
      actions:[this.action('group','분담 계획',v=>{
        const result=distribute(g,v.actor,v.groups.trim().split(/[ ,]+/).map(Number),0,v.research||undefined)
        return {title:'분담 검토',text:fmt(result.roles),actions:[],planGraph:result.graph}
      }),this.action('leader','리드에게 제안 요청',v=>({title:'분담 제안 계획',text:'',actions:[],planGraph:leadPlan(g,v.actor)})),
        button('canvas.current','캔버스 편집'),roles,focus]}
  }
}

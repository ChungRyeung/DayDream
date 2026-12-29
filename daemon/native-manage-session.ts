import { active,isPaid,type Run } from '../shared/contracts.ts'
import { back,confirmPage,describe,field,flag,folder,info,lines,need,open,opt,options,page,pick,requireValue,select,split,type Context,type Screen } from './native-manage-ui.ts'

type Session=ReturnType<Context['engine']['sessions']['describe']>
type Restore=NonNullable<ReturnType<Context['engine']['sessions']['describeRun']>['restorePoints']>
type Plan={context:{planHash:string}}
const url=(id:string)=>'/sessions/'+encodeURIComponent(id)
const home='manage.session'

export async function sessions(c:Context):Promise<Screen>{
  const rows=[...new Set([c.run,...c.engine.store.list()].filter((r):r is Run=>!!r?.hostSessionId&&r.sessionState!=='deleted').map(r=>r.hostSessionId!))]
  const label=(id:string)=>{
    const s=c.engine.sessions.get(id),h=c.engine.store.get(s.head)
    return (s.status??'open')+' · '+(h.route?.provider??h.input.provider??'')+' · '+h.input.goal
  }
  return page('일반 세션 · '+rows.length,'대화를 이어가거나 과거 턴에서 분기합니다. 실행으로 이동하면 연결된 캔버스와 CLI를 볼 수 있습니다.\n\n'+rows.map(label).join('\n'),pick(rows,label),[
    ...options(!!rows.length,['세션 열기',v=>detail(c,rows[Number(v.index)])]),
    ['새 대화',()=>compose(c)],['워크플로우','canvas.home'],['실행 목록','list'],back])
}
function compose(c:Context,r?:Run,point?:Restore['items'][number]){
  const i=r?.input,group=!!(i?.moves?.length||i?.create?.length||i?.remove?.length)
  return page(point?'복원 지점에서 분기':r?'이 턴에서 분기':'새 대화','전송 전에 실제 파일과 지시문, 수신자를 확인합니다. 적용하려면 테스트 파일을 지정하세요.\n'+describe({checkpoint:r?.id,point,create:i?.create,remove:i?.remove,moves:i?.moves}),[
    folder(i?.dir??c.dir),field('goal','작업 지시','',true),field('files','파일 · 한 줄에 하나',((!group&&point?.files)||i?.files||[]).join('\n'),true),
    field('tests','테스트 파일',(i?.tests??[]).join('\n'),true),select('provider','제공사',['ollama','lmstudio','codex','claude','gemini','antigravity','manual']),
    field('model','모델 · 선택'),flag('local','로컬 전용',i?.localOnly??true),field('skills','스킬 ID · 쉼표'),field('hooks','훅 ID · 쉼표'),
    select('scope','범위',['proposal_only','applicable','read_only'])],[
    ['전송 미리보기',async v=>{
      const selection={dir:requireValue(v.dir),files:lines(v.files),tests:lines(v.tests),base:i?.base??'current',create:i?.create,remove:i?.remove,moves:i?.moves}
      const p=await c.api<{baseHash:string}>('/preview',selection)
      const body={...selection,expectedHash:p.baseHash,recipe:'single',scope:v.scope,goal:requireValue(v.goal),provider:v.provider,model:v.model.trim()||undefined,
        localOnly:v.local==='yes',skills:split(v.skills),hooks:split(v.hooks),allowSend:true,checkpoint:r?.id,restorePoint:point?.id}
      const plan=await c.api<Plan>('/plan',body)
      need(plan.context.planHash)
      return confirmPage('세션 시작 · '+v.provider,describe({body,plan}),'전송 · 실행',async()=>open((await c.api<Run>('/runs',{...body,planHash:plan.context.planHash})).id),home)
    }],['세션 목록',home],back])
}
async function detail(c:Context,id:string):Promise<Screen>{
  const s=await c.api<Session>(url(id))
  const h=c.engine.store.get(s.head),again=()=>detail(c,id)
  const turns=[...s.turns].reverse(),opened=!s.status||s.status==='open'
  return page('세션 · '+(s.status??'open')+' · '+turns.length+'턴',h.input.dir+'\n'+h.input.goal+'\n'+describe(s),
    pick(turns,t=>'#'+t.sequence+' · '+t.state+' · '+c.engine.store.get(t.runId).input.goal,'index','대화 턴'),[
    ...options(!!turns.length,['선택 턴 열기',v=>open(turns[Number(v.index)].runId)],['분기 · 복원 지점',v=>points(c,id,s,c.engine.store.get(turns[Number(v.index)].runId))]),
    ...options(opened,['메시지 · 대기열',()=>messages(c,id,s,h)],['대화 기억',()=>pins(c,id,s)]),
    ['상태 변경',()=>page('세션 수명 관리',h.input.goal+'\n'+describe({id,status:s.status,canManage:s.canManage,dependents:s.dependents})+
      (s.canManage?'':'\n진행 중인 작업을 먼저 마쳐 주세요.'),[],[
        ...(['close','archive','reopen','delete'] as const).flatMap(action=>{
          const enabled={close:opened,archive:s.status==='closed',reopen:!opened,delete:s.status==='archived'}[action]
          const label={close:'닫기',archive:'보관',reopen:'다시 열기',delete:'영구 삭제'}[action]
          return options(enabled&&s.canManage,[label,async()=>{
            await c.api(url(id)+'/lifecycle',{head:s.head,revision:s.revision,stateVersion:h.stateVersion,action,...opt(action==='delete',{confirm:id})})
            return action==='delete'?sessions(c):again()
          },h.input.goal+'\n이 세션을 '+label+' 처리할까요?'])
        }),['세션으로',again],back])],['세션 목록',home],back])
}
function messages(c:Context,id:string,s:Session,h:Run){
  const again=()=>detail(c,id),refs=s.turns.filter(t=>t.attachable)
  return page('후속 지시 · 질문 응답',(h.question??h.input.goal)+'\n'+describe({recipient:h.route,files:h.input.files,queue:s.queue}),[
    field('goal','메시지','',true),select('turn','첨부할 이전 턴',[['','없음'],...refs.map(t=>[t.runId,'#'+t.sequence+' · '+t.state] as [string,string])]),
    ...pick(s.queue,q=>q.sequence+' · '+q.preview,'queue','대기 지시')],[
    ['전송 미리보기',async v=>{
      const body={parentId:h.id,stateVersion:h.stateVersion,allowSend:true,goal:requireValue(v.goal),questionId:h.questionId,sourceTurn:v.turn||undefined}
      const plan=await c.api<Plan>(url(id)+'/preview',body)
      need(plan.context.planHash)
      return confirmPage('후속 지시 전송',describe({body,plan}),'전송',async()=>open((await c.api<Run>(url(id)+'/messages',{...body,planHash:plan.context.planHash})).id),again)
    }],
    ...options(active.includes(h.state)&&!isPaid(h.route?.provider??h.input.provider),['다음 턴 예약',v=>{
      need(!v.turn)
      const body={parentId:h.id,stateVersion:h.stateVersion,allowSend:true,goal:requireValue(v.goal),next:true}
      return confirmPage('다음 턴 예약','진행 중인 작업에 이어 같은 수신자에게 자동 전송됩니다.\n'+describe({body,provider:h.route,files:h.input.files}),'대기열 추가',async()=>{
        await c.api(url(id)+'/messages',body);return again()
      },again)
    }]),
    ...options(!!s.queue.length,['대기 취소',async v=>{
      await c.api(url(id)+'/messages/'+encodeURIComponent(s.queue[Number(v.queue)].key)+'/cancel',{stateVersion:h.stateVersion});return again()
    },'선택한 대기 지시를 취소할까요?']),['세션으로',again],back])
}
function pins(c:Context,id:string,s:Session){
  const change=async(body:object)=>{await c.api(url(id)+'/context',{revision:s.revision,...body});return detail(c,id)}
  return page('대화 기억','변경하면 대기열 전송이 중지됩니다. 제외하려면 파일 경로나 스킬 이름, history를 입력하세요.\n'+describe(s),[
    field('text','고정 내용 / 제외할 출처','',true),field('hours','유효 시간','168'),...pick(s.pins,p=>p.text)],[
    ['기억 고정',v=>change({action:'pin',text:requireValue(v.text),hours:Number(v.hours)}),'이 내용이 후속 대화에 포함될 수 있습니다. 고정할까요?'],
    ['출처 제외',v=>change({action:'exclude',text:requireValue(v.text)}),'이 출처를 후속 대화에서 제외할까요?'],
    ...options(!!s.pins.length,['고정 해제',v=>change({action:'forget',item:s.pins[Number(v.index)].id}),'선택한 기억을 해제할까요?']),
    ['초기화',()=>change({action:'reset'}),'이 세션의 대화 기억을 초기화할까요?'],['세션으로',()=>detail(c,id)],back])
}
async function points(c:Context,id:string,s:Session,r:Run){
  const path='/runs/'+encodeURIComponent(r.id),again=()=>detail(c,id)
  const {restorePoints:p}=await c.api<{restorePoints?:Restore}>(path+'/context')
  const change=async(body:object)=>{await c.api(path+'/restore-points',{stateVersion:r.stateVersion,revision:s.revision,...body});return again()}
  const rows=p?.items??[]
  return page('분기 · 복원 지점',r.input.goal+'\n'+describe(p),pick(rows,x=>x.title),[
    ['새 분기',()=>compose(c,r)],
    ...options(!!p?.allowed,['지점 만들기',()=>page('복원 지점','선택한 자료가 PC에 보관됩니다. 비밀값은 제외하세요.',[
      field('title','이름'),field('hours','유효 시간','168'),field('files','코드 파일',p!.files.join('\n'),true),field('decision','결정 사항','',true),
      field('unfinished','미완료 작업','',true),flag('summary','응답 요약'),flag('question','미해결 질문'),flag('failure','실패 정보')],[
      ['저장',v=>change({action:'save',choice:{title:v.title,hours:Number(v.hours),files:lines(v.files),decision:v.decision,unfinished:v.unfinished,
        summary:v.summary==='yes',question:v.question==='yes',failure:v.failure==='yes'}}),'이 자료로 복원 지점을 저장할까요?'],['취소',again]])]),
    ...options(!!rows.length,['지점에서 분기',v=>{
      const x=rows[Number(v.index)];need(x.available);return compose(c,c.engine.store.get(x.runId),x)
    }],['지점 회수',v=>change({action:'forget',pointId:rows[Number(v.index)].id}),'이 지점에 의존하는 대화를 이어갈 수 없게 됩니다. 회수할까요?']),
    ['세션으로',again],back])
}
export async function memory(c:Context):Promise<Screen>{
  const show=async(dir:string):Promise<Screen>=>{
    c.dir=dir
    const {items}=await c.api<{items:{id:string,text:string,source:string}[]}>('/flows/memory/list',{dir})
    return page('프로젝트 기억',dir+'\n'+describe(items),pick(items,m=>m.source+' · '+m.text),[
      ['기억 추가',()=>page('프로젝트 기억 추가','역할에 따라 공유할 기억을 지정하세요. 근거 파일은 선택 사항입니다.',[
        field('text','내용','',true),field('source','출처','직접 입력'),field('roles','역할 · 쉼표','plan,code,test,review'),field('days','유효 일수','30'),
        field('path','근거 파일'),field('from','시작 행','1'),field('to','끝 행','1')],[
          ['고정',async v=>{
            await c.api('/flows/memory/pin',{dir,text:requireValue(v.text),source:v.source,roles:split(v.roles),expiresAt:new Date(Date.now()+Number(v.days)*86400000).toISOString(),
              ...opt(!!v.path,{link:{path:v.path,from:Number(v.from),to:Number(v.to)}})})
            return show(dir)
          },'후속 워크플로우에서 지정 역할에 이 내용을 전달할 수 있습니다. 저장할까요?'],['취소',()=>show(dir)]])],
      ...options(!!items.length,['회수',async v=>{await c.api('/flows/memory/forget',{dir,id:items[Number(v.index)].id});return show(dir)},'이 기억을 회수할까요?']),
      ['폴더 변경','manage.memory'],['대화 기억',home],back])
  }
  return page('작업 기억','기억은 지정한 프로젝트 안에서 관리합니다.',[folder(c.dir)],[
    ['기억 목록',v=>show(requireValue(v.dir))],['로컬 기억 상태',async()=>info('로컬 기억',await c.api('/ui/local-memory'),'manage.memory')],['대화 기억',home],back])
}

import { defaultOllamaModel } from '../web/graph.js'
import type { BotService } from './bots.ts'
import type { BotSkill } from './bot-files.ts'
import { back,confirmPage,describe,field,flag,folder,info,lines,need,open,opt,options,page,pick,requireValue,select,split,type Context,type Screen } from './native-manage-ui.ts'

type Bot=ReturnType<BotService['detail']>
type Rule=Bot['rules'][number]
type Task=Bot['items'][number]
type Flow={id:string,name:string,version:number}
type Profile={name:string,dir:string,slug:string,provider:string,model:string}
const home='manage.bots',base=(b:{id:string})=>'/bots/'+encodeURIComponent(b.id)
const refresh=(c:Context,b:Bot)=>()=>detail(c,b.id)
const label=(r:Rule)=>r.config.kind+' · v'+r.version+' · '+(r.enabled?'사용':'중지')+' · '+r.id
const link=(rows:Rule[])=>select('rule','연결 규칙',[['','없음'],...rows.map(r=>[r.id,label(r)] as [string,string])])
const eligible=(b:Bot)=>b.rules.filter(r=>r.enabled&&!['event','memory'].includes(r.config.kind))
export async function bots(c:Context):Promise<Screen>{
  const {bots:list,webhook}=await c.api<{bots:Bot[],webhook:unknown}>('/bots')
  return page('개인 봇 · '+list.length,'봇 작업과 예약 실행은 허용된 로컬 모델만 사용합니다.\n'+describe({bots:list,webhook}),
    pick(list,b=>b.name+' · '+b.provider+' · '+(b.paused?'중지':'활성')),[
    ...options(!!list.length,['봇 열기',v=>detail(c,list[Number(v.index)].id)]),
    ['새 봇',()=>profile(c)],['가져오기',()=>profile(c,undefined,true)],['자동화','manage.automation'],back])
}
async function detail(c:Context,id:string):Promise<Screen>{
  const b=await c.api<Bot>('/bots/'+encodeURIComponent(id)),again=refresh(c,b)
  const {items,rules,files,history,roadmap,...data}=b
  return page(b.name+' · '+(b.paused?'중지':'활성'),describe(data),[
    ...pick(items,t=>t.status+' · '+t.title,'task','작업'),...pick(rules,label,'rule','자동화 규칙')],[
    ...options(!!items.length,['작업 · 응답',v=>task(c,b,items[Number(v.task)])]),
    ['새 작업',()=>newTask(c,b)],['목표 · 단계',()=>goals(c,b)],
    ...options(!!rules.length,['규칙 · 이력',v=>rule(c,b,rules[Number(v.rule)])]),
    ['새 규칙',()=>schedule(c,b)],['설정 · 기억',()=>page('봇 설정',describe({data,conflicts:files.conflicts}),[flag('cancel','일시정지 시 실행도 취소')],[
      ['역할 · 스킬 수정',()=>profile(c,b)],['기억 · 로그',()=>records(c,b)],
      [b.paused?'재개':'일시정지',async v=>{
        await c.api(base(b)+(b.paused?'/resume':'/pause'),{version:b.version,...opt(!b.paused,{cancelRuns:v.cancel==='yes'})});return again()
      },b.name+' 상태를 변경할까요?'],['봇으로',again],back])],
    ['봇 목록',home],back])
}
function profile(c:Context,b?:Bot,importing=false):Screen{
  return page(importing?'봇 가져오기':'봇 프로필','로컬 전용 설정은 공유를 차단합니다. 작업 권한이 변경되면 자동화 규칙의 재승인이 필요할 수 있습니다.',[
    field('name','이름',b?.name),field('slug','식별자',b?.slug),folder(b?.dir??c.dir),select('provider','로컬 제공사',['ollama','lmstudio'],b?.provider),
    field('model','모델',b?.model??defaultOllamaModel),
    ...importing?[folder('','from','가져올 원본')]:[
      field('role','역할 지시',b?.role,true),field('memory','장기 기억',b?.memory,true),select('mode','기억 수정',['ask','allow_bot_edit'],b?.mode),
      flag('local','로컬 전용',b?.localOnly??true),flag('shared','기기에 공유',b?.shared)]],[
    [importing?'가져오기 검토':'스킬 선택',async v=>{
      const id={name:requireValue(v.name),dir:requireValue(v.dir),provider:v.provider,slug:requireValue(v.slug),model:requireValue(v.model)}
      if(importing)return importBot(c,id,requireValue(v.from))
      const localOnly=b?.localOnly||v.local==='yes'
      const body={...id,mode:v.mode,localOnly,shared:!localOnly&&v.shared==='yes',role:requireValue(v.role),memory:v.memory,version:b?.version,filesVersion:b?.files.version}
      const edit=(skills:BotSkill[]):Screen=>page('봇 스킬 · '+skills.length,'저장할 때까지 프로필과 스킬 변경은 적용되지 않습니다.\n'+describe({body,skills}),[
        ...pick(skills,x=>x.name),field('name','새 스킬 이름'),field('text','스킬 지시','',true),flag('enabled','활성화')],[
        ['직접 추가',w=>edit([...skills,{name:requireValue(w.name),text:requireValue(w.text),enabled:w.enabled==='yes'}])],
        ['프로젝트에서 추가',async()=>{
          const list=await c.api<{skills:BotSkill[]}>('/bots/skills/preview',{provider:id.provider,dir:id.dir})
          return page('스킬 복사',describe(list),pick(list.skills,x=>x.name),[
            ...options(!!list.skills.length,['복사',w=>edit([...skills,{...list.skills[Number(w.index)],enabled:false}])]),['취소',()=>edit(skills)]])
        }],
        ...options(!!skills.length,['활성 전환',w=>edit(skills.map((x,i)=>i===Number(w.index)?{...x,enabled:!x.enabled}:x))],
          ['제거',w=>edit(skills.filter((_,i)=>i!==Number(w.index)))]),
        ['저장 검토',()=>confirmPage('봇 프로필 저장',describe({body,skills}),'저장',async()=>{
          await c.api(b?base(b)+'/update':'/bots',{...body,skills});return b?detail(c,b.id):bots(c)
        },()=>edit(skills))],['취소',home],back])
      return edit(b?.skills??[])
    }],['취소',home],back])
}
async function importBot(c:Context,id:Profile,from:string):Promise<Screen>{
  const p=await c.api<{digest:string,items:{id:string}[]}>('/bots/import/preview',{dir:from})
  return page('가져올 항목 확인','목록에서 원치 않는 ID를 지우세요.\n'+describe(p),[field('selected','선택 ID',p.items.map(x=>x.id).join('\n'),true)],[
    ['가져오기',async v=>{
      const selected=lines(v.selected)
      need(selected.length&&selected.every(k=>p.items.some(x=>x.id===k)))
      await c.api('/bots/import',{...id,from,digest:p.digest,selected});return bots(c)
    },'선택한 자료를 이 PC의 새 봇으로 가져올까요?'],['취소',home],back])
}
function newTask(c:Context,b:Bot){
  const again=refresh(c,b)
  return page('새 작업 · '+b.name,'로컬 모델에 질문할 때는 수동 질문과 규칙을 사용하지 않습니다.',[
    field('title','작업명'),field('text','요청','',true),field('criteria','완료 기준'),link(eligible(b)),field('question','사용자에게 질문'),
    field('choices','추천 답변 · 줄별','',true),field('blocked','차단 이유'),field('impacts','답변별 영향','',true)],[
    ...[false,true].flatMap(askModel=>options(true,[askModel?'모델에 질문':'작업 추가',async v=>{
      const title=requireValue(v.title),text=requireValue(v.text)
      const extra=askModel?{askModel}:{ruleId:v.rule||undefined,question:v.question||undefined,choices:lines(v.choices),
        ...opt(!!v.blocked,{guidance:{blocked:v.blocked,impacts:lines(v.impacts)}})}
      await c.api(base(b)+'/items',{title,text,criteria:v.criteria,...extra});return again()
    },'이 봇과 지정한 로컬 모델 또는 규칙으로 작업을 요청할까요?'])),['취소',again],back])
}
function task(c:Context,b:Bot,t:Task){
  const again=refresh(c,b),target={itemId:t.id,version:t.version},q=t.question
  const submit=async(action:string,extra:object={})=>{await c.api(base(b)+'/'+action,{...target,...extra});return again()}
  return page(t.title,describe(t),[
    ...q?[q.choiceOnly?select('answer','답변',q.choices):field('answer','답변','',true)]:[],
    ...t.proposal?[field('memory','병합할 기억',t.proposal,true)]:[]],[
    ...options(!!t.runId,['실행 · CLI',()=>open(t.runId!)]),
    ...options(!!q&&!q.decisionId,['답변',v=>submit('reply',{answer:requireValue(v.answer)}),'이 답변으로 계속할까요?']),
    ...options(!!q?.decisionId,['답변 철회',()=>submit('retract',{decisionId:q!.decisionId}),'답변을 철회할까요?']),
    ...options(!!t.proposal,['기억 병합 검토',async v=>{
      const merge={filesVersion:b.files.version,memory:v.memory}
      const p=await c.api<{digest:string}>(base(b)+'/memory/preview',{...target,...merge})
      return confirmPage('장기 기억 변경',describe(p),'병합',()=>submit('memory/accept',{merge:{...merge,digest:p.digest}}),again)
    }]),...options(!t.runId&&t.status!=='done',['완료 처리',()=>submit('complete'),'이 작업을 완료로 표시할까요?']),
    ['봇으로',again],back])
}
function records(c:Context,b:Bot):Screen{
  const again=refresh(c,b),f=b.files,filesVersion=f.version
  const submit=async(path:string,body:object)=>{await c.api(base(b)+path,body);return again()}
  return page('장기 기억 · 작업 일지',describe({memory:f.memory,version:filesVersion,history:f.history,logs:f.logs,earlier:f.earlierDates,external:f.external}),[
    field('version','기억 버전',String(filesVersion)),field('date','일지 날짜',f.logs[0]?.date),field('log','일지 현 버전',String(f.logs[0]?.version??1)),
    field('target','일지 복원 버전'),field('text','프로젝트에 공유할 발췌','',true),field('roles','사용 역할','plan,code,test,review'),field('days','유효 일수','30')],[
    ['기억 이력',async v=>{
      const version=Number(v.version),p=await c.api(base(b)+'/files/record',{version})
      return confirmPage('과거 기억 복원',describe(p),'새 버전으로 복원',()=>submit('/memory/undo',{filesVersion,targetVersion:version}),again)
    }],['일지 열기',async v=>info('작업 일지',await c.api(base(b)+'/files/record',{date:v.date}),()=>records(c,b))],
    ['일지 복원 검토',async v=>{
      const body={date:v.date,version:Number(v.log),targetVersion:Number(v.target)},p=await c.api<{digest:string}>(base(b)+'/logs/preview',body)
      return confirmPage('작업 일지 복원',describe(p),'복원',()=>submit('/logs/restore',{...body,digest:p.digest}),again)
    }],['프로젝트에 발췌 공유',v=>submit('/memory/project',{filesVersion,text:requireValue(v.text),roles:split(v.roles),days:Number(v.days)}),'지정된 역할이 이 기억을 사용할 수 있게 할까요?'],
    ...options(!!f.external,['외부 수정 채택',()=>submit('/adopt',{filesVersion,digest:f.external!.digest}),'외부 수정본을 채택하고 자동화 규칙을 중지할까요?']),
    ['봇으로',again],back])
}
function goals(c:Context,b:Bot):Screen{
  const again=refresh(c,b),{revision,goals:list}=b.roadmap,rows=eligible(b)
  const change=async(data:object)=>{
    await c.api(base(b)+'/roadmap',{generation:b.generation,revision,...data})
    const updated=await c.api<Bot>(base(b));return goals(c,updated)
  }
  return page('장기 목표 · '+b.name,describe(b.roadmap),[...pick(list,x=>x.title),field('title','새 목표'),field('criteria','완료 기준'),field('due','기한 YYYY-MM-DD')],[
    ['목표 추가',v=>change({action:'new',title:v.title,criteria:v.criteria,due:v.due||undefined})],
    ...options(!!list.length,['단계 관리',v=>{
      const g=list[Number(v.index)],goal=g.id
      return page(g.title,describe(g),[field('title','새 단계'),link(rows),...pick(g.steps,x=>x.title,'step','단계'),select('action','단계 작업',['add','assign','up','down','dispatch','retry','remove'])],[
        ['단계 작업 실행',w=>{
          const r=rows.find(x=>x.id===w.rule),s=g.steps[Number(w.step)],action=w.action
          return change({goal,action,...opt(action==='add',{title:w.title}),...opt(action!=='add',{step:s?.id}),
            ...opt(['add','assign'].includes(action)&&!!r,{ruleId:r?.id,ruleVersion:r?.version}),...opt(action==='dispatch',{ruleVersion:s?.ruleVersion})})
        },'선택한 단계 작업을 수행할까요? dispatch는 지정한 규칙과 모델로 작업을 전송할 수 있습니다.'],
        [g.archived?'복원':'보관',()=>change({goal,action:g.archived?'restore':'archive'}),'목표 보관 상태를 바꿀까요?'],
        ...options(g.generation!==b.generation,['재승인',()=>change({goal,action:'reconfirm'}),'변경된 봇 범위에서 이 목표를 다시 승인할까요?']),['봇으로',again]])
    }]),['봇으로',again],back])
}
function rule(c:Context,b:Bot,r:Rule){
  const again=refresh(c,b),path='/bot-automations/'+encodeURIComponent(r.id)
  const act=async(action:string,data:object)=>{await c.api(path+'/'+action,{version:r.version,...data});return again()}
  const history=r.logs.filter(l=>l.replayable||l.runId)
  return page('자동화 규칙 · '+r.config.kind,describe(r),pick(history,x=>x.at+' · '+x.status),[
    ['규칙 수정',()=>schedule(c,b,r)],['즉시 실행',()=>act('run',{botId:b.id}),'이 규칙을 즉시 실행할까요?'],
    [r.enabled?'중지':'재개',()=>act('toggle',{enabled:!r.enabled}),'이 규칙의 자동 실행 상태를 바꿀까요?'],
    ...options(!!history.length,['실행 열기',v=>{const id=history[Number(v.index)].runId;need(id);return open(id)}],
      ['이벤트 재실행',v=>{const e=history[Number(v.index)];need(e.replayable);return act('replay',{botId:b.id,eventId:e.id,confirmed:true})},'이 이벤트를 다시 실행할까요?']),
    ['봇으로',again],back])
}
async function schedule(c:Context,b:Bot,r?:Rule):Promise<Screen>{
  const {flows}=await c.api<{flows:Flow[]}>('/flows'),again=refresh(c,b),f=r?.config
  return page('봇 자동화 · '+b.name,'기억 정리는 매일 03시에 실행합니다. 나머지 규칙은 저장한 워크플로우 버전에 고정합니다.\n'+describe(f),[
    select('kind','종류',['interval','cron','event','checkup','memory'],f?.kind),
    select('flow','워크플로우',[['','없음'],...flows.slice(0,499).map(x=>[x.id,x.name+' · v'+x.version] as [string,string])],f?.flowId),
    field('version','버전 · 공란은 최신',f?.version?.toString()),field('zone','시간대',f?.timeZone??'Asia/Seoul'),field('limit','일 실행 상한',String(f?.dailyLimit??3)),
    field('calls','일 모델 호출 상한',f?.dailyCalls?.toString()),field('cost','시간당 원화 추정',f?.wonPerHour?.toString()),flag('memory','기억 사용',f?.useMemory)],[
    ['조건 · 일정',v=>{
      const kind=v.kind,x=flows.find(item=>item.id===v.flow);need(kind==='memory'||x)
      const shared={kind,timeZone:v.zone,dailyLimit:Number(v.limit),useMemory:v.memory==='yes',...opt(!!v.calls,{dailyCalls:Number(v.calls)}),...opt(!!v.cost,{wonPerHour:Number(v.cost)})}
      return page('실행 조건 · '+kind,describe(shared),[
        select('pre','사전 조건',['always','changed','tests','failed_tests','registered'],f?.precheck),field('condition','등록 조건명',f?.condition),
        field('minutes','주기 · 분',String(f?.minutes??60)),field('cron','Cron',f?.cron??'0 9 * * *'),field('repo','저장소 owner/repo',f?.repo),
        select('event','외부 이벤트',['issue_comment','workflow_failure','issue_opened','pull_opened','bitbucket_pr'],f?.eventType)],[
        ['실행 범위 검토',async w=>{
          const config=kind==='memory'?{...shared,precheck:'always'}:{...shared,flowId:x!.id,version:Number(v.version||x!.version),
            precheck:kind==='checkup'?'changed':w.pre,...opt(kind!=='checkup'&&w.pre==='registered',{condition:w.condition}),
            ...(kind==='cron'?{cron:w.cron}:{minutes:Number(w.minutes)}),...opt(kind==='event',{repo:w.repo,eventType:w.event})}
          const path=base(b)+'/automations',p=await c.api<{consentHash:string}>(path+'/preview',{config})
          need(p.consentHash)
          return confirmPage('자동 실행 승인',describe({config,preview:p}),'동의 · 활성화',async()=>{
            await c.api(path,{config,consentHash:p.consentHash,allowFutureSend:true,ruleId:r?.id,version:r?.version});return again()
          },again,'표시된 일정, 수신자와 범위 안에서 향후 자동 실행과 전송을 허용할까요?')
        }],['취소',again],back])
    }],['취소',again],back])
}

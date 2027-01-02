import {randomUUID} from 'node:crypto'
import {pcCommand} from '../cli/rust-cli.ts'
import type {Run} from '../shared/contracts.ts'
import type {NativeApi} from './native-api.ts'
import {button,deny,type Panel} from './native-panel.ts'
import {field,fmt,focus,idx,lines,pick,web,type LocalActions} from './native-focus-common.ts'

type Offer={
  questionId:string;question:string;choices:string[];expiresAt:string;advisor:string
  options:{provider:string;model:string}[];history:unknown[];revision:number;canRequest:boolean
}
type Room={state:string;model?:string;answers?:string[]}
const back=[button('focus.steer','질문으로'),focus]
const sessions=new WeakMap<LocalActions,Map<string,string>>()
// The owner endpoint checks identity and current question. Only PC-authored
// text goes out. Returned advice is inert until explicitly edited and accepted.
export async function advice(ui:LocalActions,api:NativeApi,r:Run,node:string,expected:string):Promise<Panel>{
  const path='/runs/'+r.id+'/advice'
  const offer=await api<Offer>(path+'?node='+encodeURIComponent(node))
  const {questionId,revision,options,advisor}=offer
  if(questionId!==expected)deny('STALE_QUESTION')
  const role=node.startsWith('role:')?node.slice(5):undefined
  const text=lines(offer.question,offer.choices.join(' · '),'만료 '+offer.expiresAt,
    '직접 작성한 질문만 전송합니다. 작업 파일, 인증 정보, 다른 모델의 출력을 붙여 넣지 마세요.',fmt(offer.history))
  function decide(answer:string):Panel{
    return {title:'자문 검토',text:lines('검토 후 전달할 부분만 편집하세요. 결과는 자동으로 전달되지 않습니다.',offer.question,answer),
      fields:[offer.choices.length?pick('answer','최종 선택',offer.choices.map(x=>[x,x])):field('answer','전달할 내용','',true)],
      actions:[ui.action('adopt','검토한 답 전달',async v=>{
        if(role)await api('/runs/'+r.id+'/live',{action:'instruct',revision,role,adviceAttempt:questionId,text:v.answer})
        else await api('/runs/'+r.id+'/human',{node,questionId,answer:v.answer})
        return {title:'전달 완료',text:role?'로컬 담당자에게 다음 지시를 예약했습니다.':'질문에 답했습니다.',actions:back}
      },role?'다음 로컬 작업에 이 지시를 사용하도록 예약할까요?':'이 답을 Human 노드에 전달할까요?'),...back]}
  }
  if(advisor==='gemini'){
    const refs=sessions.get(ui)??new Map<string,string>()
    sessions.set(ui,refs)
    if(!refs.has(questionId)){
      if(refs.size>=64)refs.delete([...refs.keys()][0])
      refs.set(questionId,randomUUID())
    }
    const base={node,question:questionId,ref:refs.get(questionId)}
    const request=(action:string,body:object={})=>api<Room>(path+'/conversation',{...base,action,...body},'POST','studio')
    const show=(room:Room):Panel=>{
      const answers=room.answers??[]
      const ask=offer.canRequest&&(room.state==='empty'||room.state==='ready')&&answers.length<4
      return {title:'Gemini 자문 · '+room.state,text:lines(text,'조직용 권한이 확인된 CLI만 지원합니다. 같은 세션에서 최대 4회 질문합니다.',fmt(answers)),
        fields:ask?[{...field('model','모델',room.model),readonly:!!room.model},field('input','직접 작성한 질문')]:[],
        actions:[...(ask?[ui.action('askGemini','질문 전송',async v=>show(await request('ask',{agree:true,model:v.model,input:v.input,turn:answers.length})),
          answers.length?'기존 대화 문맥과 함께 이 질문을 전송할까요?':'본인 조직 계정의 공식 CLI 사용 권한을 확인했으며 이 질문을 전송할까요?')]:[]),
          ui.action('readGemini','답변 갱신',async()=>show(await request('read'))),
          ...(answers.length?[ui.action('applyGemini','답변 검토',()=>decide(answers.join('\n\n')))]:[]),
          ui.action('endGemini','대화 종료',async()=>{
            await request('end');refs.delete(questionId)
            return {title:'대화 종료',text:'자문 대화를 종료했습니다.',actions:back}
          }),...back]}
    }
    return show(await request('read'))
  }
  if(advisor!=='panel'||!offer.canRequest||!options.length)return {title:'자문 · '+advisor,
    text:lines(text,advisor==='antigravity'?'PC 소유자 터미널에서 실행한 후 ACP의 전송 범위를 확인하세요.\n'+pcCommand+' advise '+r.id+' '+node:'허용된 모델 또는 남은 자문 예산이 없습니다.'),actions:[...back,web]}
  return {title:'유료 API 자문',text,fields:[pick('model','수신 모델',options.map((o,i)=>[String(i),o.provider+' · '+o.model])),field('input','직접 작성한 질문')],
    actions:[ui.action('prepareAdvice','전송 범위 확인',async v=>{
      const {provider,model}=idx(options,v.model)
      const body={node,questionId,provider,model,input:v.input}
      const {token,...preview}=await api<{token:string}>(path+'/preview',body)
      return {title:'유료 자문 동의',text:lines(provider+' · '+model,v.input,fmt(preview)),actions:[
        ui.action('sendAdvice','유료 1회 전송',async()=>decide((await api<{answer:string}>(path+'/send',{...body,token,agree:true})).answer),
          '이 질문을 선택한 외부 API에 한 번 전송하고 요금이 발생할 수 있다는 점에 동의하십니까?'),...back]}
    }),...back]}
}

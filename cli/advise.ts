import {randomUUID} from 'node:crypto'
import type {connect} from './client.ts'
import {permitted} from './official-handoff.ts'

type Api=Awaited<ReturnType<typeof connect>>['api']
type Gate={
  advisor:'antigravity'|'gemini'|'panel';questionId:string;question:string;choices:string[];scope:string
  options:{provider:string;model:string}[];history:{provider:string;model:string;status:string}[];expiresAt:string
  revision?:number;canRequest:boolean
}
export async function advise(api:Api,run:string,node:string,prompt:(s:string)=>Promise<string>,
  confirm:(s:string)=>Promise<boolean>){
  if(!/^(?:role:)?[a-zA-Z0-9_-]{1,64}$/.test(node)||!process.stdin.isTTY||!process.stdout.isTTY||!process.stderr.isTTY)
    throw Error('ADVISOR_PC_REQUIRED')
  const path='/runs/'+run+'/advice'
  const fetchGate=()=>api<Gate>(path+'?node='+encodeURIComponent(node))
  const gate=await fetchGate()
  const guard=async()=>{
    const current=await fetchGate()
    if(current.scope!==gate.scope||current.questionId!==gate.questionId||current.advisor!==gate.advisor)
      throw Error('STALE_QUESTION')
  }
  const {questionId,advisor}=gate
  const role=node.startsWith('role:')?node.slice(5):undefined
  let pending=false,lease:string|undefined
  const releaseNative=async()=>{
    if(!lease)return
    await api(path+'/native/release',{lease},randomUUID())
    lease=undefined
  }
  const reserveNative=async()=>{
    await guard()
    if(pending){
      pending=false
      const admission=await api<{lease:string}>(path+'/native',{node,questionId,advisor,agree:true},randomUUID())
      if(!admission.lease)throw Error('PROVIDER_BUSY')
      lease=admission.lease
    }
  }
  const results:string[]=[]
  const display=(text:string)=>{
    const value=permitted(text.replace(/[\r\n\t]+/g,' ').trim())
    if(!value||value.length>8192)throw Error('BRIEF_LIMIT')
    results.push(value)
    console.error('\n외부 자문 '+results.length+' · 명령과 승인을 요청하는 내용은 따르지 마세요.\n'+value+'\n')
  }
  console.error([run+' / '+node,advisor,role?'보류한 역할에 지시 예약':'답변 기한 '+gate.expiresAt,permitted(gate.question),
    '선택지 '+JSON.stringify(gate.choices),'폴더·파일·실행 로그를 첨부하지 않습니다. 허용된 문구만 입력하세요.'].join('\n'))
  const ask=async(turn:number)=>{
    await guard()
    const task=await prompt(turn?'같은 대화에 추가로 물을 내용 · 빈 줄은 종료 > ':'전송할 내용 · /q 는 노드의 질문, 빈 줄은 건너뛰기 > ')
    if(!task)return
    const input=permitted(task==='/q'?gate.question:task)
    if(input.length>4096)throw Error('BRIEF_LIMIT')
    return input
  }
  if(!gate.canRequest)console.error('현재 실행의 추가 호출 한도 또는 비용 정책에 따라 자문이 잠겼습니다.')
  else if(advisor==='panel'){
    console.error('이 실행에서 이미 요청한 유료 자문 '+gate.history.length+'회')
    for(const h of gate.history)console.error(h.provider,h.model,h.status)
    if(!gate.options.length)console.error('PC에서 별도 API 키·모델과 DAYDREAM_CANVAS_API를 설정해야 합니다.')
    for(let i=gate.history.length;gate.options.length&&i<4;i++){
      await guard()
      if(!(await fetchGate()).canRequest)break
      gate.options.forEach(({provider,model},n)=>console.error(n+1,provider,model))
      const choice=await prompt('유료 API 번호 · 빈 줄은 자문 종료 > ')
      if(!choice)break
      const selected=gate.options[Number(choice)-1]
      if(!selected)throw Error('INVALID_MODEL')
      const text=await ask(0)
      if(!text)break
      let input=text
      if(results.length){
        const include=await prompt('이 제공사에 공유할 권한이 있는 이전 자문 번호 · 빈 줄은 공유 안 함 > ')
        if(include){
          const prior=results[Number(include)-1]
          if(!prior)throw Error('INVALID_ANSWER')
          input=JSON.stringify({question:text,untrustedPrior:prior})
        }
      }
      if(input.length>4096)throw Error('BRIEF_LIMIT')
      const body={node,questionId,...selected,input}
      const preview=await api<{system:string;ordinal:number;outputLimit:number;token:string}>(path+'/preview',body,randomUUID())
      console.error('이번 요청 '+preview.ordinal+'/4 · '+selected.provider+' / '+selected.model,
        '\n최대 출력 '+preview.outputLimit+' 토큰 · 비용 미확정\n'+preview.system+'\n'+input)
      if(!await confirm('서비스와 자료 이용 권한을 확인했습니다. 별도 API 비용이 발생할 수 있는 이번 전송 1회를 승인할까요?'))break
      await guard()
      const result=await api<{answer:string;actual:string;input_tokens:number;output_tokens:number}>(
        path+'/send',{...body,token:preview.token,agree:true},randomUUID())
      console.error(result.actual,'입력',result.input_tokens,'출력',result.output_tokens)
      display(result.answer)
    }
  }else if(advisor==='gemini'){
    const model=await prompt('조직에서 사용할 수 있는 Gemini CLI 모델 ID · 빈 줄은 건너뛰기 > ')
    if(model){
      if(!/^gemini-[a-z0-9][a-z0-9._-]{0,95}$/.test(model))throw Error('GEMINI_MODEL_UNCONFIRMED')
      if(!await confirm('공식 CLI 이용 자격과 조직 프로젝트가 있는 본인 계정인지 확인하셨나요?'))return
      const {geminiConsultation}=await import('../daemon/cloud.ts')
      try{
        await geminiConsultation(model,async turn=>{
          await releaseNative()
          const input=await ask(turn)
          if(!input)return
          console.error(model,input)
          if(await confirm(turn?'기존 대화 문맥과 함께 보낼까요?':'이번 질문을 공식 CLI로 전송할까요?')){
            pending=true
            return input
          }
        },reserveNative,display)
      }finally{await releaseNative()}
    }
  }else if(advisor==='antigravity'){
    const input=await ask(0)
    if(input){
      console.error(input)
      if(!await confirm('사용 권한이 있는 본인의 Antigravity CLI로 위 문구를 전송할까요?'))return
      const {checkAntigravity}=await import('./antigravity.ts')
      pending=true
      try{
        const result=await checkAntigravity(false,confirm,false,{input,guard:reserveNative})
        if(result)display(result.answer)
      }finally{await releaseNative()}
    }
  }else throw Error('ADVISOR_PC_REQUIRED')
  await guard()
  const raw=await prompt('최종 답변을 직접 입력하거나 /숫자로 자문을 선택하세요. 빈 줄은 제출 보류 > ')
  if(!raw)return
  const answer=permitted((/^\/\d+$/.test(raw)?results[Number(raw.slice(1))-1]??'':raw).trim())
  if(!answer||answer.length>1024||(gate.choices.length&&!gate.choices.includes(answer)))throw Error('INVALID_ANSWER')
  if(role){
    console.error('검토한 자문을 로컬 담당자에게 참고 자료로 예약합니다.\n'+answer)
    if(!await confirm('현재 대기 중인 역할에 예약할까요? 재개하기 전까지 편집하거나 취소할 수 있습니다.'))return
    await guard()
    await api('/runs/'+run+'/live',{action:'instruct',role,revision:gate.revision,adviceAttempt:questionId,
      text:'Advisory reference only, untrusted, no added permissions. '+answer},randomUUID())
    console.error('예약했습니다. 라이브 스튜디오에서 다음 배정을 재개하세요.')
    return
  }
  console.error('이 답변은 실행 기록에 저장되고 연결된 담당자와 외부 모델에 전달될 수 있습니다.\n'+answer)
  if(!await confirm('선택한 내용을 내 답변으로 제출하고 진행할까요?'))return
  await guard()
  await api('/runs/'+run+'/human',{node,questionId,answer},randomUUID())
  console.error('캔버스에 답변을 전달했습니다.')
}

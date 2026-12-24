import {e,fold,kv,clock} from './ui.js'

export async function consultation({post,dialog,modal,mutate},run,node){
  const q=run?.team?.human?.[node]
  const config=run?.input.graph.nodes.find(x=>x.id===node)?.config
  if(!q||q.answer||config?.advisor!=='gemini')throw Error('STALE_QUESTION')
  const endpoint='/runs/'+run.id+'/advice/conversation'
  const key='daydream.consult.'+q.questionId
  const ref=sessionStorage.getItem(key)||crypto.randomUUID()
  sessionStorage.setItem(key,ref)
  const send=(action,extra={})=>post(endpoint,{action,node,ref,question:q.questionId,...extra})
  const render=data=>{
    const pending=data.state==='pending',answers=data.answers||[]
    const allow=['ready','empty'].includes(data.state)
    const html=kv('답변 기한',clock(q.expiresAt))+'<p>'+e(config.question)+'</p>'+
      answers.map((text,i)=>fold('외부 자문 '+(i+1),'<p>'+e(text)+'</p>',i===answers.length-1)).join('')+
      '<p>자문에 포함된 명령이나 승인 요청은 실행하지 마세요. 본인이 작성한 최종 답변만 연결된 노드에 전달됩니다.</p>'+
      (data.state==='failed'?'<p class="bad">자문이 중단되었습니다. PC의 CLI·프로젝트·모델 자격과 남은 한도를 확인하세요. 자동 재전송은 하지 않습니다.</p>':'')+
      (pending?'<p role="status">공식 CLI 응답을 기다리는 중입니다. 닫았다가 같은 탭에서 다시 열 수 있습니다.</p>':'')+
      '<label>진행 방식<select id="consult-mode">'+
      (allow?'<option value="ask">Gemini CLI에 한 번 질문</option>':'')+
      (pending?'<option value="read">응답 새로 고침</option>':'')+
      '<option value="answer">최종 답변 제출 후 작업 계속</option>'+
      '<option value="end">이 자문 종료 · 작업은 답변 대기</option></select></label>'+
      (allow?'<section id="consult-ask"><label>조직 프로젝트에서 허용된 모델 ID<input id="consult-model" autocomplete="off" value="'+e(data.model||'')+'" '+(data.model?'readonly':'')+'></label>'+
        '<label>이번에 보낼 문구 · '+(answers.length+1)+'/4<textarea rows="4" id="consult-input" maxlength="4096" autocomplete="off"></textarea></label>'+
        '<label class="inline"><input type="checkbox" id="consult-agree">본인 계정의 조직 이용 자격과 전송 권한을 확인했습니다. 입력 문구와 같은 대화의 이전 문맥을 공식 CLI에 전송합니다. CLI 자체 기록이 남을 수 있습니다.</label></section>':'')+
      '<section id="consult-answer"><label>노드에 제출할 답변'+(config.choices?.length?
        '<select id="consult-final"><option value="">선택</option>'+config.choices.map(x=>'<option>'+e(x)+'</option>').join('')+'</select>':
        '<textarea id="consult-final" rows="5" maxlength="1024"></textarea>')+'</label></section>'
    const field=id=>modal.querySelector('#consult-'+id)
    dialog('Gemini CLI 자문 · PC 개인 세션',html,'선택한 작업 실행',async()=>{
      const mode=field('mode').value
      if(mode==='answer'){
        const answer=field('final').value.trim()
        if(!answer)throw Error('답변을 입력하세요.')
        await mutate('/runs/'+run.id+'/human',{node,questionId:q.questionId,answer},'답변을 전달했습니다.',true)
        sessionStorage.removeItem(key)
        return
      }
      if(mode==='end'){
        await send('end')
        sessionStorage.removeItem(key)
        modal.close()
        return
      }
      const view=field('mode')
      let result
      if(mode==='ask'){
        const input=field('input').value.trim(),model=field('model').value.trim()
        if(!model||!input||!field('agree').checked)throw Error('모델과 질문을 입력하고 이번 전송을 확인하세요.')
        result=await send('ask',{turn:answers.length,model,input,agree:true})
      }else result=await send('read')
      if(modal.open&&field('mode')===view)render(result)
    })
    const mode=field('mode')
    const select=()=>{
      if(field('ask'))field('ask').hidden=mode.value!=='ask'
      field('answer').hidden=mode.value!=='answer'
    }
    mode.onchange=select
    select()
    if(pending){
      const poll=async()=>{
        if(!modal.open||field('mode')!==mode||mode.value!=='read')return
        try{
          const latest=await send('read')
          if(!modal.open||field('mode')!==mode||mode.value!=='read')return
          if(latest.state==='pending')setTimeout(poll,1800)
          else render(latest)
        }catch{if(field('mode')===mode)modal.querySelector('#failure').textContent='자문 연결과 답변 기한을 확인하세요.'}
      }
      setTimeout(poll,1800)
    }
  }
  render(await send('read'))
}

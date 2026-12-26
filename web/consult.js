import { e, providers } from './ui.js'

export function dependentChoices(q) {
  return (q.options||[]).map(o=>`<option value="${e(o.digest)}">${e(o.roots.join(' + '))} → 의존 역할 포함 ${e(o.ids.length)}곳 · 완료 결과 ${e(o.preserve.length)}개 유지</option>`).join('')
}

export function checkRevisionChoices(options) {
  return options.map(o=>`<option value="${e(o.digest)}">${e(o.roots.length?o.roots.join(' + ')+' 및 의존 역할':'전체 역할')} · 결과 ${e(o.preserve.length)}개 유지</option>`).join('')
}
export function confirmCheckRevision(option,text) {
  return confirm('기존 검사와 승인을 만료하고 지시를 변경할까요?\n\n'+text+
    '\n\n변경 지시 수신 대상\n'+option.recipients.join('\n')+
    '\n\n유지할 결과 · '+(option.preserve.join(', ')||'없음')+
    '\n재검사 후보 · '+option.invalidate.join(', ')+
    '\n진행 중인 검사가 끝나면 새 시도로 배정합니다. 대기 역할을 포함한 기본 호출 '+option.calls+
    '회에 기존 예산과 권한 제한이 적용됩니다.')
}

export function confirmTeamAnswer(state, text, option) {
  if (option) return confirm(
    '이 범위의 요구사항을 변경할까요?\n\n'+text+
    '\n\n답변 수신 대상\n'+option.recipients.join('\n')+
    '\n\n유지하는 완료 결과 · '+(option.preserve.join(', ')||'없음')+
    '\n다시 검사할 기존 후보 · '+(option.invalidate.join(', ')||'없음')+
    '\n질문 원문은 공유하지 않습니다. 변경 전 승인은 이월하지 않습니다.'+
    '\n미실행 역할을 포함한 기본 배정은 최대 '+option.calls+'회이며 기존 비용 한도가 계속 적용됩니다.')
  return state?.sharedAllowed && confirm(
    '공통 요구사항을 바꾸고 새 시도로 진행할까요?\n\n'+text+
    '\n\n답변 수신 대상\n'+state.sharedRecipients.join('\n')+
    '\n\n위 답변만 공유하며 질문 원문은 공유하지 않습니다. 이전 시도와 검토 결과는 이력에 남기고 모든 참여자에게 다시 요청합니다. '+
    '기본 배정은 최대 '+state.sharedCalls+'회이며 추가 작업도 기존 호출 한도와 비용 정책을 따릅니다. 직접 참여 예약과 별도 재시도에는 새 실행이 필요합니다.')
}

function options(select, rows) {
  const html = rows.map(([value,text]) => `<option value="${e(value)}">${e(text)}</option>`).join('')
  if (html === select.dataset.markup) return
  const old = select.value
  select.innerHTML = select.dataset.markup = html
  if (rows.some(([k])=>k===old)) select.value=old
}

export function consultation(root, send, draft, toast) {
  root.innerHTML = `<summary>동료에게 질문 · 추가 업무 제안</summary>
    <small>질문과 선택한 답변만 전송합니다. 파일·기억은 첨부하지 않습니다. 답변은 PC 기록에 남고, 질의마다 호출 한도 1회를 사용합니다.</small>
    <label>전달할 답변<select data-source></select></label>
    <p data-preview></p>
    <label>질의할 역할<select data-who></select></label>
    <textarea rows="2" maxlength="1024" aria-label="동료에게 질문" placeholder="질문을 입력하세요. 비밀 정보는 제외하세요."></textarea>
    <div class="orch-action"><button type="button" data-task>업무 제안 요청문</button>
    <button type="button" class="primary" data-ask>1회 전송</button></div>
    <details data-exchange><summary>추가 업무 배정 · 로컬 협업 또는 Codex 제안</summary>
    <label>응답할 동료<select data-peer></select></label>
    <label>전달 순서<select data-rounds><option value="2">제안 → 답변 · 2회</option><option value="3">제안 → 답변 → 종합 · 3회</option></select></label>
    <div data-extra-peers>${[1,2,3,4].map(n=>`<label>추가 로컬 단계 ${n}<select data-hop></select></label>`).join('')}</div>
    <label>마지막 제안 예약<select data-out></select></label>
    <small data-route-info></small>
    <button type="button" data-dialogue>전달 경로 확인 후 시작</button></details>
    <button type="button" data-stop-job hidden>추가 업무 중지</button>
    <label>답변을 작업 지시로 편집<select data-target></select></label>
    <button type="button" data-job hidden>제안 승인 · 로컬 하위 업무 배정</button>
    <button type="button" data-adopt>지시 초안으로 가져오기</button>`
  const $ = s => root.querySelector(s)
  const from=$('[data-source]'), who=$('[data-who]'), target=$('[data-target]'), text=$('textarea')
  let live, locked=true, answers=[], key='', name,local=[]
  const peer=$('[data-peer]'), rounds=$('[data-rounds]')
  const hops=[...root.querySelectorAll('[data-hop]')], sink=$('[data-out]')
  const extra=()=>hops.filter(s=>!s.parentElement.hidden&&s.value).map(s=>s.value)
  const answer=()=>answers.find(x=>String(x.seq)===from.value)
  function redraw() {
    if (!live) return
    const x=answer()
    $('[data-preview]').textContent=x?.text || ''
    options(who, (x ? local : live.participants||[]).filter(id=>id!==x?.role).map(id=>[id,name(id)]))
    options(peer,local.filter(id=>id!==who.value).map(id=>[id,name(id)]))
    const cloud=!from.value&&live.oneTimeLeads?.some(p=>p.id===who.value)
    $('[data-exchange]').hidden=!(local.includes(who.value)||cloud)||!peer.value
    if(cloud)rounds.value='2'
    rounds.disabled=!!cloud||locked
    const base=Number(rounds.value)
    let ended=false
    for(const [i,s] of hops.entries()){
      options(s,[['','여기서 마침'],...local.map(id=>[id,name(id)])])
      s.parentElement.hidden=ended || i+base>=6
      if(s.parentElement.hidden)s.value=''
      s.disabled=locked
      ended ||= !s.value
    }
    options(sink,[['','PC에서 결과만 보기'],...recipients.filter(id=>!live.pending?.[id]).map(id=>[id,name(id)])])
    sink.disabled=peer.disabled=locked
    const count=base+extra().length
    const remaining=Math.min(6-(live.budget?.consultations||0),live.budget?.limit-live.budget?.used)
    $('[data-route-info]').textContent=(cloud?
      '지금 쓴 질문만 선택한 Codex로 한 번 보내고, 제안을 로컬 역할에 넘깁니다. 로컬 답변은 외부로 돌아가지 않습니다.':
      '모든 단계는 선택한 로컬 역할만 사용합니다. 각 단계에 질문과 직전 답변을 전달합니다.')+
      ' 요청 '+count+'회 · 전체 잔여 한도 '+remaining+'회. 필수 역할의 호출은 별도로 남겨둡니다.'
    $('[data-dialogue]').disabled=locked||!text.value.trim()||!peer.value||count>remaining
    $('[data-stop-job]').hidden=!live.consulting
    $('[data-adopt]').disabled=locked||!x||!target.value
    const job=$('[data-job]')
    job.hidden=!(x && local.includes(who.value) && recipients.includes(target.value) && target.value!==who.value)
    job.disabled=locked||!text.value.trim()||!!live.pending?.[target.value]
    $('[data-ask]').disabled=locked||!who.value||!text.value.trim()
    for(const item of [from,who,target,text,$('[data-task]')]) item.disabled=locked
  }
  let recipients=[]
  from.onchange=who.onchange=target.onchange=text.oninput=redraw
  for(const select of [rounds,peer,...hops,sink]) select.onchange=redraw
  $('[data-job]').onclick=async()=>{
    if(!answer()||!text.value.trim())return
    const job={role:who.value,destination:target.value,text:text.value.trim(),fromSeq:Number(from.value)}
    const previous=key
    if(!confirm('읽기 전용 하위 업무를 승인할까요?\n\n제안 · '+answer().text+'\n업무 · '+job.text+
      '\n담당 · '+name(job.role)+'\n결과 수신 · '+name(job.destination)+
      '\n\n호출 1회 후 답변을 다음 지시에 예약합니다. 배정을 재개하기 전에 수정하거나 취소할 수 있습니다.'))return
    if(await send('consult',job)&&key===previous){text.value='';redraw()}
  }
  $('[data-stop-job]').onclick=()=>send('cancelExchange')
  $('[data-dialogue]').onclick=async()=>{
    const role=who.value,partner=peer.value,n=Number(rounds.value)
    const followUp=extra(), destination=sink.value
    const fields={followUp,...(destination?{destination}:{})}
    const route=[role,partner,...(n===3?[role]:[]),...followUp].map(name).join('\n→ ')+
      (destination?'\n\n최종 제안을 '+name(destination)+'의 다음 지시에 예약합니다. 재개 전에 수정하거나 취소할 수 있습니다.':'')
    const lead=!from.value&&live.oneTimeLeads?.find(p=>p.id===role)
    if(lead){
      if(n!==2||!local.includes(partner)||!text.value.trim())return
      if(!confirm(route+'\n\n'+text.value.trim()+'\n\n내 PC의 공식 Codex에 질문을 한 번 전송하고 로컬 모델에 답변을 맡깁니다. 계정 사용량이 차감될 수 있습니다. 이 경로와 전송에 동의하나요?'))return
      const old=key
      if(await send('exchange',{role,partner,rounds:2,text:text.value.trim(),...fields,
        codexConsent:{attempt:lead.attempt,model:lead.model,once:true}})&&key===old){text.value='';redraw()}
      return
    }
    if(!local.includes(role)||!local.includes(partner)||role===partner)return
    if(!confirm(route+'\n\n'+text.value.trim()+'\n\n선택한 답변과 위 업무를 전달하고 '+(n+followUp.length)+'회까지 호출할까요?'))return
    const previous=key
    if(await send('exchange',{role,partner,rounds:n,text:text.value.trim(),...fields,...(from.value?{source:Number(from.value)}:{})})&&previous===key){
      text.value=''
      redraw()
    }
  }
  $('[data-task]').onclick=()=>{
    text.value='다음 목표를 위해 한 역할에 추가로 배정할 작업 하나를 제안하세요. 담당 역할, 수정 범위, 완료 조건과 위험을 짧게 적어 주세요.\n목표 — '+text.value.slice(0,900)
    text.focus()
    redraw()
  }
  $('[data-ask]').onclick=async()=>{
    if(!local.includes(who.value) && !confirm(name(who.value)+'에 아래 질문만 한 번 보냅니다. 계정 사용량이 차감될 수 있습니다. 계속할까요?\n\n'+text.value.trim()))return
    const previous=key
    if(await send('consult',{role:who.value,text:text.value.trim(),...(from.value?{fromSeq:Number(from.value)}:{})}) && previous===key) {
      text.value=''
      redraw()
    }
  }
  $('[data-adopt]').onclick=()=>{
    const x=answer()
    if(!x || !target.value || !live.editable.includes(target.value) || !draft(target.value,x.text))
      return toast('해당 역할의 기존 초안이나 배정 상태를 확인하세요.')
    root.open=false
  }
  return (state, model, disabled) => {
    if (key!==state.attempt) {
      key=state.attempt
      root.open=false
      text.value=''
      for(const select of [from,who,target,peer,...hops,sink]) {select.replaceChildren();delete select.dataset.markup}
      rounds.value='2'
    }
    live=state
    local=(state.participants||[]).filter(id=>['ollama','lmstudio'].includes(model.roles.find(r=>r.id===id)?.provider))
    recipients=local.filter(id=>state.editable.includes(id)&&['test','code'].includes(model.roles.find(r=>r.id===id)?.role))
    locked=disabled || state.consulting
    answers=state.events.filter(x=>x.kind==='advice' && x.attempt===key).reverse()
    root.hidden=!state.paused || !(state.participants?.length||state.consulting||answers.length)
    if(state.consulting)root.open=true
    if(root.hidden)return
    name=id=>{
      const r=model.roles.find(r=>r.id===id)
      return [model.names(id),id,providers[r?.provider]||r?.provider,r?.model].filter(Boolean).join(' · ')
    }
    const current=from.value
    options(from,[['','새 질문'],...answers.map(x=>[String(x.seq),'#'+x.seq+' '+name(x.role)])])
    if(current && current!==from.value)text.value=''
    options(target,state.editable.filter(id=>local.includes(id)&&model.roles.find(r=>r.id===id)?.role!=='review').map(id=>[id,name(id)]))
    redraw()
  }
}

export function liveMetrics(run, live, model) {
  const budget=live?.budget || (run?.team && {...run.team,used:run.team.calls,limit:run.team.maxCalls})
  if(!budget)return ''
  const { used,limit,usage:u }=budget
  const active=Object.values(run.team.roles).filter(r=>r.state==='running' && r.startedAt)
    .sort((a,b)=>Date.parse(a.startedAt)-Date.parse(b.startedAt))[0]
  const waiting=live?.waiting || []
  const slow=Object.values(run.team.roles).filter(r=>r.elapsedMs>0).sort((a,b)=>b.elapsedMs-a.elapsedMs)[0]
  const elapsed=active?Math.max(0,Math.floor((Date.now()-Date.parse(active.startedAt))/1000)):0
  return [
    '호출 '+used+'/'+limit+' · 추가 질의 '+(budget.consultations||0)+'/6',
    live?.instructionVersion ? '공통 요구사항 v'+live.instructionVersion : '',
    ...Object.values(run.team.roles).filter(r=>r.slotState).map(r=>model.names(r.id)+
      (r.slotState==='yielded'?' · 질문 중 슬롯 반환':' · 답변 후 슬롯 대기')),
    live?.pausing ? '정지 대기 '+live.draining.join(', ') : '',
    u && '보고된 토큰 '+(u.input+u.output).toLocaleString()+(u.unknown?' · 미보고 '+u.unknown+'회':''),
    live?.consulting ? '동료 답변 대기' : waiting.length ? '배정 대기 '+waiting.map(model.names).join(', ') :
      active && live?.active ? '진행 중 '+model.names(active.id)+' '+elapsed+'초' :
      slow && '최장 소요 '+model.names(slow.id)+' '+(slow.elapsedMs/1000).toFixed(1)+'초',
    used>=limit && '호출 한도 도달',
  ].filter(Boolean).join(' · ')
}

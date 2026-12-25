import {e,compact,stamp,roleName,errorText} from './ui.js'

export function taskGroups(events=[],live=false){
  const groupMap=new Map(),parents=new Map()
  for(const x of events){
    if(x.kind==='batch'&&x.members||x.kind==='exchange'||(x.kind==='consult'&&!x.group&&!parents.has(x.parent))){
      groupMap.set(x.seq,{root:x,steps:[],state:'pending'})
      parents.set(x.seq,x.seq)
      continue
    }
    const key=x.group||parents.get(x.parent)
    const group=groupMap.get(key)
    if(!group)continue
    parents.set(x.seq,key)
    group.steps.push(x)
    if(x.result)group.state=x.result
    if(!x.group&&x.kind==='error')group.state='incomplete'
  }
  const groups=[...groupMap.values()]
  for(const [i,g] of groups.entries()){
    const statuses=g.root.members?.map(m=>{
      const end=g.steps.find(x=>x.role===m.role&&x.attempt===m.attempt&&['advice','error','clarification'].includes(x.kind))
      const started=g.steps.some(x=>x.role===m.role&&x.kind==='consult')
      const status=end?.kind==='advice'?'응답 완료':end?.kind==='clarification'?'추가 확인 필요':end?'실패':g.state==='pending'&&live&&i===groups.length-1?
        started?'진행 중':'대기':'미확인'
      return {...m,status}
    })
    if(g.state==='pending'&&(!live||i!==groups.length-1))g.state=g.root.members?'interrupted':'history'
    g.statuses=statuses
  }
  return groups.reverse()
}
const titles={pending:'진행 중',complete:'수집 완료',incomplete:'일부 미완료',cancelled:'취소',timeout:'기한 만료',history:'저장된 보고',interrupted:'결과 미확인'}
function renderGroup(g){
  return `<details data-work-group="${g.root.seq}" class="card"><summary>#${g.root.seq} · ${g.root.members?'독립 조사':'연결된 자문'} · ${titles[g.state]}</summary>
    <small>${stamp(g.root.at)}${g.root.until?' → '+stamp(g.root.until):''}</small>
    ${g.statuses?.map(m=>`<p>↳ <button class="tiny" data-child-role="${e(m.role)}">${e(roleName(m.role))}</button> ${m.required?'필수':'선택'} · ${m.status} · ${compact(m.attempt)}</p>`).join('')||''}
    ${g.steps.map(x=>`<div class="dd-hop"><small>${stamp(x.at)} · ${e(x.role)} ${x.kind==='advice'?'응답':x.kind==='instruct'?'제안 예약':''}</small><p>${e(x.text)}</p></div>`).join('')}</details>`
}
export function mountDelegations(root,ctx){
  root.innerHTML=`<h3>하위 업무</h3><div data-branch-menu></div><div data-branch-list></div>`
  const menu=root.children[1],list=root.children[2]
  let run,live,busy=false,disposed=false,signature,last,version=0
  const drafts=new Map()
  function sync(r,s){
    if(disposed)return
    if(run?.id!==r?.id){drafts.clear();version++;busy=false}
    const newer=run?.id===r?.id&&live&&s&&live.revision>s.revision
    run=r
    if(!newer)live=s
    root.hidden=!run?.team
    if(root.hidden)return
    const groups=taskGroups(live?.events,live?.consulting)
    const html=groups.map(renderGroup).join('')
    if(html!==last){
      last=html
      const opened=new Set([...list.querySelectorAll('details[open]')].map(d=>d.dataset.workGroup))
      list.innerHTML=html
      for(const d of list.querySelectorAll('details'))d.open=opened.has(d.dataset.workGroup)||d.dataset.workGroup===String(live?.blockedBatch)
    }
    const choices=(live?.participants??[]).map(id=>run.team.roles[id]).filter(a=>a&&['ollama','lmstudio'].includes(a.provider))
    const key=JSON.stringify([run.id,live?.controllable,live?.consulting,live?.blockedBatch,live?.pausing,live?.paused,choices.map(a=>a.attemptId)])
    if(key===signature)return
    signature=key
    menu.innerHTML=!live?.controllable?'<p class="note">기존 보고만 표시합니다. PC에서 직접 시작한 실행 중에 하위 업무를 맡길 수 있습니다.</p>':
      live.consulting?'<p>보고를 기다리는 중입니다. 다음 배정은 보류됩니다.</p><button class="tiny" data-task="cancelExchange">하위 업무 취소</button>':
      live.blockedBatch?'<p class="ask">필수 보고가 누락되었습니다. 아래 기록을 확인하세요.</p><button data-task="ackBatch">누락 확인 · 배정 보류 유지</button>':
      !live.paused?`<p class="note">배정을 잠시 멈추고 대기 중인 동료에게 추가 업무를 요청할 수 있습니다.</p>
      <button class="tiny" data-task="pause" ${live.pausing?'disabled':''}>${live.pausing?'기존 호출 종료 대기':'다음 배정 보류'}</button>`:
      `<div class="dd-readout"><button data-task="resume">배정 재개</button><button data-task="exchange">연결 자문 열기</button></div>
      ${choices.length?`<details><summary>독립 조사 맡기기 · 로컬 전용</summary>
        <p class="note">각자에게 적은 지시만 한 번씩 순서대로 보냅니다. 파일 수정과 결과 자동 반영은 허용되지 않습니다. 공란인 역할은 건너뜁니다.</p>
        ${choices.map(a=>`<section class="card"><label>${e(a.id)} · ${e(a.model||a.provider)}
          <textarea rows="2" maxlength="1024" data-task-role="${e(a.id)}" data-attempt="${e(a.attemptId)}">${e(drafts.get(a.attemptId)||'')}</textarea></label>
          <label class="inline"><input type="checkbox" checked> 재개 전 필수 결과</label></section>`).join('')}
        <label>전체 기한(초)<input type="number" min="10" max="300" value="90"></label>
        <button class="tiny primary" data-task="batch">대상 검토 후 위임</button></details>`:'<p class="note">현재 참여 가능한 로컬 역할이 없습니다.</p>'}`
  }
  menu.addEventListener('input',ev=>{if(ev.target.matches('textarea'))drafts.set(ev.target.dataset.attempt,ev.target.value)})
  root.addEventListener('click',event=>{
    const b=event.target.closest('button')
    if(!b||busy||!run)return
    if(b.dataset.childRole)return void ctx.jump(run.id,b.dataset.childRole).catch(err=>ctx.toast(err.message))
    const action=b.dataset.task
    if(!action||!live?.controllable)return
    if(action==='exchange')return ctx.exchange()
    const cmd={action,revision:live.revision}
    if(action==='batch'){
      cmd.members=[...menu.querySelectorAll('textarea')].filter(t=>t.value.trim()).map(t=>({
        role:t.dataset.taskRole,attempt:t.dataset.attempt,text:t.value.trim(),required:t.closest('section').querySelector('input').checked,
      }))
      cmd.timeout=Number(menu.querySelector('input[type="number"]').value)
      if(!cmd.members.length||!Number.isInteger(cmd.timeout)||cmd.timeout<10||cmd.timeout>300)return ctx.toast('지시와 기한 10~300초를 확인하세요.')
      if(!window.confirm('아래 로컬 역할에 각각 한 번 요청합니다. 호출 예산을 사용합니다.\n\n'+cmd.members.map(x=>x.role+' · '+(x.required?'필수':'선택')+'\n'+x.text).join('\n\n')))return
    }
    if(action==='ackBatch')cmd.group=live.blockedBatch
    const generation=version
    busy=true
    b.disabled=true
    ctx.post('/runs/'+run.id+'/live',cmd).then(next=>{
      if(generation!==version||disposed)return
      if(action==='batch')drafts.clear()
      sync(run,next)
      ctx.toast(action==='batch'?'위임을 접수했습니다. 결과를 확인한 뒤 직접 재개하세요.':'요청을 반영했습니다.')
    }).catch(err=>ctx.toast(err.message==='STALE_LIVE_CONTROL'?'실행 상태가 변경됐습니다. 최신 기록을 확인하세요.':errorText(err.message)))
      .finally(()=>{if(generation===version){busy=false;b.disabled=false}})
  })
  return {sync,destroy(){disposed=true;drafts.clear()}}
}

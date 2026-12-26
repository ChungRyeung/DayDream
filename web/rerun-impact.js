import { affected, maybeSecret, semantic } from './graph.js'
import { e, kv, label, errorText, providers, fold, opt, isPaid } from './ui.js'
import { reviewWave } from './review-merge.js'
import { find, title, rolesKO, nodeId, isLocal } from './canvas-model.js'

// Keep the rerun inspector's source out of the serializable graph and the
// request body. The daemon independently determines actual reuse eligibility.
export function replayOrigin(run) {
  const roles=Object.entries(run.team?.roles??{}).map(([id,r])=>[id,{
    state:r.state, verdict:r.verdict, reason:r.reason, hooks:!!r.hooks?.length,
    question:!!r.question, feedback:!!r.feedbackHash, model:r.actualModel||r.model, provider:r.provider,
  }])
  const trace=new Map((run.trace??[]).map(x=>[x.id,x.state]))
  return {id:run.id,version:run.stateVersion,state:run.state,graph:structuredClone(run.input.graph),
    reason:run.reason||run.check?.reason,phase:run.failurePhase,local:!!run.input.localInference||!!run.input.automation,
    ruleVersion:run.team?.instructionHash?run.team.instructionVersion:undefined,
    roles:new Map(roles),trace}
}
const failed=state=>['failed','error','unknown','cancelled','review_blocked','blocked','changes_requested','unverified'].includes(state)
const problem=(base,id)=>{
  const r=base?.roles.get(id)
  return !!(failed(r?.state)||failed(r?.verdict)||failed(base?.trace.get(id))||r?.question)
}
const pinned=(graph,id)=>(graph.fragments??[]).some(f=>Object.values(f.members).includes(id))
const providerName=x=>[providers[x?.provider]||x?.provider,x?.model||'기본 모델'].filter(Boolean).join(' · ')
function issue(base,id) {
  const r=base?.roles.get(id),last=r?.state || base?.trace.get(id)
  if(!last) return '기록 없음'
  return [label(last),r?.verdict&&label(r.verdict),r?.question&&'미해결 질문',
    r?.reason&&e(errorText(r.reason)),r?.feedback&&'이전 지시 반영 이력 있음'].filter(Boolean).join(' · ')
}

export function impact(graph,base,from) {
  const manual=new Set(from)
  const changed=new Set(base?affected(base.graph,graph):[])
  const reason=new Map()
  const prior=new Map((base?semantic(base.graph).nodes:[]).map(n=>[n.id,n]))
  const current=new Map(semantic(graph).nodes.map(n=>[n.id,n]))
  const specialists=new Set(graph.edges.filter(w=>/\.(analysis|replan)$/.test(w.to)).map(w=>nodeId(w.from)))
  for (const n of graph.nodes) {
    const old=prior.get(n.id)?.config
    const r=base?.roles.get(n.id)
    const reasons=[]
    if(manual.has(n.id))reasons.push('선택')
    if(problem(base,n.id))reasons.push('이전 실패·응답 필요')
    if(n.kind==='Human' && n.config.duringRun)reasons.push('다시 질문')
    if(r?.hooks && n.kind==='Agent')reasons.push('훅 재평가')
    if(n.kind==='Agent'&&isPaid(n.config.provider))reasons.push('유료 API 재호출 · 전송 동의 필요')
    if(specialists.has(n.id))reasons.push('검사 실패 시 다시 분석')
    if(reviewWave(graph,n.id))reasons.push('검토 결과 다시 종합')
    if(n.kind==='Agent' && r && r.state!=='completed' && !problem(base,n.id))reasons.push('미완료')
    if(changed.has(n.id)){
      if(!old)reasons.push('새 노드')
      else {
        const values=current.get(n.id).config
        if(old.provider!==values.provider||old.model!==values.model)reasons.push('수신자 변경')
        if(old.instruction!==values.instruction || old.goal!==values.goal)reasons.push('지시 변경')
        if(!reasons.length)reasons.push('설정·연결·선행 변경')
      }
    }
    if(reasons.length)reason.set(n.id,reasons)
  }
  const outgoing=new Map()
  for(const edge of graph.edges){
    const id=nodeId(edge.from)
    if(!outgoing.has(id))outgoing.set(id,[])
    outgoing.get(id).push(nodeId(edge.to))
  }
  for(const [id] of reason)
    for(const to of outgoing.get(id)??[]) if(!reason.has(to))reason.set(to,['선행 · '+id])
  return reason
}
function modelChoices(graph,n,profiles,base) {
  const c=n.config, rows=[]
  const tied=!!(c.skills?.length||c.hooks?.length||c.context||c.effort||c.outputTokens||c.localSteps||
    graph.edges.some(edge=>edge.to===n.id+'.settings'))
  const add=(provider,model)=>{
    if(!['codex','claude','gemini','lmstudio','ollama'].includes(provider))return
    if((graph.localOnly || base?.local)&&!isLocal(provider))return
    if(isLocal(provider)&&!model)return
    if(provider!==c.provider && tied)return
    if(provider===c.provider && (model||'')===(c.model||''))return
    if(!rows.some(x=>x.provider===provider && x.model===model))rows.push({provider,model})
  }
  for(const x of graph.nodes)if(x.kind==='Agent')add(x.config.provider,x.config.model)
  for(const p of profiles??[]){
    if(!p.available)continue
    for(const key of p.models??[]){
      if((graph.localOnly||base?.local) && (!p.localOnlyVerified || !p.verifiedModels?.includes(key)))continue
      if(c.effort&&!p.efforts?.[key]?.includes(c.effort))continue
      if(p.researchModels?.includes(key))continue
      add(p.provider,key)
    }
  }
  return rows
}
export function rerunInspector(graph,base,profiles=[]) {
  const agents=graph.nodes.filter(n=>n.kind==='Agent')
  const options=agents.map(n=>base?.ruleVersion||pinned(graph,n.id)?[]:modelChoices(graph,n,profiles,base))
  const html=`<section class="card" data-replay-inspector>
    ${base?kv('이전 실행', [base.state,base.phase,base.reason].filter(Boolean).join(' · ')):''}
    ${base?.ruleVersion?'<p class="ask">공통 지시 v'+e(base.ruleVersion)+'의 원래 수신 범위를 유지합니다. 역할별 후속 지시는 편집할 수 있습니다. 모델·권한·배선을 바꾸려면 공통 지시 재계획을 이용하세요.</p>':''}
    <div class="actions"><button type="button" data-replay-failed>실패·질문 노드 추가</button>
     <button type="button" data-replay-clear>선택 초기화</button></div>
    <p class="note">저장한 배선과 현재 초안을 비교합니다. 이전 질문의 공식 답변은 원래 실행에서 제출하세요. 이 화면은 새 지시와 담당을 정하는 초안입니다.</p>
    <div data-replay-count role="status"></div>
    <div data-replay-rows></div>
    ${agents.length?fold('역할별 재배정과 후속 지시',`<p class="note">현재 배정과 이미 불러온 모델에서 고릅니다. 새 수신자도 기존 역할·파일 범위와 제한을 따릅니다. 변경하면 해당 노드가 재실행 대상에 추가됩니다. 다른 모델은 초안의 노드에서 선택하세요.</p>`+
      agents.map((n,i)=>{
        if(pinned(graph,n.id))return kv(n.id,'고정 하위 흐름 · 변경하려면 초안에서 고정 해제')
        const c=n.config
        return `<article class="card plain"><b>${e(title(n))} · ${e(n.id)} · ${e(rolesKO[c.role])}</b>
         ${kv('현재 배정',providerName(c))}
         ${c.instruction?fold('기존 지시','<pre>'+e(c.instruction)+'</pre>'):''}
         <label>새 담당 모델<select data-reroute="${i}"${base?.ruleVersion?' disabled':''}>${opt('','현재 배정 유지')}${options[i].map((row,j)=>opt(String(j),providerName(row))).join('')}</select></label>
         <label>이번 초안에 추가할 지시<textarea data-replay-note="${i}" maxlength="2048" rows="2" placeholder="비밀 정보와 인증값은 제외하세요."></textarea></label></article>`
      }).join(''),false):''}
    <p class="note">조건 분기, 수신자, 새 권한과 자료 변경으로 실제 실행 범위가 달라질 수 있습니다. 실행 전 검토에서 서버가 제시한 계획이 최종 기준입니다.</p>
    </section>`
  function connect(modal) {
    const root=modal.querySelector('[data-replay-inspector]')
    const checks=[...modal.querySelectorAll('input[name="again"]')]
    const read=(strict=false)=>{
      const working=structuredClone(graph)
      const fields=[]
      agents.forEach((n,i)=>{
        if(pinned(graph,n.id))return
        const selected=root.querySelector('[data-reroute="'+i+'"]').value
        const extra=root.querySelector('[data-replay-note="'+i+'"]').value.trim()
        const model=selected!==''?options[i][Number(selected)]:undefined
        if(!model&&!extra)return
        const config=find(working,n.id).config
        if(model) {
          config.provider=model.provider
          config.modelMode='replace'
          delete config.effort
          delete config.localSteps
          delete config.localCheck
          delete config.localDetail
          if(model.model)config.model=model.model
          else delete config.model
        }
        if(extra) {
          if(strict && (maybeSecret.test(extra) || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(extra)))
            throw Error('후속 지시에서 인증 정보와 제어 문자를 제거하세요.')
          config.instruction=[config.instruction,extra].filter(Boolean).join('\n\n')
          if(strict && config.instruction.length>8192)throw Error('기존 지시와 추가 지시의 합은 8,192자까지입니다.')
        }
        fields.push(n.id)
      })
      const from=[...new Set([...checks.filter(x=>x.checked).map(x=>x.value),...fields])]
      return {working,fields,from}
    }
    function draw(){
      const {working,from}=read()
      const reason=impact(working,base,from)
      const affectedRoles=agents.filter(n=>reason.has(n.id))
      root.querySelector('[data-replay-count]').textContent='시작점 '+from.length+'개 · 영향 예상 '+reason.size+'개 · 에이전트 '+affectedRoles.length+'개'
      root.querySelector('[data-replay-rows]').innerHTML=working.nodes.map(n=>{
        const old=base?.roles.get(n.id)
        const item=reason.get(n.id)
        const state=item?item.join(' · '):['Apply','Approval'].includes(n.kind)?'승인 다시 필요':'재사용 검토'
        const replacement=n.kind==='Agent'&&old?.provider && providerName(old)!==providerName(n.config)
          ? `<p class="note">${e(providerName(old))} → ${e(providerName(n.config))}</p>`:''
        return `<div class="card plain"><div class="row wrap"><b>${e(title(n))} · ${e(n.id)}</b>
         <small class="${item?'ask':'muted'}">${e(state)}</small></div><small>이전 · ${issue(base,n.id)}</small>${replacement}</div>`
      }).join('')
    }
    for(const input of checks)input.onchange=draw
    root.oninput=draw
    root.querySelector('[data-replay-failed]').onclick=()=>{
      for(const c of checks)if(problem(base,c.value))c.checked=true
      draw()
    }
    root.querySelector('[data-replay-clear]').onclick=()=>{
      for(const c of checks)c.checked=false
      for(const field of root.querySelectorAll('[data-reroute],[data-replay-note]'))field.value=''
      draw()
    }
    draw()
    return ()=>read(true)
  }
  return {html,connect}
}

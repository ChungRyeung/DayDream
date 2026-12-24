import {e,clock,providers,errorText,isPaid} from './ui.js'
import {forecast,matchesAgents,canonicalCost} from './cost-policy.js'

const usd=(v)=>'$'+(v/1e9).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:9})
const name=r=>e(r.id)+' · '+e(providers[r.provider]||r.provider)+' · '+e(r.model||'모델 미지정')
const caution='직접 입력한 요율과 예상 토큰으로 계산합니다. 계정 청구액을 보장할 수 없습니다. 캐시 할인 없이 입력 전체를 계산합니다.'
const limits='미보고 또는 모델 불일치 시 예약을 유지하고 다음 호출을 보류합니다. 이미 시작한 호출은 계속 진행하며 예상액을 초과할 수 있습니다.'
export function costPreview(graph,ids){
  const p=graph?.costPlan
  if(!p)return ''
  const visible=p.rates.filter(r=>!ids||ids.includes(r.id))
  const total=visible.reduce((sum,r)=>sum+forecast(r),0)
  return `<section class="card"><b>비용 계획 · 최초 예상 ${usd(total)} / ${usd(p.limit)}</b>
    <p class="note">${caution} ${limits}</p>
    ${total>p.limit?'<p class="ask">예상 합계가 한도를 넘습니다. 실행 도중 남은 금액이 부족하면 배정이 중단됩니다.</p>':''}
    <details><summary>역할별 예상액과 요율</summary>
    ${visible.map(r=>`<p>${name(r)} · ${usd(forecast(r))}<br>
      <small>입력 ${r.input} · 출력 ${r.output}토큰 / 100만 토큰당 입력 $${r.inputRate/1000} · 출력 $${r.outputRate/1000}</small></p>`).join('')}
    <small>재시도·추가 질문은 매번 같은 기준으로 별도 예약합니다. 계획은 이 실행에만 적용됩니다.</small></details></section>`
}
export function costHistory(run){
  const l=run?.team?.costLedger??run?.costLedger, plan=run?.input?.graph?.costPlan??run?.input?.costPlan
  if(!l)return '<p>아직 비용을 예약한 호출이 없습니다.</p>'+costPreview(run?.input?.graph??run?.input)
  return `<p><b>보고 기준 ${usd(l.spent)} · 예약 ${usd(l.reserved)} · 계획 ${usd(l.limit)}</b></p>
    <p>추가 예약 가능 ${usd(Math.max(0,l.limit-l.reserved-l.spent))}</p>
    ${l.hold?`<p class="ask">${e(errorText(l.hold))}</p>`:''}
    <p class="note">${caution} ${limits}</p>
    <ol class="dd-checkpoint-list">${l.entries.map(row=>{
      const r=plan?.rates.find(r=>r.id===(row.role==='synthesis'&&!run.input.graph?'plan':row.role))
      return `<li class="dd-checkpoint-card">
        <b>${row.number}. ${r?name(r):e(row.role)}${row.kind==='consult'?' · 추가 질의':''}</b>
        <small>${clock(row.at)} · 시도 ${e(row.attempt)}</small>
        <p>예약 ${usd(row.reservation)} · ${row.state==='reported'?
          '보고된 입력 '+row.input+' · 출력 '+row.output+'토큰 · '+usd(row.actual):
          row.state==='unknown'?'사용량 또는 모델 미확인':row.state==='unsent'?'미전송 · 예약 해제':'정산 전'}</p>
        ${r?`<small>100만 토큰당 입력 $${r.inputRate/1000} · 출력 $${r.outputRate/1000}</small>`:''}
      </li>`
    }).join('')}</ol><details><summary>실행 계획 지문</summary><code>${e(l.policy)}</code></details>`
}

function field(key,label,value,min,max,step){
  return `<label>${label}<input type="number" data-cost-field="${key}" min="${min}" max="${max}"
    step="${step}" required value="${e(value)}"></label>`
}
export function projectCosts(selected,runs){
  const ledger=new Map()
  for(const r of [...runs,selected]) {
    const l=r?.team?.costLedger??r?.costLedger
    if(!l||r.input.dir!==selected.input.dir)continue
    ledger.set(r.id,l)
  }
  const rows=[...ledger.values()].flatMap(l=>l.entries)
  const sum=key=>[...ledger.values()].reduce((s,l)=>s+l[key],0)
  return `<article class="card"><b>이 폴더의 최근 실행 · 비용 계획 ${ledger.size}건</b>
    <p>호출 ${rows.length}회 · 보고 기준 ${usd(sum('spent'))} · 미정산 ${usd(sum('reserved'))}</p>
    <small>단일·팀·캔버스에서 현재 불러온 기록만 포함합니다. 미보고 ${rows.filter(r=>r.state==='unknown').length}회는 미정산으로 남습니다.</small></article>`+costHistory(selected)
}
export function editBudget(graph,{dialog,modal},save){
  const roles=graph.nodes.filter(n=>n.kind==='Agent')
  const p=graph.costPlan
  const rates=roles.map(n=>{
    const {provider,model,outputTokens}=n.config
    const old=p?.rates.find(r=>r.id===n.id&&r.provider===provider&&r.model===model)
    return {id:n.id,model,provider,input:old?.input??4096,output:old?.output??outputTokens??2048,
      inputRate:old?old.inputRate/1000:'',outputRate:old?old.outputRate/1000:''}
  })
  function read(){
    const value=(scope,key)=>{
      const control=scope.querySelector('[data-cost-field="'+key+'"]')
      if(!control.validity.valid)throw Error('예상 토큰과 요율을 모두 입력하세요. 과금 없는 역할은 요율 두 곳에 직접 0을 입력하세요.')
      return control.valueAsNumber
    }
    const policy={
      limit:Math.round(value(modal,'limit')*1e9),
      rates:rates.map((r,i)=>{
        const panel=modal.querySelector('[data-cost-node="'+i+'"]')
        return {...r,input:value(panel,'input'),output:value(panel,'output'),
          inputRate:Math.round(value(panel,'inputRate')*1000),outputRate:Math.round(value(panel,'outputRate')*1000)}
      }),
    }
    if(!matchesAgents(policy,graph.nodes))throw Error('모든 담당자에 모델 이름을 명시하고 요율을 지정하세요.')
    return canonicalCost(policy)
  }
  dialog('실행 비용 계획',`<p>새 실행마다 호출 직전에 해당 역할의 예상액을 예약합니다. 추가 질의도 포함합니다. 새 실행 ID로 분기하거나 대화 턴을 이어갈 때는 새 한도로 시작합니다.</p>
    <p class="note">${caution} ${limits} 계획을 저장해도 새 결제 수단이나 API가 연결되지 않습니다.</p>
    <label class="inline"><input type="checkbox" id="cost-enabled" ${p?'checked':''}>이 실행에 내 요율과 예약 한도 사용</label>
    <fieldset id="cost-settings">
      ${field('limit','실행별 예상 한도 · USD',p?p.limit/1e9:'',0.000001,100000,0.000001)}
      <p id="cost-total" role="status" class="ask"></p>
      <small>요율은 100만 토큰당 USD, 최대 소수점 세 자리입니다. 과금 없는 모델의 단가는 두 곳에 모두 0을 입력하세요.</small>
      ${!rates.length||rates.some(r=>!r.model)?'<p class="ask">모든 담당자의 모델을 명시한 후 계획을 활성화할 수 있습니다.</p>':''}
      ${rates.map((r,i)=>`<div class="dd-checkpoint-card" data-cost-node="${i}">
        <b>${name(r)}</b>
        <div class="row wrap">
          ${field('input','예상 입력 토큰',r.input,1,2000000,1)}
          ${isPaid(r.provider)&&graph.nodes?.some(n=>n.kind==='Agent'&&n.id===r.id)
            ?field('output','유료 호출 출력 한도 (토큰)',r.output,256,4096,1)
            :field('output','예상 출력 토큰',r.output,1,2000000,1)}
        </div>
        <div class="row wrap">
          ${field('inputRate','입력 단가',r.inputRate,0,1000,0.001)}
          ${field('outputRate','출력 단가',r.outputRate,0,1000,0.001)}
        </div>
        <span data-cost-result></span>
      </div>`).join('')}
    </fieldset>`,'초안에 반영',()=>{
      const enabled=modal.querySelector('#cost-enabled').checked
      save(enabled?read():undefined)
      modal.close()
    })
  const toggle=modal.querySelector('#cost-enabled'), fields=modal.querySelector('#cost-settings')
  const total=modal.querySelector('#cost-total')
  function update(){
    fields.disabled=fields.hidden=!toggle.checked
    if(!toggle.checked)return
    for(const el of fields.querySelectorAll('[data-cost-result]'))el.textContent=''
    try{
      const fresh=read()
      const sum=fresh.rates.reduce((s,r)=>s+forecast(r),0)
      total.textContent='전 역할 1회씩 예상 '+usd(sum)+' · '+(sum>fresh.limit?'계획 초과':'남는 예상액 '+usd(fresh.limit-sum))
      for(const [i,panel] of [...fields.querySelectorAll('[data-cost-node]')].entries()){
        const item=fresh.rates.find(r=>r.id===rates[i].id)
        panel.querySelector('[data-cost-result]').textContent='호출당 예상 '+usd(forecast(item))
      }
    }catch(err){total.textContent=err.message}
  }
  toggle.onchange=fields.oninput=update
  update()
}

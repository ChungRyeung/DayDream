import {e,providers,providerNotices,clock} from './ui.js'
import {forecast} from './cost-policy.js'

const candidates=new Set(['codex','claude','gemini','ollama','lmstudio'])
const local=p=>p==='ollama'||p==='lmstudio'
const taskNames={plan:'계획',code:'구현',test:'테스트 작성',review:'코드 리뷰',coverage:'테스트 리뷰'}
const isWriter=r=>['code','test','A','B'].includes(r.role)
const task=role=>['A','B','code','single'].includes(role)?'code':role==='coverage'?'review':role
const routeKey=(provider,model)=>JSON.stringify([provider,model])

// Use only the already loaded PC dashboard. No prompts, folder names, or
// completion bodies are retained in the recommended model rows.
function recentStats(runs,dir,role){
  const data=new Map(), busy=new Map(), seen=new Set()
  for(const run of (runs||[]).slice(0,100)){
    const same=!!dir&&dir.trim()===run.input?.dir
    for(const a of [...Object.values(run.team?.roles||{}),...(run.team?.attempts||[])]){
      if(!a.attemptId || a.sourceAttempt || seen.has(a.attemptId))continue
      if(a.state==='running'){
        busy.set(a.provider,(busy.get(a.provider)||0)+1)
        continue
      }
      if(!same||!['completed','failed','timed_out'].includes(a.state)||
        task(a.nodeRole??a.id)!==task(role))continue
      const model=a.actualModel||a.model
      if(!a.provider||!model)continue
      seen.add(a.attemptId)
      const key=routeKey(a.provider,model)
      const row=data.get(key)||{count:0,success:0,duration:0,timed:0,tokens:0,unknown:0}
      row.count++
      if(a.state==='completed')row.success++
      if(Number.isSafeInteger(a.elapsedMs)&&a.elapsedMs>=0){
        row.timed++
        row.duration+=a.elapsedMs
      }
      const {input_tokens:i,output_tokens:o}=a.usage||{}
      if(Number.isSafeInteger(i)&&Number.isSafeInteger(o)&&i>=0&&o>=0)row.tokens+=i+o
      else row.unknown++
      data.set(key,row)
    }
  }
  return {data,busy}
}

function compareMetric(a,b){
  if(a===b)return 0
  if(!Number.isFinite(a))return 1
  if(!Number.isFinite(b))return -1
  return a-b
}

// Pure ranking over the last explicit connection inventory. A recommendation
// never probes a provider, retries a request or grants permission to send.
export function rankModels({profiles,role,current,others,allowed,localOnly,resourceBound,fileCount,goal,
  runs,dir,costPlan,nodeId,signals=[],priority='balanced'}){
  const rows=[]
  const usage=recentStats(runs,dir,role)
  const own=costPlan?.rates.find(r=>r.id===nodeId&&r.provider===current.provider&&r.model===current.model)
  const review=role==='review'||role==='coverage'
  const planning=role==='plan'
  const partner=others.filter(isWriter)
  const competing=role==='A'||role==='B'
  const inputFloor=new TextEncoder().encode(goal||'').length+512
  const heavy=fileCount>5||inputFloor>2048
  const now=Date.now()
  const valid=signals.filter(s=>s.pressure&&s.reset>now&&s.observed<=now&&now-s.observed<=3600000)
  const reroute=valid.some(s=>s.provider===current.provider)
  const alerts=new Set(valid.map(s=>s.provider))
  for (const p of profiles) {
    const provider=p.provider
    const onPC=local(provider)
    if(!candidates.has(provider)||!allowed.includes(provider)||!p.available)continue
    if(valid.some(s=>s.provider===provider&&s.reached))continue
    if(priority==='local'&&!onPC)continue
    if(resourceBound&&provider!==current.provider)continue
    if(localOnly&&(!onPC||!p.localOnlyVerified))continue
    if(current.outputTokens&&!onPC)continue
    for(const model of new Set(p.models||[])){
      if(typeof model!=='string'||!model||model.length>256)continue
      if(localOnly&&!p.verifiedModels?.includes(model))continue
      if(p.researchModels?.includes(model))continue
      if(current.effort&&!p.efforts?.[model]?.includes(current.effort))continue
      const details=p.modelDetails?.find(m=>m.name===model)
      if(details?.researchOnly)continue
      const context=onPC&&Number.isSafeInteger(details?.context)?Math.min(details.context,16384):null
      if(context && context<inputFloor+256)continue
      if(current.provider===provider&&current.model===model)continue
      const history=p.lastReply
      const replied=history?.model===model && history.version===p.version && history.auth===p.auth
      let score=0
      const reasons=[]
      if(alerts.has(provider)){
        score-=30
        reasons.push('같은 계정 한도 소진 주의 · 진행률에서 확인')
      }else if(reroute){
        score+=onPC?12:4
        reasons.push(onPC?'한도가 부족한 연결 대신 PC 실행':'다른 제공자의 한도와 권한을 확인하세요')
      }
      if(replied){
        score+=6
        reasons.push('이 설치 버전에서 응답 기록 있음 · '+clock(history.at))
      }
      if(onPC) {
        reasons.push('로컬 서버 · 별도 모델 API 요금 없음')
        if(planning||(!heavy&&role==='coverage'))score+=6
        if(context){
          if(context>=8192&&heavy)score+=3
          reasons.push('최대 문맥 '+context.toLocaleString('ko-KR')+'토큰')
        }
        if(Number.isSafeInteger(details?.size)){
          if(details.size<8*1024**3&&!heavy)score++
          reasons.push('모델 크기 '+(details.size/1024**3).toFixed(1)+' GiB')
        }
        if(others.some(o=>o.provider===provider)){
          score-=2
          reasons.push('같은 로컬 서버의 배정은 순차 처리')
        }
      }else{
        if(!planning)score+=4
        reasons.push('기존 로그인 CLI · 계정별 한도와 추가 요금 확인')
        if(p.modelSource==='claude-candidates'||p.modelSource==='codex-bundled'){
          score-=1
          reasons.push('후보 목록 · 개별 모델 권한 미확인')
        }
      }
      if(partner.length&&(review||competing||role==='test')&&!partner.some(r=>r.provider===provider)){
        score+=5
        reasons.push(review?'작성자와 다른 제공자': '다른 작성자와 제공자 분리')
      }
      if(others.some(o=>o.provider===provider&&o.model===model)){
        score-=3
        reasons.push('다른 역할과 같은 모델')
      }
      if(current.provider===provider) {
        score+=2
        reasons.push('현재 제공자 유지')
      }
      if(planning&&onPC)reasons.push('초기 계획을 PC에서 처리')
      const metrics=usage.data.get(routeKey(provider,model))
      const running=usage.busy.get(provider)||0
      if(running){
        reasons.push('같은 제공자에서 현재 진행 중 '+running+'건')
        score-=onPC?4:1
      }
      if(metrics){
        reasons.push('같은 프로젝트·역할에서 '+metrics.count+'회 중 '+metrics.success+'회 완료')
        if(metrics.timed)reasons.push('평균 소요 '+(metrics.duration/metrics.timed/1000).toFixed(1)+'초')
        reasons.push('누적 보고 '+metrics.tokens.toLocaleString('ko-KR')+'토큰'+
          (metrics.unknown?' · 미보고 '+metrics.unknown+'회':''))
        if(metrics.count>=2)score+=Math.round(6*metrics.success/metrics.count)-3
      }
      const configured=costPlan?.rates.filter(r=>r.provider===provider&&r.model===model)
      let estimate
      if(own&&onPC){
        estimate=0
        reasons.push('같은 토큰 기준 외부 호출 비용 차이 최대 $'+(forecast(own)/1e9).toFixed(6)+' · PC 운영비 제외')
      }else if(own&&configured?.length&&configured.every(r=>r.inputRate===configured[0].inputRate&&r.outputRate===configured[0].outputRate)){
        estimate=forecast({...configured[0],input:own.input,output:own.output})
        const original=forecast(own)
        reasons.push('같은 토큰 예상액 $'+(estimate/1e9).toFixed(6)+' · 현재 $'+(original/1e9).toFixed(6))
      }
      const metric=priority==='time'?(metrics?.timed?metrics.duration/metrics.timed:undefined):
        priority==='completion'?(metrics?.count?-metrics.success/metrics.count:undefined):
        priority==='load'?running:priority==='cost'?estimate:priority==='usage'?
          (metrics&&!metrics.unknown?metrics.tokens:undefined):undefined
      rows.push({provider,model,score,reasons,...(metric!==undefined?{metric}:{})})
    }
  }
  // Avoid filling the entire list with one provider's near-identical choices.
  const counts=new Map()
  return rows.sort((a,b)=>compareMetric(a.metric,b.metric)||b.score-a.score).filter(r=>{
    const count=counts.get(r.provider)||0
    counts.set(r.provider,count+1)
    return priority==='local'||count<2
  })
}

export function adviseModel({dialog,modal},options,apply){
  const {current,role,calls,maxCalls,profiles,localOnly,resourceBound}=options
  if(current.nativeCodex)throw Error('진행 중인 Codex 대화와 연결된 설정은 유지됩니다. 새 실행에서 추천을 사용하세요.')
  if(!profiles.length)throw Error('먼저 연결 확인 또는 모델 찾기를 눌러 후보를 불러오세요.')
  let rows=rankModels(options)
  const title=(taskNames[role]||'구현')+' 모델 추천'
  const usage=Number.isFinite(calls)&&Number.isFinite(maxCalls)
    ? `<p class="${calls>maxCalls?'ask':'note'}">예정 ${calls}회 · 한도 ${maxCalls}회 · ${calls>maxCalls?'호출 수를 줄이거나 한도를 조정하세요.':'추천을 반영해도 호출 횟수는 유지됩니다.'}</p>`
    :''
  const intro=`<p>현재 ${e(providers[current.provider])} · ${e(current.model||'기본값')}</p>
  ${options.signals?.some(q=>q.pressure&&q.provider===current.provider&&q.reset>Date.now())?
    '<p class="ask">사용량이 90% 이상이거나 현재 속도에서 초기화 전 소진이 예상됩니다. 대체 배정은 이 초안에만 반영합니다. 현재 실행을 중단하거나 재시도하지 않습니다.</p>':''}
  <p class="note">최근 연결 목록과 PC에 표시된 최근 실행 최대 100건에서 같은 프로젝트·역할의 완료 건수, 소요 시간과 보고된 사용량을 비교합니다. 대기 시간도 소요 시간에 포함될 수 있습니다. 완료 비율은 코드 품질을 평가하지 않습니다. 별도 과금 API는 추천에서 제외됩니다.</p>
  ${usage}
  ${localOnly?'<p class="note">로컬 전용으로 확인된 모델만 표시합니다.</p>':''}
  ${resourceBound?'<p class="note">스킬·훅·공유 설정이 연결되어 같은 제공자 안에서만 비교합니다.</p>':''}
  ${current.effort||current.outputTokens?'<p class="note">현재 설정한 추론 강도 또는 출력 한도를 유지할 수 있는 후보만 표시합니다.</p>':''}`
  if(!rows.length)return dialog(title,intro+'<p>현재 선택을 대체할 후보가 없습니다. 더 많은 후보가 필요하면 연결 확인 화면에서 다른 모델도 조회하세요.</p>')
  const choices=()=>rows.map((r,i)=>`<label class="card"><span class="inline"><input type="radio" name="advice" value="${i}">
     <b>${e(providers[r.provider])} · ${e(r.model)}</b></span><span class="note">${e(r.reasons.join(' · '))}</span></label>`).join('')
  dialog(title, intro+`<label>배정 우선순위<select id="advice-priority">
    <option value="balanced">역할과 지원 기능 균형</option>
    <option value="completion">기록된 완료 비율 높은 순</option>
    <option value="time">기록된 평균 소요 시간 짧은 순</option>
    <option value="load">진행 중인 제공자 작업 적은 순</option>
    <option value="local">로컬 대안만 비교</option>
    <option value="usage">기록된 누적 토큰 적은 순</option>
    ${options.costPlan?'<option value="cost">직접 입력한 요율로 예상액 낮은 순</option>':''}
    </select></label>
    <p class="note">값이 없거나 단가가 서로 다르면 해당 기준을 적용하지 않고 뒤에 표시합니다. 동점은 역할 적합성 순입니다.</p>
    <p class="ask">선택하면 초안의 수신자가 바뀝니다. 실행 전 파일과 전송 범위${options.costPlan?' 및 비용 계획':''}를 다시 확인하세요.</p>
    <div id="advice-results">${choices()}${providerNotices(rows)}</div>`, '선택한 모델로 변경',()=>{
    const selected=modal.querySelector('input[name="advice"]:checked')
    const item=selected&&rows[Number(selected.value)]
    if(!item)throw Error('변경할 모델을 선택하세요.')
    apply({provider:item.provider,model:item.model})
    modal.close()
  })
  modal.querySelector('#advice-priority').onchange=event=>{
    rows=rankModels({...options,priority:event.target.value})
    modal.querySelector('#advice-results').innerHTML=rows.length?choices()+providerNotices(rows):'<p>요구 조건을 유지할 로컬 대안이 없습니다.</p>'
  }
}

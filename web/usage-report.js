import {clock, compact, count, e, names, opt, providers} from './ui.js'
import {callLabel,callActivity,activitySummary} from './usage-activity.js'
import {mayRerun,needsRulePlan} from './canvas-reply.js'

const hour = 3600000
const periods = [[3,'3시간'],[24,'24시간'],[168,'7일'],[840,'35일'],[0,'전체']]
const label = (map,k) => Object.hasOwn(map,k) ? map[k] : k
const who = r => label(providers,r.provider)+' · '+(r.model||'모델 미보고')
const usd = v => v == null ? '미확인' : '$'+v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:9})
const fmt = n => n == null ? '—' : n>=1000000 ? +(n/1000000).toFixed(1)+'M' : n>=1000 ? +(n/1000).toFixed(1)+'K' : String(n)
const pct = (v,n) => !n ? '—' : Math.floor(1000*v/n)/10+'%'
const roleLabel = id => label(names,id)||'전체'
const reportAt = row => row.observed??row.at
const reached = row => row?.limited || row?.limits?.some(q=>q.reached||q.percent>=100)
const slot = row => row.runId+'#'+row.number
const anthropic = provider => provider==='claude'||provider==='anthropic-api'
// Claude reports uncached input, cache reads and cache creation in distinct
// counters. Some builds omitted the basis if the only cache field was a write.
const separateCache = row => anthropic(row.provider) && (row.cacheBasis==='separate-field'||
  (!row.old&&row.cacheBasis==null&&row.cached==null&&row.written!=null))
export function inputCount(row){
  if(row.input==null)return undefined
  return separateCache(row)?row.input+(row.cached??0)+(row.written??0):row.input
}
export const tokenCount = row => row.input==null||row.output==null ? undefined : inputCount(row)+row.output
// A partial Claude report contributes the tokens it did report, but cannot
// establish a denominator for a hit rate when one cache counter is missing.
export function cacheInput(row){
  if(row.cached==null||row.input==null)return undefined
  if(row.cacheBasis==='input-detail'&&row.cached<=row.input)return row.input
  if(separateCache(row)&&row.written!=null)return inputCount(row)
}
const day = at => {
  const d=new Date(at)
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')
}
const group = (rows,key) => {
  const result=new Map()
  for(const row of rows){
    const name=key(row)
    if(!result.has(name))result.set(name,[])
    result.get(name).push(row)
  }
  return result
}

// Normalize each call before combining providers. Cache columns are a
// breakdown, never a second addition to the normalized input total.
export function rollup(rows){
  const results={calls:0,known:0,cachedKnown:0,writtenKnown:0,input:0,output:0,cached:0,written:0,
    reported:0,reportedCalls:0,estimated:0,pricedCalls:0,reserved:0,heldCalls:0,legacy:0,pending:0}
  const seen=new Set()
  for(const row of rows){
    if(row.state==='unsent'||seen.has(slot(row)))continue
    seen.add(slot(row))
    results.calls++
    if(row.old)results.legacy++
    if(row.state==='pending')results.pending++
    const input=inputCount(row)
    if(input!=null&&row.output!=null){results.known++;results.input+=input;results.output+=row.output}
    if(row.cached!=null){results.cachedKnown++;results.cached+=row.cached}
    if(row.written!=null){results.writtenKnown++;results.written+=row.written}
    if(row.reportedUSD!=null){results.reportedCalls++;results.reported+=row.reportedUSD}
    if(row.estimate!=null){results.pricedCalls++;results.estimated+=row.estimate}
    if(row.held!=null){results.heldCalls++;results.reserved+=row.held}
  }
  return results
}

export function selectRows(report,id,{scope='run',hours=0,model='',role=''}={}){
  const byId=new Map(report.runs.map(r=>[r.id,r]))
  if(!byId.has(id))return []
  const ids=new Set([id])
  if(scope==='family'){
    const children=group(report.runs,r=>r.parent)
    let cur=byId.get(id)
    while(byId.has(cur.parent)&&!ids.has(cur.parent)){cur=byId.get(cur.parent);ids.add(cur.id)}
    for(const key of ids)for(const child of children.get(key)??[])ids.add(child.id)
  }
  const from=hours ? report.asOf-hours*hour : 0
  const rows=[]
  for(const run of report.runs){
    if(scope!=='project'&&!ids.has(run.id))continue
    for(const r of run.rows)if(r.at>=from&&r.at<=report.asOf&&(!role||role===r.role)&&(!model||who(r)===model))
      rows.push({...r,runId:run.id})
  }
  return rows.sort((a,b)=>b.at-a.at||b.number-a.number)
}

export function usageBadge(run,roleId,live){
  if(!run)return ''
  const a=run.team?.roles?.[roleId]
  const stats=live?.runId===run.id?live.budget:null
  const m=a&&stats?.meters?.[roleId]
  const total=m?.attemptUsage??a?.attemptUsage
  const u=a?.usage??(!run.team?run.usage:null)
  const team=stats?.usage??run.team?.usage
  const provider=a?.provider??run.route?.provider??run.input?.provider
  // Role replies carry raw provider counters. The team total has no
  // per-provider attribution, so never add its mixed cache counter.
  const row=u?{provider,input:u.input_tokens,cached:u.cached_input_tokens,written:u.cache_write_tokens,
    cacheBasis:u.cacheBasis??(anthropic(provider)?'separate-field':undefined)}:
    {provider,input:m?.input,cached:m?.cached,written:m?.written,cacheBasis:m?.cacheBasis}
  const input=inputCount(row)
  const output=u?u.output_tokens:m?.output
  const chosen=a||!run.team
  const amount=chosen ? input!=null&&output!=null?input+output:null : team?.input+team?.output
  const limited=reached(m)||/(?:_RATE_LIMIT|DIRECT_LIMIT)$/.test(a?.reason||run.reason||'')
  const note=limited?'한도 확인':a?.sourceAttempt?'이전 결과 재사용':
    total?.reserved&&!total.sent?'전송 전 예약':total?.unsent&&!total.sent?'미전송':
    total?.sent>1?'회차 누계 '+(total.input_tokens==null?'미보고':fmt(total.input_tokens+total.output_tokens)+' 토큰')+(total.unknown?' · 일부 미보고':''):
    m?.context&&input!=null&&(!anthropic(provider)||cacheInput(row)!=null)?'입력 '+pct(input,m.context):stats?.reason?'배정 보류':
    (amount==null||!Number.isFinite(amount)||(!chosen&&!amount&&team?.unknown))?'토큰 미보고':
      (chosen?'이번 호출 ':'팀 ')+fmt(amount)+' 토큰'
  return '<span class="um-badge'+(limited?' ask':'')+'">'+e(note)+'</span>'
}

const storageKey='daydream-usage-notices-v1'
function reminders(){
  try{
    const items=JSON.parse(sessionStorage.getItem(storageKey)||'[]')
    return Array.isArray(items)?items.filter(Number.isSafeInteger).slice(-32):[]
  }catch{return []}
}
function saveReminders(items){
  try{sessionStorage.setItem(storageKey,JSON.stringify(items));return true}catch{return false}
}
// No background calls, credentials, run IDs or user messages in browser storage.
export function installUsageReminders(toast){
  function tick(){
    const items=reminders(),now=Date.now()
    if(items.some(t=>t<=now)&&saveReminders(items.filter(t=>t>now))){
      toast('사용량을 확인할 시각입니다. 한도와 실행 계획을 확인한 뒤 직접 재개하세요.')
    }
  }
  const timer=setInterval(tick,15000)
  document.addEventListener('visibilitychange',tick)
  tick()
  return ()=>{clearInterval(timer);document.removeEventListener('visibilitychange',tick)}
}

function stat(label,value,note=''){
  return '<div><small>'+e(label)+'</small><strong>'+e(value)+'</strong><small>'+e(note)+'</small></div>'
}
function selectedCall(r,id,all){
  const a=r.team?.roles?.[id]
  const rows=all.filter(m=>m.runId===r.id&&(!a||m.role===id&&m.kind==='role'))
  const last=rows.find(m=>m.kind==='role'&&(!a||m.attempt===a.attemptId))
  const c=rollup(rows)
  const budget=r.team?.costLedger??r.costLedger
  const title=a?roleLabel(id):r.team?'현재 실행':'단일 실행'
  const parts=[]
  parts.push('<div class="um-row"><b>'+e(title)+'</b><small>'+compact(r.id)+'</small></div>')
  if(a?.sourceAttempt)parts.push('<p>이전 결과 재사용 · 새 호출에서 제외</p>')
  if(a?.attemptUsage){
    const u=a.attemptUsage
    parts.push('<div class="um-row"><span>선택 회차 · 전송 '+u.sent+'건</span><b>'+
      (u.input_tokens!=null?count(u.input_tokens+u.output_tokens)+' 토큰':'미보고')+'</b></div>'+
      '<small>응답 대기 '+u.pending+' · 미보고 '+u.unknown+' · 예약 '+u.reserved+' · 미전송 '+u.unsent+' · 별도 자문 제외</small>')
  }
  if(last&&(!r.team||a)){
    parts.push('<small>'+e(who(last))+' · '+clock(last.at)+'</small>')
    if(last.context){
      const used=inputCount(last)
      const known=anthropic(last.provider)?cacheInput(last)!=null:
        (!last.cached||last.cacheBasis==='input-detail')&&!last.written
      parts.push('<div class="um-row"><span>최근 입력 / 문맥 기준</span><b>'+count(used)+' / '+count(last.context)+'</b></div>')
      if(used!=null&&known){
        parts.push('<progress max="'+last.context+'" value="'+Math.min(used,last.context)+'"></progress>')
        const room=Math.max(0,last.context-used-(last.outputLimit??last.output??0))
        parts.push('<small>입력 비율 '+pct(used,last.context)+' · '+(last.outputLimit!=null?'출력 상한':'보고된 출력')+
          ' 반영 후 약 '+count(room)+'토큰 여유</small>')
      }
      if(used!=null&&!known)parts.push('<small>캐시가 입력에 포함된 범위가 불확실해 문맥 여유를 계산하지 않습니다.</small>')
      if(last.promptBytes!=null)parts.push('<small>전송 자료 '+count(last.promptBytes)+'바이트 · 출력 상한 '+count(last.outputLimit)+'토큰</small>')
      parts.push('<small>마지막 요청 기준 추정입니다. 누적 대화·숨은 입력·캐시 구성에 따라 실제 여유가 달라집니다.</small>')
    }else parts.push('<small>문맥 크기 미보고 · 토큰 누계로 남은 문맥을 계산하지 않습니다.</small>')
  }else if(r.team&&!a)parts.push('<small>에이전트 노드를 선택하면 역할별 문맥과 호출 기록을 봅니다.</small>')
  parts.push('<div class="um-row"><span>이번 실행'+(a?' · 선택 역할':'')+'</span><strong>'+count(c.calls)+'건 · '+(c.known?count(c.input+c.output)+'토큰':'미보고')+'</strong></div>')
  if(budget){
    parts.push('<div class="um-row"><span>실행 전체 예상 / 한도</span><span>'+usd(budget.spent/1e9)+' / '+usd(budget.limit/1e9)+'</span></div>'+
      '<progress max="'+budget.limit+'" value="'+Math.min(budget.spent+budget.reserved,budget.limit)+'"></progress>'+
      '<small>예약 '+usd(budget.reserved/1e9)+' · 추가 예약 가능 '+usd(Math.max(0,budget.limit-budget.spent-budget.reserved)/1e9)+'</small>')
  }
  return '<section class="um-highlight">'+parts.join('')+'</section>'
}

function periodTable(rows,now){
  const spans=periods.slice(0,-1)
  const summary=(items)=>spans.map(([duration])=>{
    const r=rollup(items.filter(row=>row.at>=now-duration*hour&&row.at<=now))
    return '<td title="사용량 보고 '+r.known+' / '+r.calls+'건">'+(r.known?fmt(r.input+r.output)+(r.known<r.calls?' +':''):'—')+'</td>'
  }).join('')
  return '<details><summary>기간별 비교 · 모델별 입력 + 출력</summary>'+
    '<small>같은 범위·모델·역할에서 조회 기간만 바꿔 비교합니다. + 표시는 일부 사용량이 미확인인 경우입니다.</small>'+
    '<div class="um-scroll"><table><thead><tr><th scope="col">모델</th>'+
    spans.map(([,label])=>'<th scope="col">'+label+'</th>').join('')+'</tr></thead><tbody>'+
    [...group(rows,who)].map(([model,items])=>'<tr><th scope="row">'+e(model)+'</th>'+summary(items)+'</tr>').join('')+
    '<tr><th scope="row">합계</th>'+summary(rows)+'</tr></tbody></table></div></details>'
}
function breakdown(rows,series,asOf){
  const t=rollup(rows)
  const matrix=[...group(rows,who)].map(([label,list])=>({label,total:rollup(list)}))
    .sort((a,b)=>b.total.input+b.total.output-a.total.input-a.total.output)
  return '<div class="um-grid">'+
    stat('입력 + 출력',t.known?count(t.input+t.output):'미보고',t.known+' / '+t.calls+'건 보고')+
    stat('캐시 읽기',t.cachedKnown?count(t.cached):'미보고',t.cachedKnown+' / '+t.calls+'건 보고')+
    stat('연결 도구 보고액',usd(t.reportedCalls?t.reported:null),t.reportedCalls+'건 · 청구액과 다를 수 있음')+
    stat('입력한 단가 추정',usd(t.pricedCalls?t.estimated/1e9:null),'요율 적용 '+t.pricedCalls+' / '+t.calls+'건')+'</div>'+
    (t.heldCalls?'<p class="ask">미정산 예약 '+usd(t.reserved/1e9)+' · '+t.heldCalls+'건</p>':'')+
    '<small>두 비용은 따로 비교하세요. Claude의 별도 캐시 읽기와 쓰기는 입력에 한 번씩 포함합니다. 입력과의 관계가 불분명한 캐시는 따로 표시합니다.</small>'+
    periodTable(series,asOf)+'<h3>모델별 사용량</h3>'+
    matrix.map(({label,total:x})=>'<details><summary>'+e(label)+' · '+x.calls+'건 · '+(x.known?fmt(x.input+x.output):'미보고')+'</summary>'+
      '<div>입력 '+count(x.known?x.input:null)+' · 출력 '+count(x.known?x.output:null)+'</div>'+
      '<div>캐시 읽기 '+count(x.cachedKnown?x.cached:null)+' · 쓰기 '+count(x.writtenKnown?x.written:null)+'</div>'+
      '<div>도구 보고 '+usd(x.reportedCalls?x.reported:null)+' · 단가 추정 '+usd(x.pricedCalls?x.estimated/1e9:null)+'</div>'+
      '<small>사용량 미보고 '+(x.calls-x.known)+'건 · 캐시 읽기 미보고 '+(x.calls-x.cachedKnown)+'건 · 요율 적용 '+x.pricedCalls+'건</small></details>').join('')+
    '<small>전송 전 예약과 미전송 기록은 호출 수에서 제외합니다. 응답이 유실되거나 사용량이 미보고된 전송도 비용이 발생할 수 있습니다.</small>'
}
function quotaCards(rows,run){
  const set=new Set(reminders())
  const now=Date.now()
  const all=[...group(rows,who)].map(([name,items])=>{
    const r=items.find(row=>row.limits?.length||row.limited)
    if(!r)return '<div class="um-row"><span>'+e(name)+'</span><small>한도 미보고</small></div>'
    const limited=reached(r)
    const action=limited&&r.runId===run.id&&run.input?.graph&&run.team?.roles?.[r.role]?.attemptId===r.attempt
    return '<article><b>'+e(name)+'</b><small>최근 한도 정보 · '+clock(reportAt(r))+'</small>'+
      (limited?'<div class="ask">마지막 관측 시 한도 도달</div>':'')+
      (r.limits??[]).map(q=>{
        const reset=q.reset,time=reset?clock(reset):'미보고'
        const button=reset>now?'<button class="tiny" data-um-remind="'+reset+'">'+(set.has(reset)?'알림 해제':'확인 알림')+'</button>':''
        const window=q.window?(q.window%60?q.window+'분':(q.window/60)+'시간'):'한도'
        const span=q.window*60000
        const elapsed=reset&&span&&!q.retry&&reset>=now&&reset-span<=now
          ?Math.round(100*(now-reset+span)/span):null
        return '<div class="um-row"><span>'+window+' · '+(q.percent!=null?Number(q.percent.toFixed(1))+'% 사용':'사용률 미보고')+'</span>'+button+'</div>'+
          (q.percent==null?'':'<progress aria-label="한도 사용률" max="100" value="'+q.percent+'"></progress>')+
          (elapsed==null?'':'<small>기간 경과 '+elapsed+'%</small><progress aria-label="기간 경과율" max="100" value="'+elapsed+'"></progress>')+
          '<small>'+(q.retry?'재시도 참고 시각 ':'초기화 예정 ')+time+(reset<=now?' · 관측 시각 경과, 다시 확인하세요.':'')+'</small>'
      }).join('')+
      (limited&&!r.limits?.length?'<small>초기화 시각 미보고</small>':'')+
      '<button class="tiny" data-um-jump="'+e(slot(r))+'">관련 실행 열기</button>'+
      (action&&(mayRerun(run)||needsRulePlan(run))?' <button class="tiny" data-um-retry="'+e(slot(r))+'">'+
        (needsRulePlan(run)?'공통 지시 유지 · 부분 재실행':'모델 변경·재실행 검토')+'</button>':'')+'</article>'
  })
  return '<p>선택 범위에서 공식 연결이 보낸 최신 수치입니다. 현재 로그인 계정과 다를 수 있습니다.</p>'+
    all.join('')+'<small>알림은 이 탭을 열어 둔 동안 표시합니다. 자동 재호출이나 계정 변경은 하지 않습니다.</small>'
}

export function heatBuckets(rows,now){
  const days=new Map()
  const d=new Date(now)
  d.setHours(12,0,0,0)
  d.setDate(d.getDate()-34)
  for(let i=0;i<35;i++){
    days.set(day(d),Array(24).fill(null))
    d.setDate(d.getDate()+1)
  }
  for(const r of rows){
    const bucket=days.get(day(r.at)),h=new Date(r.at).getHours()
    const tokens=tokenCount(r)
    if(bucket&&tokens!=null)bucket[h]=(bucket[h]??0)+tokens
  }
  return days
}
function heat(rows,now,date){
  const days=heatBuckets(rows,now)
  const max=Math.max(1,...[...days.values()].flat())
  let cells=''
  for(const [d,values] of days){
    cells+='<button data-um-day="'+d+'" aria-label="'+d+'" aria-pressed="'+(date===d)+'">'+values.map((v,i)=>
      '<i title="'+d+' '+i+'시 · '+(v==null?'기록 없음':count(v)+'토큰')+'" class="um-h'+(v==null?0:1+Math.floor(4*Math.sqrt(v/max)))+'"></i>').join('')+'</button>'
  }
  const same=rows.filter(r=>day(r.at)===date)
  const t=rollup(same)
  return '<h3>최근 35일 · 현지 시간</h3><small>선택 기간 내 입력과 출력의 합계입니다. 밝을수록 사용량이 많습니다. 날짜를 눌러 상세 기록을 확인하세요.</small>'+
    '<div class="um-map"><div><small>00</small><small>06</small><small>12</small><small>18</small><small>23</small></div>'+cells+'</div>'+
    '<div class="um-row"><small>'+days.keys().next().value+'</small><small>'+day(now)+'</small></div>'+
    '<b>'+date+' · '+t.calls+'건 · '+(t.known?count(t.input+t.output)+'토큰':'토큰 미보고')+'</b>'+history(same,12)
}
function history(rows,cap){
  return '<p class="um-note">'+e(activitySummary(callActivity(rows)))+'</p>'+
    rows.slice(0,cap).map(r=>'<button class="um-call" data-um-jump="'+e(slot(r))+'"><b>'+e(roleLabel(r.role))+
    ' · '+e(callLabel(r))+' · '+e(who(r))+'</b><small>'+clock(r.at)+' · '+compact(r.runId)+' · #'+r.number+
    (r.old?' · 이전 기록':'')+'</small><span>'+(
      r.state==='pending'?'진행 중':tokenCount(r)!=null?'입력 '+count(inputCount(r))+' · 출력 '+count(r.output):'토큰 미보고')+
    (reached(r)?' · 한도 확인':'')+(r.estimate!=null?' · 추정 '+usd(r.estimate/1e9):'')+'</span>'+
    '<small>캐시 읽기 '+(r.cached==null?'미보고':count(r.cached))+' · 쓰기 '+(r.written==null?'미보고':count(r.written))+
      (separateCache(r)?' · 입력에 합산':r.cacheBasis==='input-detail'?' · 입력 내역에 포함':r.cached!=null?' · 입력 포함 여부 미확인':'')+'</small></button>').join('')+
    (cap<rows.length?'<small>최근 '+cap+'건 표시</small>':'')
}

const tabs=[['models','사용량'],['quota','한도'],['heat','시간대'],['calls','호출 이력']]
const scopes=[['run','현재 실행'],['family','원본과 재실행'],['project','같은 폴더 전체']]
const options=(pairs,value)=>pairs.map(([k,t])=>opt(String(k),t,String(value))).join('')
export function mountUsage(root,ctx){
  let closed=false,serial=0,loading=false
  let anchor='',selected='',report,source=[],tab='models',date=day(Date.now()),cap=30
  let updated='',queued
  const filter={scope:'run',role:'',hours:0,model:''}
  const shell=document.createElement('section')
  root.replaceChildren(shell)
  shell.className='um-panel'
  shell.innerHTML='<div class="um-row"><h3>문맥과 사용량</h3><button type="button" class="tiny" data-um-refresh>새로고침</button></div>'+
    '<button type="button" class="tiny ud-expand" data-usage-dashboard="role">사용량 대시보드 열기 ↗</button>'+
    '<p class="um-message" role="status"></p><div data-um-content hidden><div data-um-selected></div>'+
    '<div class="um-filters"><label>집계 범위<select data-um-field="scope">'+options(scopes,filter.scope)+'</select></label>'+
    '<label>조회 기간<select data-um-field="hours">'+options(periods,filter.hours)+'</select></label>'+
    '<label>AI와 모델<select data-um-field="model"></select></label><label>역할<select data-um-field="role"></select></label></div>'+
    '<div class="um-tabs">'+tabs.map(([k,v])=>'<button data-um-tab="'+k+'">'+v+'</button>').join('')+'</div>'+
    '<div class="um-output"></div><p class="um-note"></p></div>'
  const $=query=>shell.querySelector(query)
  const message=$('.um-message'),output=$('.um-output'),content=$('[data-um-content]'),header=$('[data-um-selected]')
  const update=(el,markup)=>{if(el.innerHTML!==markup)el.innerHTML=markup}
  const run=()=> {
    const now=ctx.current()
    const dir=ctx.dir()
    const eligible=r=>r&&!r.collected&&r.sessionState!=='deleted'&&(!dir||r.input.dir.toLowerCase()===dir.toLowerCase())
    return eligible(now)?now:ctx.runs().find(eligible)
  }
  function controls(){
    for(const field of ['role','model']){
      const choices=[...new Set(source.map(r=>field==='role'?r.role:who(r)))]
      if(selected&&!choices.includes(selected)&&field==='role')choices.unshift(selected)
      if(!choices.includes(filter[field]))filter[field]=''
      const select=$('[data-um-field="'+field+'"]')
      const values=[['','전체'],...choices.sort().map(k=>[k,field==='role'?roleLabel(k):k])]
      const mark=JSON.stringify(values)
      if(mark!==select.dataset.choices){select.innerHTML=options(values,filter[field]);select.dataset.choices=mark}
      select.value=filter[field]
    }
  }
  function draw(){
    const r=run()
    if(!r||!report||r.id!==anchor||closed)return
    content.hidden=false
    controls()
    const rows=selectRows(report,r.id,filter)
    update(header,selectedCall(r,selected,source))
    const parts=rows.length===0?'<p>이 범위에는 집계할 호출이 없습니다.</p>':
      tab==='models'?breakdown(rows,selectRows(report,r.id,{...filter,hours:0}),report.asOf):tab==='quota'?quotaCards(rows,r):
      tab==='heat'?heat(rows,report.asOf,date):history(rows,cap)+
        (rows.length>cap?'<button class="tiny" data-um-more>30건 더 보기</button>':'')
    const active=output.contains(document.activeElement)?document.activeElement:null
    const prev=[...output.querySelectorAll('details')].filter(d=>d.open).map(d=>d.querySelector('summary').textContent)
    const focus=active?.dataset.umDay||active?.dataset.umJump
    if(output.dataset.tab!==tab){output.innerHTML=parts;output.dataset.tab=tab}
    else if(output.lastMarkup!==parts){
      output.innerHTML=parts
      for(const d of output.querySelectorAll('details'))if(prev.includes(d.querySelector('summary').textContent))d.open=true
      if(focus)Array.from(output.querySelectorAll('button')).find(b=>b.dataset.umDay===focus||b.dataset.umJump===focus)?.focus({preventScroll:true})
    }
    output.lastMarkup=parts
    for(const button of shell.querySelectorAll('[data-um-tab]'))button.setAttribute('aria-pressed',String(button.dataset.umTab===tab))
    const legacy=rows.some(row=>row.old)
    const incomplete=report.runs.some(run=>run.missing)
    $('.um-note').textContent='마지막 조회 '+clock(report.asOf)+' · 실행과 자문 기록 기준. 재사용한 결과는 원래 호출에서 한 번만 합산합니다.'+
      (legacy?' 이전 기록은 시도별 요약으로 일부 캐시와 추가 호출이 빠질 수 있습니다.':'')+
      (incomplete?' 이 폴더의 일부 실행은 호출별 기록이 불완전합니다.':'')
  }
  async function refresh(force=false){
    if(closed)return
    const r=run(),role=r?.team?.roles?.[ctx.role()]?ctx.role():''
    if(!r){
      anchor='';report=undefined;source=[];serial++;loading=false
      content.hidden=true;message.textContent='선택한 폴더에서 첫 실행을 시작하면 사용량을 볼 수 있습니다.'
      return
    }
    const changed=r.id!==anchor
    if(changed){
      anchor=r.id;report=undefined;source=[];content.hidden=true
      filter.model='';filter.role=role;cap=30
    }
    if(role!==selected){selected=role;filter.role=role;cap=30;draw()}
    if(!changed&&(!force||loading)){
      if(updated!==r.stateVersion&&!queued)queued=setTimeout(()=>{queued=null;void refresh(true)},900)
      return
    }
    updated=r.stateVersion
    const current=++serial
    loading=true
    if(!report)message.textContent='실행별 사용량을 읽고 있습니다.'
    try{
      const next=await ctx.get('/runs/'+r.id+'/usage')
      if(closed||current!==serial||run()?.id!==r.id)return
      report=next
      source=selectRows(report,r.id,{scope:'project'})
      message.textContent=''
      if(!heatBuckets([],report.asOf).has(date))date=day(report.asOf)
      draw()
    }catch{
      if(!closed&&current===serial)message.textContent='사용량 조회 실패 · '+(report?'이전 기록을 표시합니다.':'잠시 후 다시 시도하세요.')
    }finally{if(current===serial)loading=false}
  }
  shell.onchange=event=>{
    const key=event.target.dataset.umField
    if(!Object.hasOwn(filter,key))return
    filter[key]=key==='hours'?Number(event.target.value):event.target.value
    cap=30
    draw()
  }
  shell.onclick=async event=>{
    const button=event.target.closest('button')
    if(!button||closed)return
    const d=button.dataset
    if(d.umRefresh!==undefined)return refresh(true)
    if(d.umTab)tab=d.umTab
    if(d.umMore!==undefined)cap+=30
    if(d.umDay)date=d.umDay
    if(d.umRemind){
      const time=Number(d.umRemind)
      if(!(time>Date.now())||!source.some(r=>r.limits?.some(q=>q.reset===time)))return draw()
      const items=new Set(reminders())
      if(items.has(time))items.delete(time)
      else if(items.size<32)items.add(time)
      else return ctx.toast('이 탭에서 설정할 수 있는 알림은 32건까지입니다.')
      if(!saveReminders([...items]))return ctx.toast('이 탭에 알림을 저장할 수 없습니다.')
      ctx.toast(items.has(time)?'이 탭에서 사용량 확인 알림을 예약했습니다.':'알림을 해제했습니다.')
    }
    if(d.umJump||d.umRetry){
      const row=source.find(row=>slot(row)===(d.umJump??d.umRetry))
      if(!row)return
      button.disabled=true
      try{
        if(d.umRetry)await ctx.rerun(row.runId,row.role)
        else {
          const run=ctx.runs().find(r=>r.id===row.runId)
          const previous=run?.team?.attempts?.some(a=>a.id===row.role&&a.attemptId===row.attempt)
          await ctx.jump(row.runId,row.role==='single'?undefined:row.role,previous?row.attempt:undefined)
        }
      }catch{ctx.toast('해당 실행이나 역할을 열 수 없습니다. 새로고침 후 다시 확인하세요.')}
      finally{button.disabled=false}
    }else draw()
  }
  const timer=setInterval(()=>{
    if(!document.hidden&&!closed&&!shell.hidden&&shell.isConnected&&ctx.available?.()!==false){
      const working=ctx.runs().some(r=>r.input.dir===ctx.dir()&&['running','queued','preparing'].includes(r.state))
      if(working||!report||tab==='quota')void refresh(true)
    }
  },10000)
  void refresh(true)
  const close=()=>{closed=true;serial++;clearTimeout(queued);clearInterval(timer);shell.remove()}
  close.sync=()=>void refresh()
  return close
}

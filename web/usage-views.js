import {e,icon,count,roleName,compact} from './ui.js'
import {callLabel,callActivity,activitySummary} from './usage-activity.js'
import {pacePlots} from './usage-pace.js'
import {providerName,providerColor,availableProviders,HOUR,metrics,stats,short,percent,money,format,observationTime,quotaReading,
  pad,dayKey,daysEnding,timeLabel,groupBy,latestLimit,buckets,rowValue,intensity,byMetric,modelId,keyOf,within,range} from './usage-math.js'

const dot=p=>`<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><circle cx="5" cy="5" r="4.5" fill="${providerColor(p)}"/></svg>`
const provider=p=>`<span class="ud-provider">${dot(p)}${e(providerName(p))}</span>`
const tile=(label,num,note='')=>`<div><small>${label}</small><strong>${num}</strong><small>${note}</small></div>`
const fillBar=(n,color='var(--ud-accent)')=>`<svg class="ud-bar" height="5" width="100%" viewBox="0 0 100 5" preserveAspectRatio="none" aria-hidden="true"><rect width="100" height="5" fill="var(--ud-track)"/><rect width="${Math.max(0,Math.min(100,n||0))}" height="5" fill="${color}"/></svg>`
const missing='미보고'
const localText=(ko,en)=>globalThis.document?.documentElement?.lang==='en'?en:ko

// Resource readings are PC-wide. Token scope and account windows do not apply.
export function resourceView({settings,metrics:m,active,waiting,engine,quarantined}){
  const p=settings.limits,agents=active.filter(t=>t.kind==='agent')
  const modes={save:'절전',balanced:'균형',fast:'성능',custom:'직접 지정'}
  const number=n=>Number.isSafeInteger(n)&&n>=0?n.toLocaleString('ko-KR'):'—'
  const slots=(title,n,max,caption)=>tile(title,number(n)+' / '+number(max),caption+fillBar(n/max*100,n>=max?'var(--ask)':undefined))
  const meter=(title,value,unit,limit,minimum=false)=>{
    const read=n=>number(n)+(Number.isSafeInteger(n)?unit:'')
    const alert=limit&&Number.isSafeInteger(value)&&(minimum?value<limit:value>=limit)
    const note=limit?'재개 조건 '+(minimum?'≥ ':'< ')+read(limit):'별도 제한 없음'
    return `<article><small>${title}</small><strong class="${alert?'ask':''}">${read(value)}</strong><small>${note}</small></article>`
  }
  const tasks=(rows,heading)=>`<section class="ud-box"><div class="ud-pair"><h3>${heading} · ${number(rows.length)}</h3></div>${rows.length?
    `<div class="ud-scroll"><table class="ud-plan-table"><thead><tr><th>역할 / 작업</th><th>실행</th><th>연결</th><th>모델</th><th>상태 · 재개 조건</th></tr></thead>
    <tbody>${rows.map(t=>`<tr><th scope="row">${e(roleName(t.role))} <small>· ${t.kind==='check'?'검사':t.kind==='session'?'CLI':'에이전트'}</small></th>
      <td>${e(t.run)}</td><td>${e(providerName(t.provider))}</td><td>${e(t.model||'—')}</td><td>${e(t.condition)}</td></tr>`).join('')}</tbody></table></div>`:
    '<small>해당 작업이 없습니다.</small>'}</section>`
  return `<div class="ud-pair"><h3>PC 전체 · ${Object.hasOwn(modes,settings.mode)?modes[settings.mode]:'—'}</h3><small>설정 변경은 네이티브 앱에서 Alt+7</small></div>
    ${engine==='M9'||engine==='M8'||engine==='M7'?'<p class="ask">'+engine+' · Rust '+(engine==='M9'?'실제':'격리')+' 프로젝트 · '+(quarantined?'종료 미확인, 쓰기 잠금':'승인 후 백업 및 적용 · 복구 및 Undo 지원')+'</p>':''}
    ${engine==='M6'?'<p class="ask">M6 · Rust 격리 실행 · 원본 적용 잠금'+(quarantined?' · 종료 확인 불가, 신규 작업 차단':'')+'</p>':''}
    <section class="ud-tiles">
      ${slots('실행',new Set(agents.map(t=>t.run)).size,p.runs,'에이전트 실행 기준')}
      ${slots('역할',agents.length,p.agents,'연결별 최대 '+number(p.provider))}
      ${slots('로컬 역할',agents.filter(t=>t.local).length,p.local,'로컬 모델')}
      ${slots('검사',active.filter(t=>t.kind==='check').length,p.checks,'동시 검사')}
      ${slots('CLI 세션',active.filter(t=>t.kind==='session').length,p.sessions,'현재 점유')}
      ${tile('대기',number(waiting.length),'시작 전 작업')}
    </section>
    <section class="ud-box"><div class="ud-predictions">
      ${meter('시스템 CPU',m.cpu,'%',p.cpu)}${meter('앱 CPU',m.appCpu,'%')}
      ${meter('가용 RAM',m.availableMiB,' MiB',p.memory,true)}${meter('앱 전용 메모리',m.appMiB,' MiB',p.private)}
      ${meter('CLI 전용 메모리',m.cliMiB,' MiB')}${meter('GPU 최고 엔진',m.gpu,'%',p.gpu)}
      ${meter('전용 VRAM 사용',m.vramMiB,' MiB')}${meter('여유 VRAM 추정',m.vramFreeMiB,' MiB',p.vram,true)}
    </div><p class="ud-hint">GPU 및 VRAM 조건은 로컬 작업에만 적용됩니다. 첫 측정과 읽을 수 없는 값은 — 로 표시됩니다.</p></section>
    ${tasks(waiting,'대기 중')}${tasks(active,'진행 중')}`
}
const callModel=r=>r.model||'기본 모델 · 이름 미보고'
const hint=(label)=>`<p class="ud-hint">${label}</p>`
function dailyBars(rows,asOf,key,days=7){
  const names=daysEnding(asOf,days)
  const m=buckets(rows,r=>dayKey(r.at),key)
  const max=Math.max(...names.map(d=>m.get(d)?.value||0),0)
  return `<div class="ud-daily">${names.map(d=>{
    const c=m.get(d),v=c?.value,h=max&&v?Math.max(1,v/max*86):0
    const value=c?format(v,key):'—'
    return `<button data-ud-day="${d}" title="${d} · ${metrics[key]} ${value} · ${c?.calls||0}건">
      <span>${value}</span><svg viewBox="0 0 30 88" preserveAspectRatio="none"><rect x="2" y="${88-h}" width="26" height="${h}" rx="2" fill="currentColor"/></svg>
      <small>${d.slice(5).replace('-','.')}</small></button>`
  }).join('')}</div>`
}
export function summary(rows){
  const s=stats(rows),n=groupBy(rows,r=>r.provider).size
  return `<div class="ud-tiles">
    ${tile('총 토큰',short(s.tokens),'입력 '+short(s.input)+' · 출력 '+short(s.output))}
    ${tile('캐시 적중률',percent(s.hit,1),s.attributed?count(s.attributed)+'건 산출 가능':'입력 포함 근거 없음')}
    ${tile('호출 기록',count(s.calls),count(s.known)+'건 토큰 보고')}
    ${tile('사용한 연결',count(n),count(groupBy(rows,modelId).size)+'개 모델 구분')}
    ${tile('비용 합계',money(s.cost),s.covered?
      localText('보고 ','Reported ')+money(s.reportedCalls?s.reported:null)+' · '+localText('추정 ','Estimated ')+money(s.priced?s.estimate:null)+
      '<br>'+localText('금액 확인 ','Coverage ')+percent(s.covered,s.calls):missing)}
    ${tile('예약·미정산',s.heldCalls?money(s.reserved/1e9):'—',s.heldCalls?count(s.heldCalls)+'건':'기록 없음')}
  </div><div class="ud-hint">${e(activitySummary(callActivity(rows)))}</div>`
}
const accountIds=['codex','claude','ollama']
const connectionLabels={offline:'연결 안 됨',unavailable:'조회 실패',login:'로그인 필요',
  empty:'사용 가능 모델 없음',setup:'폴더 확인 필요','no-report':'한도 미보고',pending:'조회 중'}
const connectionLabelsEn={offline:'Offline',unavailable:'Lookup failed',login:'Sign in required',
  empty:'No usable models',setup:'Check CLI setup','no-report':'Quota unavailable',pending:'Checking'}
export function accountCards(rows,s){
  const all=groupBy(rows,r=>r.provider),now=observationTime(s)
  const t=localText
  const cards=accountIds.map(p=>{
    const local=p==='ollama',a=s.connections?.[p],ok=a?.status==='connected'
    const old=ok&&(!Number.isSafeInteger(a.at)||now-a.at>HOUR)
    const label=old?t('재조회 필요','Refresh needed'):ok?local?t('로컬 연결','Local connection'):p==='codex'?t('ChatGPT 로그인','ChatGPT sign-in'):t('Claude 로그인','Claude sign-in'):
      t(connectionLabels,connectionLabelsEn)[a?.status||'pending']||t('조회 실패','Lookup failed')
    const data=all.get(p)??[],totals=stats(data)
    const source=local?t('Ollama 모델 목록','Ollama model list'):p==='codex'?t('Codex 계정 조회','Codex account'):'Claude Code /usage'
    const readAt=a?.at?(ok?t('확인 ','Observed '):t('조회 시도 ','Attempted '))+timeLabel(a.at):''
    const reuse=a?.cached?t('이전 조회 재사용','Cached result'):''
    const after=a?.refreshAt>now?t('다음 새 조회 ','Next fresh read ')+new Date(a.refreshAt).toLocaleTimeString('en-GB',{hour12:false}):''
    const color=providerColor(p)
    const rate=(mins,title)=>{
      const v=quotaReading(p,mins,data,s)
      const n=v.state==='current'?v.percent:undefined
      const reading=v.percent!=null?+v.percent.toFixed(1)+'%':v.reached?t('한도 도달','Limit reached'):'—'
      const origin=v.source==='run'?t('실행 기록','Run record'):t('이전 계정 조회','Past account read')
      const detail=v.state==='missing'?t('한도 미보고','Quota unavailable'):
        v.state==='expired'?t('초기화 지남','Window ended')+(v.reset?' · '+timeLabel(v.reset):''):
        v.state==='old'||v.state==='history'?
          (v.state==='old'?t('1시간 이전 · ','Over 1h old · '):'')+origin+' '+timeLabel(v.at)+' · '+reading:
          v.reset?'↻ '+timeLabel(v.reset):t('초기화 미보고','Reset unavailable')
      return `<div data-ud-limit="${mins}" data-reading="${v.state}"><span>${title}<strong>${v.state==='current'?reading:'—'}</strong></span>
        ${n!=null?fillBar(n,color):'<div class="ud-no-reading" aria-hidden="true"></div>'}<small>${e(detail)}</small></div>`
    }
    const note=old?t('이전 조회 결과입니다. 다시 조회하세요.','Refresh to update this reading.'):ok?p==='codex'?t('Codex 계정 누적 ','Codex lifetime ')+(a.lifetime!=null?count(a.lifetime)+t(' 토큰',' tokens'):t('미보고','unavailable')):
      t('전체 모델 기준','Across all models'):a?.status==='setup'?t('전용 빈 폴더를 확인하세요.','Check the dedicated empty folder.'):
      a?t('계정 사용량을 확인할 수 없습니다.','Account usage unavailable.'):t('공식 CLI에서 한도를 확인하고 있습니다.','Checking CLI quota.')
    const info=local?`<div class="ud-local-stats"><span>${t('전체 PC 기록','All PC records')} <strong>${totals.known?count(totals.tokens):'—'}</strong> ${t('토큰','tokens')}</span>
      <span>${totals.calls?count(totals.known)+' / '+count(totals.calls)+t('건 보고 · 입력 ',' reported · In ')+short(totals.input)+t(' · 출력 ',' · Out ')+short(totals.output):t('DayDream 기록 없음','No DayDream records')}</span></div>
      <small>${e([ok&&a.gemma,ok&&Number.isInteger(a.models)&&count(a.models)+t('개 모델',' models'),t('로컬 실행은 구독 한도 없음','No subscription quota for local runs')].filter(Boolean).join(' · '))}</small>`:
      `<div class="ud-allowance">${rate(300,t('5시간','5 hours'))}${rate(10080,t('주간','Weekly'))}</div><small>${e(note)}</small>`
    return `<article class="ud-account ud-box" data-ud-account="${p}" data-ud-state="${old?'old':e(a?.status||'pending')}">
      <div class="ud-pair"><button data-ud-filter="${p}" aria-pressed="${s.provider===p}" title="${t('이 연결로 필터링','Filter by provider')}">${provider(p)}</button>
      <small>${e(label)}</small></div>${info}
      <div class="ud-origin"><small>${e([source,readAt,reuse,after].filter(Boolean).join(' · '))}</small>
        <button type="button" data-ud-read="${p}" aria-label="${e(providerName(p)+t('만 다시 조회',' only · Refresh'))}" ${s.checking?'disabled':''}>${t('재조회','Refresh')}</button></div></article>`
  }).join('')
  return `<section class="ud-account-section">
    <div class="ud-pair"><h3>${t('계정 한도와 로컬 사용량','Account limits and local usage')}</h3><small>${t('전체 프로젝트 · 사용한 비율 · ↻ 초기화 시각 · PC 현지 시간','All projects · Used % · ↻ Reset in PC local time')}</small></div>
    <div class="ud-accounts">${cards}</div>
    <div class="ud-pair"><h3>DayDream 작업 기록</h3><small>최근 7일 · 선택한 범위</small></div>
  </section>`
}
function planRow(rows,p,now){
  const t=stats(rows)
  if(accountIds.includes(p)){
    const last=rows[0]
    return `<button class="ud-plan ud-record" data-ud-provider="${e(p)}" data-ud-filter="${e(p)}">
      <span>${provider(p)}<small>${last?timeLabel(last.at):'기록 없음'}</small></span>
      <span>${last?e(callModel(last)):'—'}<small>${last?count(t.calls)+'건':'최근 7일'}</small></span>
      <span>${t.known?count(t.tokens)+' 토큰':'—'}<small>${t.known?'입력 '+short(t.input)+' · 출력 '+short(t.output):'토큰 미보고'}</small></span></button>`
  }
  const rate=(name,mins)=>{
    const v=latestLimit(rows,mins,now)
    const val=v?.percent
    const label=v?.stale?'기한 경과':val!=null?+val.toFixed(1)+'%':v?.reached?'한도 도달':missing
    const title=v?'관측 '+timeLabel(v.at)+(v.reset?' · 초기화 '+timeLabel(v.reset):' · 초기화 미보고'):'한도 정보가 없습니다.'
    return `<span class="ud-rate" title="${e(title)}"><span><small>${name}</small>
      <b>${label}</b><small>${v?.reset&&!v.stale?'↻ '+timeLabel(v.reset):''}</small></span>
      ${fillBar(v?.stale?0:val,providerColor(p))}</span>`
  }
  return `<button class="ud-plan" data-ud-provider="${e(p)}" data-ud-filter="${e(p)}">
    <span>${provider(p)}<small>${count(t.calls)}건 · ${short(t.tokens)} 토큰</small></span>
    ${rate('5H',300)}${rate('7D',10080)}</button>`
}
// Local models and terminals may have no quota feed. In that case the axes
// explicitly describe the actual counts in DayDream, never an inferred quota.
function activity(rows,now,minutes){
  const start=now-minutes*60000,interval=minutes===300?15:240
  const calls=rows.filter(r=>r.at>=start&&r.at<=now)
  if(!calls.length)return ''
  const bins=Array.from({length:minutes/interval},()=>new Map())
  for(const r of calls){
    const bin=bins[Math.min(bins.length-1,Math.floor((r.at-start)/(interval*60000)))]
    bin.set(r.provider,(bin.get(r.provider)||0)+1)
  }
  const ids=[...groupBy(calls,r=>r.provider).keys()].sort()
  const peak=Math.max(...bins.map(bucket=>[...bucket.values()].reduce((a,b)=>a+b,0)))
  const bars=bins.map((bucket,i)=>{
    const at=start+i*interval*60000
    const tip=timeLabel(at)+' – '+timeLabel(at+interval*60000)+' · '+([...bucket].map(([id,v])=>providerName(id)+' '+count(v)+'건').join(' · ')||'기록 없음')
    let y=100
    const parts=ids.map(p=>{
      const h=(bucket.get(p)||0)/peak*100
      y-=h
      return h?`<rect x="0" y="${y}" height="${h}" width="10" fill="${providerColor(p)}"/>`:''
    }).join('')
    return `<button data-ud-slice="${at}" data-ud-end="${at+interval*60000}" data-ud-tip="${e(tip)}" aria-label="${e(tip)}" ${parts?'':'disabled'}>
      <svg width="100%" height="100%" viewBox="0 0 10 100" preserveAspectRatio="none">${parts}</svg></button>`
  }).join('')
  return `<section class="ud-activity ud-box"><div class="ud-pair"><h3>최근 ${minutes===300?'5시간':'7일'} · ${count(calls.length)}건</h3>
    <small>한도 미보고 · ${minutes===300?'15분':'4시간'}별 호출 수</small></div>
    <div class="ud-bars" aria-label="구간별 호출 수">${bars}</div>
    <div class="ud-pair"><small>${timeLabel(start)}</small><small>구간 최대 ${count(peak)}건</small><small>현재</small></div>
    <div class="ud-keys">${ids.map(provider).join('')}</div></section>`
}
function pace(rows,now,s){
  const recent=within(rows,range(now,168)),byProvider=groupBy(recent,r=>r.provider)
  const ids=[...byProvider.keys()]
  for(const p of ['codex','claude','ollama'])if(!ids.includes(p)&&!s.provider&&!s.model&&!s.role)ids.push(p)
  const t=stats(recent)
  const byModel=[...groupBy(recent,modelId)].map(([id,list])=>({id,list,stats:stats(list)}))
  const key=s.expense
  const sum=t[key]
  // Account-level observations never become fake model calls, and cannot
  // alter the local token, cost, heat map or run aggregates.
  const observations=[...(s.observations??[]),...Object.values(s.connections??{}).filter(a=>a.status==='connected')]
    .filter(a=>!s.provider||a.provider===s.provider)
  const samples=rows.concat(observations)
  return pacePlots(samples,observationTime(s),minutes=>activity(rows,now,minutes))+`<div class="ud-duo">
    <div class="ud-box"><div class="ud-pair"><h3>연결별 작업 기록</h3><small>최근 7일 · 마지막 사용 모델</small></div>
    <div class="ud-plans">${ids.map(p=>planRow(byProvider.get(p)||[],p,now)).join('')||hint('선택한 범위에 최근 호출이 없습니다.')}</div>
    ${hint('연결 이름을 누르면 그래프와 작업 기록이 함께 바뀝니다. 계정 조회는 호출 수에 포함되지 않습니다.')}</div>
    <div class="ud-box"><div class="ud-pair"><h3>최근 7일 사용량</h3>
      <div class="ud-segment">${['tokens','cost'].map(k=>`<button data-ud-expense="${k}" aria-pressed="${key===k}">${metrics[k]}</button>`).join('')}</div></div>
    <div class="ud-total"><strong>${format(sum,key)}</strong>
      <small>${count(key==='cost'?t.covered:t.known)} / ${count(t.calls)}건 보고</small></div>
    <div class="ud-spend"><div><h4>일별 추이 · 현지 날짜</h4>${dailyBars(rows,now,key)}</div>
    <div><h4>모델별 비중</h4>${byMetric(byModel,key,false).slice(0,5).map(x=>{
      const v=x.stats[key],p=x.list[0].provider
      return `<button data-ud-model="${e(x.id)}" class="ud-share" title="${e(providerName(p)+' · '+callModel(x.list[0]))}">
        <span>${dot(p)}<span>${e(callModel(x.list[0]))}</span><b>${format(v,key)}</b></span>${fillBar(sum?100*v/sum:0,providerColor(p))}</button>`
    }).join('')||hint('기록 없음')}</div></div></div></div>`
}

function heat(rows,now,s){
  const dates=daysEnding(now,35),metric=s.metric
  const m=buckets(rows,r=>dayKey(r.at)+'/'+new Date(r.at).getHours(),metric)
  let max=0
  for(const d of dates)for(let h=0;h<24;h++)max=Math.max(max,m.get(d+'/'+h)?.value||0)
  const selected=dates.includes(s.date)?s.date:dates[34]
  const onDay=rows.filter(r=>dayKey(r.at)===selected)
  const peak=Array.from({length:24},(_,h)=>[h,m.get(selected+'/'+h)?.value]).filter(x=>x[1]!=null).sort((a,b)=>b[1]-a[1])[0]
  const t=stats(onDay)
  const cells=dates.map((d,i)=>{
    const active=d===selected
    const top=`<button class="ud-day" data-ud-select-date="${d}" aria-pressed="${active}" aria-label="${d} 선택">${i%5===0||i===34?d.slice(5).replace('-','.'):''}</button>`
    return `<div class="ud-column ${active?'ud-picked':''}">${top}${Array.from({length:24},(_,h)=>{
      const id=d+'/'+h,c=m.get(id),v=c?.value
      const text=`${d} · ${pad(h)}시 · ${c?metrics[metric]+' '+format(v,metric)+' · '+count(c.calls)+'건'+(c.known<c.calls?' · 일부 미보고':''):'기록 없음'}`
      return `<button class="ud-cell" data-tone="${!c?'0':intensity(v,max)}" data-ud-cell="${id}" data-ud-tip="${text}" aria-label="${text}" tabindex="${active&&h===(s.hour??0)?0:-1}" aria-pressed="${active&&h===s.hour}"></button>`
    }).join('')}</div>`
  }).join('')
  const list=groupBy(rows,r=>r.provider)
  return `<section class="ud-box"><div class="ud-pair"><h3>시간대별 ${metrics[metric]}</h3>
    <div class="ud-legend">적음 ${['0','1','2','3','4','5','peak'].map(n=>`<i data-tone="${n}"></i>`).join('')} 최대 <i data-tone="unknown"></i> 미보고</div></div>
    <div class="ud-scroll"><div class="ud-heat"><div class="ud-axis"><span></span>${Array.from({length:24},(_,h)=>`<small>${h%6===0||h===23?pad(h)+':00':''}</small>`).join('')}</div>${cells}</div></div>
    <div class="ud-pair ud-day-summary"><button data-ud-select-date="${selected}">${selected} · 하루 전체</button>
    <span>${short(t.tokens)} 토큰　·　${count(t.calls)}건　·　${money(t.cost)}　·　최대 ${peak?pad(peak[0])+'시 ('+format(peak[1],metric)+')':'—'}</span></div>
    </section><div class="ud-providers">${[...list].map(([p,items])=>{
      const a=stats(within(items,range(now,3))),b=stats(within(items,range(now,168)))
      const card=(time,u)=>`<span><small>${time}</small><strong>${format(u[metric],metric)}</strong><small>${count(u.calls)}건 · ${money(u.cost)}</small></span>`
      return `<button data-ud-filter="${e(p)}" class="ud-box"><span class="ud-pair">${provider(p)}<small>적중 ${percent(b.hit,1)}</small></span>
        <span class="ud-columns">${card('최근 3시간',a)}${card('최근 7일',b)}</span>${fillBar(100*b.hit,providerColor(p))}
        <small>${e(callModel(items[0]))}</small></button>`
    }).join('')}</div>`+calls(s.hour==null?onDay:onDay.filter(r=>new Date(r.at).getHours()===s.hour),s,
      selected+' · '+(s.hour==null?'전체 호출':pad(s.hour)+'시 호출'))
}

function calls(rows,s,title){
  const page=Math.max(0,Math.min(s.page,Math.ceil(rows.length/25)-1))
  return `<section class="ud-box"><div class="ud-pair"><h3>${e(title)} · ${count(rows.length)}건</h3>${pagination(rows,page)}</div>
    ${rows.slice(page*25,page*25+25).map(r=>`<button class="ud-call" data-ud-jump="${e(keyOf(r))}">
      <small>${timeLabel(r.at)}</small>${provider(r.provider)}<span>${e(callModel(r))}</span><span>${e(roleName(r.role))} · ${e(callLabel(r))}${r.attempt?' · '+e(r.attempt.slice(0,8)):''}</span>
      <b>${short(rowValue(r,'tokens'))} 토큰</b><span>${money(rowValue(r,'cost'))}</span>${icon('next',14)}</button>`).join('')||hint('선택 구간에 호출 기록이 없습니다.')}</section>`
}
function pagination(rows,page){
  return rows.length<=25?'':`<div class="ud-pages"><button data-ud-page="${page-1}" aria-label="이전" ${!page?'disabled':''}>${icon('left',14)}</button>
    ${page+1} / ${Math.ceil(rows.length/25)}<button data-ud-page="${page+1}" aria-label="다음" ${(page+1)*25>=rows.length?'disabled':''}>${icon('next',14)}</button></div>`
}
function timeline(rows,s,span){
  const page=Math.max(0,Math.min(s.page,Math.ceil(rows.length/25)-1)),shown=rows.slice(page*25,page*25+25)
  let {start,end}=span
  if(s.fit&&shown.length){
    const from=Math.min(...shown.map(r=>r.at)),to=Math.max(...shown.map(r=>r.endedAt??(r.state==='pending'?s.asOf:r.at)))
    const margin=Math.max(30000,(to-from)*0.04)
    start=Math.max(start,from-margin);end=Math.min(end,to+margin)
    if(end-start<60000)start=Math.max(span.start,end-60000)
  }
  const extent=Math.max(1,end-start)
  const pos=t=>100*Math.max(0,Math.min(1,(t-start)/extent))
  const ticks=Array.from({length:6},(_,i)=>{
    const time=start+extent*i/5
    return extent<10*60000?timeLabel(time).slice(-5)+':'+pad(new Date(time).getSeconds()):timeLabel(time)
  })
  return `<section class="ud-box"><div class="ud-pair"><h3>역할별 호출 시간 · ${count(rows.length)}건</h3><div class="ud-controls">
    <label><input type="checkbox" data-ud-option="fit" ${s.fit?'checked':''}> 이 페이지 시간에 맞춤</label>${pagination(rows,page)}</div></div>
    <div class="ud-scroll"><div class="ud-gantt">
    <div class="ud-gantt-row"><small>연결 · 역할 / 모델</small><div class="ud-scale">${ticks.map(t=>`<small>${t}</small>`).join('')}</div><small>소요 시간</small><small>토큰</small></div>
    ${shown.map(r=>{
      const pending=r.state==='pending'
      const end=r.endedAt??(pending?s.asOf:null)
      const ms=end!=null&&end>=r.at?end-r.at:null
      const width=ms==null?0:pos(end)-pos(r.at)
      const elapsed=ms==null?'—':ms<1000?Math.round(ms)+'ms':ms<60000?+(ms/1000).toFixed(1)+'초':+(ms/60000).toFixed(1)+'분'
      const tip=timeLabel(r.at)+' · '+providerName(r.provider)+' · '+callModel(r)+' · '+(pending?'관측 중':elapsed)+' · #'+r.number
      return `<button class="ud-gantt-row" data-ud-jump="${e(keyOf(r))}" data-ud-tip="${e(tip)}">
        <span>${provider(r.provider)} · ${e(roleName(r.role))}<small>${compact(r.runId)} · ${e(callModel(r))}</small></span>
        <span class="ud-track"><svg width="100%" height="18" viewBox="0 0 1000 18" preserveAspectRatio="none"><rect fill="${providerColor(r.provider)}" x="${Math.min(995,pos(r.at)*10)}" width="${Math.max(5,width*10)}" rx="2" y="3" height="12" opacity="${pending?0.6:1}"/></svg></span>
        <span>${pending?'관측 중':elapsed}</span><b>${short(rowValue(r,'tokens'))}</b></button>`
    }).join('')}</div></div>
    ${hint('막대는 호출 준비부터 응답 기록까지입니다. 작은 점은 짧은 호출 또는 종료 시각이 없는 기록입니다. 행을 선택하면 해당 실행을 엽니다.')}</section>`
}
function matrix(rows,s,span){
  const hourly=span.end-span.start<=24*HOUR+1
  const bucket=r=>hourly?dayKey(r.at)+'/'+new Date(r.at).getHours():dayKey(r.at)
  const end=span.end-1,first=dayKey(span.start)
  const labels=hourly?[...new Set(Array.from({length:Math.ceil((end-span.start)/HOUR)+1},(_,i)=>bucket({at:Math.min(end,span.start+i*HOUR)})))]:
    daysEnding(end,Math.min(367,Math.ceil((span.end-span.start)/(24*HOUR))+2)).filter(d=>d>=first)
  const models=[...groupBy(rows,modelId)].map(([id,list])=>({id,list,stats:stats(list),cells:buckets(list,bucket,s.metric)}))
  let max=0
  for(const m of models)for(const c of m.cells.values())max=Math.max(max,c.value??0)
  const label=id=>hourly?pad(id.split('/')[1])+'시':id.slice(5).replace('-','.')
  const chosen=s.matrix&&models.find(m=>m.id===s.matrix.id)
  const selected=chosen?.list.filter(r=>bucket(r)===s.matrix.cell)??[]
  return `<section class="ud-box"><div class="ud-pair"><h3>모델 × ${hourly?'시간':'날짜'} · ${metrics[s.metric]}</h3><small>셀을 선택하면 호출 내역을 볼 수 있습니다.</small></div>
    <div class="ud-scroll"><table class="ud-matrix"><thead><tr><th>연결 / 모델</th><th>합계</th>${labels.map(x=>`<th>${label(x)}</th>`).join('')}</tr></thead>
      <tbody>${byMetric(models,s.metric,false).map(m=>`<tr><th>${provider(m.list[0].provider)}<small>${e(callModel(m.list[0]))}</small></th><td>${format(m.stats[s.metric],s.metric)}</td>
        ${labels.map(x=>{
          const c=m.cells.get(x)
          return c?`<td><button data-ud-pick="${e(m.id)}" data-ud-bucket="${x}" data-tone="${intensity(c.value,max)}" aria-pressed="${chosen===m&&s.matrix.cell===x}" data-ud-tip="${x} · ${count(c.calls)}건 · ${count(c.known)}건 보고">${format(c.value,s.metric)}</button></td>`:'<td>·</td>'
        }).join('')}</tr>`).join('')}</tbody></table></div></section>`+
    calls(chosen?selected:rows,s,chosen?callModel(chosen.list[0])+' · '+s.matrix.cell:'호출 내역')
}
const columns=[['calls','호출'],['input','입력'],['output','출력'],['cached','캐시 읽기'],['written','캐시 쓰기'],['tokens','합계'],['cost','비용 ($)'],['coverage','비용 확인율'],['share','비중'],['hit','캐시 적중률']]
function telemetry(rows,s){
  const total=stats(rows),groups=groupBy(rows,r=>r.provider)
  if(s.unused&&!s.provider&&!s.model&&!s.role)for(const p of availableProviders)if(!groups.has(p))groups.set(p,[])
  const agg=items=>{
    const result=stats(items)
    result.share=total.tokens&&result.tokens!=null?result.tokens/total.tokens:undefined
    return result
  }
  const sort=map=>byMetric([...map].map(([id,list])=>({id,list,stats:agg(list)})),s.sort,s.up)
  function tr(title,t,cls){
    return `<tr class="${cls}"><th>${title}</th>${columns.map(([key])=>{
      const v=t[key],pct=['coverage','hit','share'].includes(key)
      return `<td title="${pct||v==null?'':e(v.toLocaleString('en-US',{maximumFractionDigits:9}))}">${key==='share'?fillBar(v*100):''}${pct?percent(v,1):format(v,key)}</td>`
    }).join('')}</tr>`
  }
  return `<section class="ud-box"><div class="ud-pair"><h3>연결 및 모델별 텔레메트리</h3><div class="ud-controls">
    <label><input type="checkbox" data-ud-option="expand" ${s.expand?'checked':''}> 모델 펼치기</label>
    <label><input type="checkbox" data-ud-option="unused" ${s.unused?'checked':''}> 미사용 연결 표시</label></div></div>
    <div class="ud-scroll"><table class="ud-telemetry"><thead><tr><th>연결 / 모델</th>${columns.map(([k,name])=>
      `<th aria-sort="${k===s.sort?s.up?'ascending':'descending':'none'}"><button data-ud-sort="${k}">${name} ${k===s.sort?s.up?'↑':'↓':'↕'}</button></th>`).join('')}</tr></thead>
      <tbody>${sort(groups).map(({id,list,stats:t})=>{
        const open=s.fold.has(id)?!s.expand:s.expand
        return tr(`<button data-ud-fold="${e(id)}" aria-expanded="${open}" ${!list.length?'disabled':''}>${icon(open?'down':'next',13)}${provider(id)}</button>`,t,'ud-parent')+
          (open?sort(groupBy(list,modelId)).map(m=>tr(`<button data-ud-model="${e(m.id)}" title="이 모델의 호출 이력">↳ ${e(callModel(m.list[0]))}</button>`,m.stats,'ud-model')).join(''):'')
      }).join('')}</tbody><tfoot>${tr('선택 범위 합계',agg(rows),'ud-parent')}</tfoot></table></div>
    <div class="ud-costs"><span>연결 도구 보고액 <b>${total.reportedCalls?money(total.reported):'—'}</b> · ${total.reportedCalls}건</span>
      <span>사용자 단가 추정 <b>${total.priced?money(total.estimate):'—'}</b> · ${total.priced}건</span>
      <span>비용 미확인 <b>${count(total.calls-total.covered)}건</b></span></div>
    ${hint('입력은 Claude가 별도로 보고한 캐시 토큰을 한 번 포함합니다. 적중률은 캐시 읽기와 전체 입력이 확인된 호출에서 계산합니다. 비중은 선택한 전체 토큰 대비 비율입니다.')}</section>`
}

export function section(rows,s,span){
  if(s.tab==='pace')return pace(rows,s.asOf,s)
  if(s.tab==='heat')return heat(rows,s.asOf,s)
  if(s.tab==='timeline')return timeline(rows,s,span)
  if(s.tab==='matrix')return matrix(rows,s,span)
  return telemetry(rows,s)
}

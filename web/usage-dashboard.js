import {e,icon,roleName,opt,clock} from './ui.js'
import {flatten,modelId,keyOf,scoped,providerName,metrics,range,within,dayKey,daysEnding,groupBy,HOUR,observationTime} from './usage-math.js'
import {accountCards,section,summary,resourceView} from './usage-views.js'
import {callLabel,knownPurpose} from './usage-activity.js'
import {bindPace} from './usage-pace.js'
import {planningView,quotaSignals} from './usage-planning.js'

const tabs={pace:'진행률 %',timeline:'타임라인 · 간트',matrix:'토큰 매트릭스',heat:'35일 히트맵',telemetry:'텔레메트리',planning:'분석 · 배정',resources:'PC 자원'}
const periods={3:'3시간',24:'24시간',168:'7일',840:'35일',custom:'직접 지정'}
const readers=['codex','claude','ollama']
const single=(k,v,id)=>opt(k,v,id)
const options=(pairs,id)=>pairs.map(([k,title])=>single(k,title,id)).join('')
const segment=(items,attribute,value)=>`<div class="ud-segment">${Object.entries(items).map(([key,label])=>
  `<button data-ud-${attribute}="${key}" aria-pressed="${key===String(value)}">${label}</button>`).join('')}</div>`

function filters(rows,s,ctx){
  const parent=key=>scoped(rows,{...s,model:'',role:'',...(key==='scope'?{provider:''}:{})},ctx)
  const sources=groupBy(parent('scope'),r=>r.provider)
  for(const provider of readers)if(!sources.has(provider))sources.set(provider,[])
  const models=groupBy(parent('provider'),modelId)
  const roles=groupBy(scoped(rows,{...s,role:''},ctx),r=>r.role)
  const scopes=[['all','전체 프로젝트']]
  if(ctx.dir())scopes.push(['project','현재 작업 폴더'])
  if(ctx.current())scopes.push(['run','현재 실행'])
  const menu=(key,title,items)=>`<select data-ud-field="${key}" aria-label="${title}" title="${title}">${options(items,s[key])}</select>`
  const select=(key,title,map,format)=>menu(key,title,[['',title],...[...map].map(([k,list])=>[k,format(k,list)])])
  const period=s.tab==='pace'||s.tab==='heat'?'':s.slice?
    `<button data-ud-period="168">${clock(s.slice.start)} – ${clock(s.slice.end-1)} · 구간 해제 ×</button>`:segment(periods,'period',s.period)+
    (s.period==='custom'?`<div class="ud-dates">${['from','to'].map(k=>`<input type="date" max="${dayKey(s.asOf)}" data-ud-field="${k}" value="${e(s[k])}" aria-label="${k==='from'?'시작일':'종료일'}">`).join('<span>–</span>')}</div>`:'')
  return `<div class="ud-filters">
    ${menu('scope','집계 범위',scopes)}
    ${select('provider','전체 연결',sources,providerName)}
    ${select('model','전체 모델',models,(k,list)=>providerName(list[0].provider)+' · '+(list[0].model||'이름 미보고'))}
    ${select('role','전체 역할',roles,roleName)}
    ${menu('purpose','호출 구분',[
      ['', '전체 호출'],...['plan','code','test','review','synthesis','consult'].map(p=>[p,callLabel({purpose:p})]),
      ['retry','재시도에 사용한 호출'],['followup','회차 내 추가 호출'],['unknown','목적 미기록']])}
    ${period}
    ${['matrix','heat'].includes(s.tab)?segment(metrics,'metric',s.metric):''}
    <button data-ud-reset class="ud-text" title="조회 필터 초기화">초기화</button></div>`
}

// One request at a time. The tab owns its timer, visibility listener and request.
export function observeResources(doc,ctx,display,failed){
  let timer,pending,closed=false
  async function refresh(){
    if(closed||pending||doc.hidden)return
    clearTimeout(timer)
    if(!ctx.available()){timer=setTimeout(refresh,3000);return}
    const controller=pending=new AbortController()
    const timeout=setTimeout(()=>controller.abort(),10000)
    controller.signal.addEventListener('abort',()=>clearTimeout(timeout),{once:true})
    try{
      const data=await ctx.resourceSnapshot(controller.signal)
      if(pending===controller&&!doc.hidden)display(data)
    }catch{
      if(pending===controller&&!doc.hidden)failed()
    }finally{
      clearTimeout(timeout)
      if(pending===controller){
        pending=null
        if(!closed&&!doc.hidden)timer=setTimeout(refresh,3000)
      }
    }
  }
  function stop(){clearTimeout(timer);pending?.abort();pending=null}
  function visibility(){if(doc.hidden)stop();else void refresh()}
  doc.addEventListener('visibilitychange',visibility)
  void refresh()
  return {refresh,close(){closed=true;stop();doc.removeEventListener('visibilitychange',visibility)}}
}

export function usageDashboard(root,ctx){
  const $=sel=>root.querySelector(sel)
  let s,report,rows=[],timer,unmount,resourceWatch,request=0,loading=false,error='',opener
  function shell(){
    root.innerHTML=`<header class="ud-head">
      <h2 id="ud-heading">${icon('usage',19)} 사용량 대시보드</h2>
      <nav aria-label="사용량 화면" class="ud-segment">${Object.entries(tabs).map(([id,label])=>`<button data-ud-tab="${id}">${label}</button>`).join('')}</nav>
      <div class="ud-actions">
        <span class="ud-status" role="status"></span>
        <button data-ud-refresh aria-label="사용량 새로고침" title="PC 기록과 진행률 탭의 연결 정보 새로고침">${icon('refresh',16)}</button>
        <button data-ud-help title="집계 기준" aria-label="집계 기준" aria-expanded="false">?</button>
        <button data-ud-close title="닫기" aria-label="사용량 대시보드 닫기">${icon('close',18)}</button>
      </div></header>
      <div class="ud-info" hidden>
      <b>계정 한도와 DayDream 실행 기록을 구분합니다.</b> 진행률을 열거나 직접 새로고침하면 PC의 Codex 계정, Claude Code /usage 및 Ollama 설치 상태를 조회합니다.
      계정 사용률에는 다른 기기의 활동도 포함될 수 있습니다. 프로젝트·모델·역할 필터는 DayDream 실행에만 적용합니다.
      연결 확인 결과는 최대 60초 동안 재사용합니다. 조회에 실패하면 마지막 실행의 관측값을 따로 표시합니다.
      비용은 호출별 보고액을 우선하고 누락된 경우에만 사용자 단가 추정액을 사용합니다. 구독 요금 및 계정 잔액과 다를 수 있습니다.
      기간은 호출 시작 시각 기준이며 날짜와 시간대는 PC 현지 시각입니다. 이전 버전의 기록은 일부 호출이나 캐시 정보가 없을 수 있습니다.</div>
      <div class="ud-alert" role="alert" hidden></div><div class="ud-tools"></div>
      <div class="ud-scrollbody" tabindex="-1"><div class="ud-body"></div></div>
      <footer><span class="ud-range"></span><span class="ud-frequency"></span></footer>
      <div class="ud-tip" role="tooltip" hidden></div>`
  }
  function close(){
    request++;clearInterval(timer);unmount?.();unmount=null
    loading=false;rows=[];report=undefined
    if(s){s.observations=[];s.connections=undefined}
    if(root.open)root.close()
    root.replaceChildren()
    if(opener?.isConnected)opener.focus({preventScroll:true})
    opener=null
  }
  function status(){
    if(!root.open||s.tab==='resources')return
    const alert=$('.ud-alert'),button=$('[data-ud-refresh]')
    button.disabled=loading||!!s?.checking
    $('.ud-status').textContent=loading?'갱신 중':error?'확인 필요':s?.checking?'연결 조회 중':report?new Date(report.asOf).toLocaleTimeString('ko-KR',{hour12:false})+' PC 기록':''
    alert.textContent=error
    alert.hidden=!error
  }
  function reset(){
    Object.assign(s,{scope:'all',provider:'',model:'',role:'',purpose:'',period:'168',metric:'tokens',expense:'tokens',
      from:daysEnding(s.asOf,7)[0],to:dayKey(s.asOf),date:dayKey(s.asOf),hour:null,matrix:null,page:0,slice:null,fit:true})
  }
  function open(button){
    if(root.open||!ctx.available())return
    opener=button
    s={asOf:Date.now(),tab:'pace',sort:'tokens',up:false,unused:false,expand:true,fold:new Set(),observations:[]}
    reset()
    if(button.dataset.usageDashboard==='role'&&ctx.current()){
      s.scope='project';s.role=ctx.role()||'';s.tab='telemetry'
    }
    if(button.dataset.usageDashboard==='planning')s.tab='planning'
    if(button.dataset.usageDashboard==='resources')s.tab='resources'
    error=''
    shell()
    root.showModal()
    draw(true)
    $('[data-ud-tab="'+s.tab+'"]').focus({preventScroll:true})
    if(s.tab!=='resources')void refresh()
    if(s.tab==='pace')void accounts()
    timer=setInterval(()=>{
      if(!root.open||document.hidden||!ctx.available()||$('select:focus,input:focus'))return
      void refresh()
    },30000)
  }
  async function accounts(only){
    if(!root.open||s.checking)return
    if(only&&!readers.includes(only))return
    const session=s
    session.checking=true
    session.connections??={}
    status()
    for(const b of root.querySelectorAll('[data-ud-read]'))b.disabled=true
    await Promise.all((only?[only]:readers).map(async provider=>{
      let entry
      try{entry=await ctx.post('/usage/connections/'+provider,{})}
      catch{entry={status:'unavailable',at:Date.now()}}
      if(!root.open||s!==session)return
      s.connections[provider]={provider,...entry}
      // Keep only numeric windows for this dialog, never provider identities,
      // tokens or account metadata. Closing the dashboard erases the samples.
      if(entry.status==='connected'&&entry.limits?.length&&
        !s.observations.some(r=>r.provider===provider&&r.at===entry.at)){
        s.observations.push({provider,at:entry.at,limits:entry.limits})
        if(s.observations.length>128)s.observations.shift()
      }
      if(report&&['pace','planning'].includes(s.tab))draw()
    }))
    if(root.open&&s===session){
      s.checking=false
      for(const b of root.querySelectorAll('[data-ud-read]'))b.disabled=false
      status()
    }
  }
  async function refresh(){
    if(loading||!root.open||s.tab==='resources')return
    const key=++request
    loading=true;status()
    try{
      const data=await ctx.get('/usage/dashboard')
      if(key!==request||!root.open)return
      const next=flatten(data)
      report=data;rows=next
      if(dayKey(s.asOf)!==dayKey(data.asOf)&&s.date===dayKey(s.asOf))s.date=dayKey(data.asOf)
      s.asOf=data.asOf
      error=''
      draw()
    }catch{
      if(key!==request||!root.open)return
      error='PC 사용량 기록을 불러오지 못했습니다. '+(report?'이전 조회 결과를 표시합니다.':'데몬 버전과 연결을 확인한 뒤 다시 시도하세요.')
      if(!report)$('.ud-body').replaceChildren()
      else if(['pace','planning'].includes(s.tab))draw()
    }finally{if(key===request){loading=false;status()}}
  }
  function showResources(body){
    // A late usage report must not overwrite this independent PC snapshot.
    request++;loading=false
    $('.ud-tools').replaceChildren()
    $('.ud-alert').hidden=true
    $('[data-ud-refresh]').disabled=false
    $('.ud-status').textContent='자원 확인 중'
    $('.ud-range').textContent='모든 프로젝트 · 읽기 전용'
    body.innerHTML='<div class="ud-empty">PC 자원 상태를 읽고 있습니다.</div>'
    resourceWatch=observeResources(document,ctx,data=>{
      const previous=[...body.querySelectorAll('.ud-scroll')].map(el=>[el.scrollLeft,el.scrollTop])
      body.innerHTML=resourceView(data)
      body.querySelectorAll('.ud-scroll').forEach((el,i)=>{if(previous[i])el.scrollTo(...previous[i])})
      $('.ud-status').textContent=data.since?new Date(data.since).toLocaleTimeString('ko-KR',{hour12:false})+' 측정':'측정 대기'
    },()=>{
      $('.ud-status').textContent='연결 확인 필요'
      body.innerHTML='<div class="ud-empty">PC 자원 상태를 읽지 못했습니다. 데몬 버전과 연결을 확인해 주세요.</div>'
    })
    unmount=()=>{resourceWatch.close();resourceWatch=null}
  }
  function draw(top=false){
    s.wallAt=Date.now()
    unmount?.();unmount=null
    const body=$('.ud-body'),scroll=$('.ud-scrollbody')
    const index=[...root.querySelectorAll('.ud-scroll')].map(el=>[el.scrollTop,el.scrollLeft])
    const active=document.activeElement,match=root.contains(active)&&active!==root?JSON.stringify(active.dataset):null
    const oldY=scroll.scrollTop
    $('.ud-tip').hidden=true
    for(const b of root.querySelectorAll('[data-ud-tab]'))b.setAttribute('aria-pressed',b.dataset.udTab===s.tab)
    $('.ud-frequency').textContent=s.tab==='resources'?'열린 동안 3초마다 갱신 · — 미측정':'PC 기록 기준 · 30초마다 갱신 · — 미보고'
    if(s.tab==='resources'){scroll.scrollTop=0;return showResources(body)}
    if(!report){$('.ud-range').textContent='';body.innerHTML='<div class="ud-empty">이 PC의 실행 기록을 읽고 있습니다.</div>';status();return}
    if(s.scope==='project'&&!ctx.dir()||s.scope==='run'&&!ctx.current())s.scope='all'
    const base=scoped(rows,{scope:s.scope},ctx)
    if(!readers.includes(s.provider)&&!base.some(r=>r.provider===s.provider))s.provider=''
    if(!base.some(r=>(!s.provider||s.provider===r.provider)&&modelId(r)===s.model))s.model=''
    if(!scoped(base,{...s,scope:'all',role:''},ctx).some(r=>r.role===s.role))s.role=''
    $('.ud-tools').innerHTML=filters(rows,s,ctx)
    const filtered=scoped(base,{...s,scope:'all'},ctx).filter(row=>{
      if(!s.purpose)return true
      if(s.purpose==='retry')return row.retried
      if(s.purpose==='followup')return row.continuation
      return s.purpose===(row.kind==='consult'?'consult':knownPurpose(row.purpose)?row.purpose:'unknown')
    })
    const span=s.tab==='heat'?range(s.asOf,'custom',daysEnding(s.asOf,35)[0],dayKey(s.asOf)):
      s.tab==='pace'?range(s.asOf,192):s.slice||range(s.asOf,s.period,s.from,s.to)
    const selected=within(filtered,span),valid=span&&span.end-span.start<=366*24*HOUR+HOUR
    const summaryRows=s.tab==='pace'?within(filtered,range(s.asOf,168)):selected
    const included=new Set(summaryRows.map(r=>r.runId))
    const incomplete=report.runs.some(r=>r.missing&&included.has(r.id))
    const current=s.scope==='run'&&report.runs.find(r=>r.id===ctx.current()?.id)
    $('.ud-range').textContent=[s.tab==='pace'?'최근 7일':valid?clock(span.start)+' – '+clock(span.end-1):'기간 확인',
      current&&(current.reserved||current.unsent)?'실행 전체 · 전송 전 예약 '+(current.reserved||0)+' · 미전송 '+(current.unsent||0)+'건 제외':'',
      summaryRows.length.toLocaleString('ko-KR')+'건',report.truncated?'최근 기록 일부만 표시':'',incomplete?'일부 호출 기록 불완전':summaryRows.some(r=>r.old)?'이전 버전 기록 포함':''].filter(Boolean).join(' · ')
    const blank=valid?'':'날짜를 확인하세요. 최대 366일까지 조회할 수 있습니다.'
    const noData=!selected.length
    const empty=`<div class="ud-empty">${icon('usage',25)}<b>${blank||(!rows.length?'이 PC에 기록된 호출이 없습니다.':'선택한 범위에 호출이 없습니다.')}</b>
      ${blank?'':rows.length?'<button data-ud-reset>필터 초기화</button>':'캔버스에서 워크플로우를 실행하면 보고된 사용량이 이곳에 모입니다.'}</div>`
    const topCards=s.tab==='pace'?accountCards(rows,s):''
    body.innerHTML=blank?empty:s.tab==='planning'?
      summary(summaryRows)+planningView(filtered,selected,s,ctx,quotaSignals([...rows,...s.observations],s.connections,observationTime(s))):
      topCards+summary(summaryRows)+(noData&&s.tab!=='pace'?empty:'')+
      (noData&&!['pace','heat'].includes(s.tab)?'':section(selected,s,span))
    if(s.tab==='pace')unmount=bindPace(body)
    if(!top)root.querySelectorAll('.ud-scroll').forEach((el,i)=>{if(index[i])el.scrollTo(index[i][1],index[i][0])})
    if(match&&match!=='{}'&&!active.isConnected){
      const found=[...root.querySelectorAll('button,select,input')].find(el=>JSON.stringify(el.dataset)===match)
      found?.focus({preventScroll:true})
    }
    scroll.scrollTop=top?0:oldY
    status()
  }
  function filterChange(){
    s.matrix=null;s.page=0;s.hour=null
    draw(true)
  }
  function showTip(el){
    const t=$('.ud-tip')
    if(!t)return
    if(!el){t.hidden=true;return}
    const rect=el.getBoundingClientRect(),box=root.getBoundingClientRect()
    t.textContent=el.dataset.udTip
    t.hidden=false
    t.style.left=Math.max(6,Math.min(root.clientWidth-t.offsetWidth-8,rect.left-box.left+rect.width/2-t.offsetWidth/2))+'px'
    t.style.top=(rect.top-box.top<t.offsetHeight+10?rect.bottom-box.top+6:rect.top-box.top-t.offsetHeight-5)+'px'
  }
  document.addEventListener('click',ev=>{
    const b=ev.target.closest?.('[data-usage-dashboard]')
    if(!b||b.disabled)return
    ev.preventDefault();ev.stopPropagation()
    open(b)
  },true)
  root.addEventListener('cancel',ev=>{ev.preventDefault();close()})
  // A sleeping laptop can return after the account reset. Reclassify
  // existing points immediately without issuing another provider lookup.
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden&&root.open&&report&&['pace','planning'].includes(s.tab))draw()
  })
  root.addEventListener('pointerover',ev=>showTip(ev.target.closest('[data-ud-tip]')))
  root.addEventListener('focusin',ev=>showTip(ev.target.closest('[data-ud-tip]')))
  root.addEventListener('pointerleave',()=>{if(root.open)showTip()})
  root.addEventListener('scroll',()=>{if(root.open)showTip()},true)
  root.addEventListener('keydown',ev=>{
    if(!ev.target.dataset.udCell)return
    const delta={ArrowLeft:-24,ArrowRight:24,ArrowUp:-1,ArrowDown:1}[ev.key]
    if(!delta)return
    ev.preventDefault()
    const buttons=[...root.querySelectorAll('[data-ud-cell]')]
    const target=buttons[buttons.indexOf(ev.target)+delta]
    if(target){ev.target.tabIndex=-1;target.tabIndex=0;target.focus()}
  })
  root.addEventListener('change',ev=>{
    const el=ev.target,{udField:key,udOption:option}=el.dataset
    if(option){
      s[option]=el.checked
      if(option==='expand')s.fold.clear()
      draw()
    }else if(key){
      s[key]=el.value
      if(key==='scope'||key==='provider')s.model=''
      if(key==='scope')s.provider=''
      if(['scope','provider','model'].includes(key))s.role=''
      filterChange()
    }
  })
  root.addEventListener('click',ev=>{
    const b=ev.target.closest('button')
    if(!b||b.disabled)return
    const d=b.dataset
    if('udClose' in d)return close()
    if(d.udRead&&s.tab==='pace'&&readers.includes(d.udRead)){
      void accounts(d.udRead)
      return
    }
    if('udRefresh' in d){
      if(s.tab==='resources')return void resourceWatch?.refresh()
      void refresh()
      if(s.tab==='pace')void accounts()
      return
    }
    if('udHelp' in d){
      const info=$('.ud-info')
      info.hidden=!info.hidden;b.setAttribute('aria-expanded',!info.hidden)
      return
    }
    if((!report&&!d.udTab)||!root.open)return
    if(d.udAdvice){
      const snapshot=ctx.canvas?.()
      if(!snapshot?.graph||snapshot.runId||!ctx.advise)return
      s.wallAt=Date.now()
      const signals=quotaSignals([...rows,...s.observations],s.connections,observationTime(s))
      close()
      void ctx.advise(d.udAdvice,signals).catch(e=>ctx.toast(e?.message||'모델 추천을 열 수 없습니다.'))
      return
    }else if(d.udTab){
      if(s.tab===d.udTab)return
      const previous=s.tab
      s.tab=d.udTab;s.slice=null
      if(previous==='resources')void refresh()
      if(s.tab==='pace'&&!s.connections)void accounts()
    }else if('udReset' in d)reset()
    else if(d.udPeriod){s.period=d.udPeriod;s.slice=null}
    else if(d.udMetric)s.metric=d.udMetric
    else if(d.udExpense){s.expense=d.udExpense;return draw()}
    else if(d.udPage!=null){s.page=Number(d.udPage);return draw()}
    else if(d.udFilter){
      if(!readers.includes(d.udFilter)&&!rows.some(r=>r.provider===d.udFilter))return
      s.provider=s.provider===d.udFilter?'':d.udFilter;s.model='';s.role=''
    }else if(d.udSort){
      s.up=s.sort===d.udSort?!s.up:false;s.sort=d.udSort
      return draw()
    }else if(d.udFold){
      if(!s.fold.delete(d.udFold))s.fold.add(d.udFold)
      return draw()
    }else if(d.udSlice){
      s.tab='timeline';s.slice={start:Number(d.udSlice),end:Number(d.udEnd)===s.asOf?s.asOf+1:Number(d.udEnd)}
    }else if(d.udModel){
      if(s.tab==='pace')s.period='168'
      s.model=d.udModel;s.tab='timeline'
      if(d.udModel&&d.udProvider)s.provider=d.udProvider
    }else if(d.udDay){
      s.tab='heat';s.date=d.udDay
    }else if(d.udSelectDate){
      s.date=d.udSelectDate;s.hour=null;s.page=0
      return draw()
    }else if(d.udCell){
      const [date,hour]=d.udCell.split('/')
      s.hour=s.hour===Number(hour)&&s.date===date?null:Number(hour);s.date=date;s.page=0
      return draw()
    }else if(d.udPick){
      s.matrix={id:d.udPick,cell:d.udBucket};s.page=0
      draw();$('.ud-body').lastElementChild.scrollIntoView({block:'nearest'})
      return
    }else if(d.udJump){
      const row=rows.find(x=>keyOf(x)===d.udJump)
      if(!row)return
      const run=ctx.runs().find(r=>r.id===row.runId&&!r.collected&&r.sessionState!=='deleted')
      if(!run){error='해당 실행을 열 수 없습니다. 기록을 새로고침하세요.';return status()}
      const role=run.team?.roles?.[row.role]
      const previous=role&&row.attempt&&role.attemptId!==row.attempt
      const archived=previous&&run.team.attempts?.some(a=>a.id===row.role&&a.attemptId===row.attempt)
      if(previous&&!archived&&!window.confirm('해당 회차가 보관되어 있지 않습니다. 현재 역할의 실행 기록으로 이동할까요?'))return
      close()
      void ctx.jump(row.runId,role?row.role:undefined,archived?row.attempt:undefined).catch(()=>ctx.toast('실행을 열 수 없습니다.'))
      return
    }else return
    filterChange()
  })
  const fromMenu=usageDashboard=>open({dataset:{usageDashboard},focus:()=>document.querySelector('[data-daydream-menu]')?.focus()})
  return {close,isOpen:()=>root.open,planning:()=>fromMenu('planning'),resources:()=>fromMenu('resources')}
}

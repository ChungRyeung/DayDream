import {e,icon,filename} from './ui.js'
import {mountBoard} from './project-board.js'
import {mountUsage} from './usage-report.js'
import {mountHistory} from './run-history.js'
import {mountReview} from './review-series.js'
import {mountGuide} from './work-guide.js'
import {mountWorkspace} from './project-workspace.js'

const tabs = {
  workspace:['작업 공간',mountWorkspace],
  board:['결정·업무',mountBoard],
  history:['흐름·복구',mountHistory],
  usage:['사용량',mountUsage],
  review:['누적 리뷰',mountReview],
  guide:['시작 안내',mountGuide],
}
export function workbench(root, api){
  const button=(id,title,glyph)=>`<button type="button" class="tiny plain" data-desk-control="${id}" aria-label="${title}" title="${title}">${icon(glyph,15)}</button>`
  root.innerHTML=`<div class="desk-edge" role="separator" tabindex="0" aria-label="작업 패널 너비" aria-orientation="vertical" aria-valuemin="360" aria-valuemax="660"></div>
    <header class="desk-head"><div><span>프로젝트</span><strong></strong><small role="status" class="ask" hidden></small></div>
    ${button('refresh','다시 불러오기','refresh')}${button('pin','넓은 화면에서 나란히 고정','panel')}${button('close','패널 닫기','close')}</header>
    <div class="desk-tabs" aria-label="프로젝트 도구">${Object.entries(tabs).map(([k,[title]])=>
      `<button type="button" data-desk-tab="${k}">${title}</button>`).join('')}</div>
    <div class="desk-contents"></div>`
  const $=sel=>root.querySelector(sel), slot=$('.desk-contents'), edge=$('.desk-edge')
  let active,dir,cleanup,ref,request=null,selection,openedBy,version=0
  let pinned=localStorage.ddPanelPin!=='no', width=Number(localStorage.ddPanelWidth)||420,frame
  function layout(next=width){
    width=Math.max(360,Math.min(660,Math.round(next)))
    const maximum=Math.max(360,Math.min(660,innerWidth-890)),actual=Math.min(width,maximum)
    document.body.style.setProperty('--desk-width',actual+'px')
    edge.setAttribute('aria-valuemax',maximum)
    edge.setAttribute('aria-valuenow',actual)
    const fixed=pinned&&!root.hidden&&innerWidth>=1250
    document.body.classList.toggle('dd-pinned',fixed)
    $('[data-desk-control="pin"]').setAttribute('aria-pressed',pinned)
    cancelAnimationFrame(frame)
    if(fixed)frame=requestAnimationFrame(()=>api.reveal())
  }
  function close(){
    if(root.hidden)return
    const restore=root.contains(document.activeElement)
    version++
    cleanup?.()
    cleanup=null
    slot.replaceChildren()
    root.hidden=true
    active=dir=request=ref=selection=null
    layout()
    if(restore)openedBy?.focus?.({preventScroll:true})
  }
  function dirty(){
    return !!slot.querySelector('[data-pb="save"],[data-ws-dirty]')||
      [...slot.querySelectorAll('[data-series-note],[data-task-role]')].some(t=>t.value.trim())
  }
  function mayLeave(){
    return root.hidden||!dirty()||window.confirm(document.documentElement.lang==='en'?'Discard unsaved panel edits?':'작성 중인 내용을 저장하지 않고 이 패널을 떠나시겠어요?')
  }
  function holdDraft(hold){
    if(slot.inert===hold)return
    slot.inert=hold
    const state=$('.desk-head small')
    state.hidden=!hold
    state.textContent=hold?(document.documentElement.lang==='en'?'Return to this folder to resume editing, or refresh to discard the draft.':'이전 폴더에서 편집을 이어가세요. 새로고침하면 확인 후 초안을 버립니다.'):''
  }
  function open(tab='board',data){
    if(!Object.hasOwn(tabs,tab))return
    if(root.hidden)openedBy=document.activeElement
    if(data?.runIds)request=data
    if(tab==='board')ref=data?.pin??null
    const generation=++version
    cleanup?.()
    cleanup=null
    root.hidden=false
    holdDraft(false)
    if(dir!==api.dir()&&!data?.runIds)request=null
    active=tab
    dir=api.dir()
    selection=key()
    layout()
    $('.desk-head strong').textContent=dir?filename(dir):'폴더를 선택하세요'
    $('.desk-head strong').title=dir
    for(const b of root.querySelectorAll('[data-desk-tab]')){
      b.setAttribute('aria-pressed',b.dataset.deskTab===tab)
    }
    const area=document.createElement('div')
    area.className='desk-page'
    slot.replaceChildren(area)
    slot.scrollTop=0
    const ctx={...api,open,close,pin:()=>ref,selection:()=>request,
      review:async(runIds,title)=>open('review',{runIds,title})}
    if(!dir&&tab!=='guide'&&tab!=='workspace'){
      area.innerHTML=`<section class="desk-blank"><b>작업 폴더를 먼저 선택하세요.</b><p>폴더별로 결정과 작업 이력을 구분합니다.</p><button data-desk-tab="guide">시작 안내 열기</button></section>`
      return
    }
    try{
      const result=tabs[tab][1](area,ctx)
      if(typeof result==='function')cleanup=result
      else Promise.resolve(result).then(fn=>{
        if(generation!==version)fn?.()
        else cleanup=fn
      }).catch(err=>{area.innerHTML=`<p class="bad">${e(err.message)}</p>`})
    }catch(err){area.innerHTML=`<p class="bad">${e(err.message)}</p>`}
  }
  const key=()=>[api.current()?.id,api.current()?.stateVersion,api.current()?.latestCursor,api.role(),api.live()?.revision,api.live()?.console?.revision,api.runs().length].join('/')
  function sync(){
    if(root.hidden)return
    if(dir!==api.dir()){
      if(dirty())return holdDraft(true)
      request=null
      ref=null
      return open(active)
    }
    holdDraft(false)
    const next=key()
    if(selection!==next||active==='guide'){
      selection=next
      cleanup?.sync?.()
    }
  }
  root.addEventListener('click',event=>{
    const b=event.target.closest('button')
    if(!b)return
    if(b.dataset.deskTab&&active!==b.dataset.deskTab&&mayLeave())open(b.dataset.deskTab)
    switch(b.dataset.deskControl){
      case 'refresh':if(mayLeave())open(active);break
      case 'close':if(mayLeave())close();break
      case 'pin':
        pinned=!pinned
        localStorage.ddPanelPin=pinned?'yes':'no'
        layout()
    }
  })
  document.addEventListener('click',ev=>{
    const b=ev.target.closest?.('[data-desk]')
    if(!b||b.disabled||!api.available())return
    ev.preventDefault()
    ev.stopPropagation()
    if(!mayLeave())return
    const {desk,deskRole,deskQuestion}=b.dataset
    if(deskQuestion&&api.current())return open('board',{pin:{runId:api.current().id,roleId:deskRole,questionId:deskQuestion}})
    if(deskRole)api.pick(deskRole)
    if(active===desk&&!root.hidden&&!deskRole)close()
    else open(desk)
  },true)
  root.addEventListener('keydown',ev=>{
    if(ev.key==='Escape'&&!ev.isComposing&&!ev.defaultPrevented&&!ev.target.closest('dialog')){
      ev.preventDefault();ev.stopPropagation();if(mayLeave())close()
    }
  })
  edge.addEventListener('pointerdown',ev=>edge.setPointerCapture(ev.pointerId))
  edge.addEventListener('pointermove',ev=>{if(edge.hasPointerCapture(ev.pointerId))layout(innerWidth-ev.clientX)})
  edge.addEventListener('lostpointercapture',()=>{localStorage.ddPanelWidth=width})
  edge.addEventListener('keydown',ev=>{
    if(!['ArrowLeft','ArrowRight'].includes(ev.key))return
    ev.preventDefault()
    layout(width+(ev.key==='ArrowLeft'?20:-20))
    localStorage.ddPanelWidth=width
  })
  window.addEventListener('resize',()=>layout())
  function applyLayout(config={}){
    const {tab}=config
    if(tab!==undefined&&tab!==''&&!Object.hasOwn(tabs,tab))return false
    if(tab!==undefined&&tab!==active&&!mayLeave())return false
    if(typeof config.pinned==='boolean'){
      pinned=config.pinned
      localStorage.ddPanelPin=pinned?'yes':'no'
    }
    layout(Number.isFinite(config.width)?config.width:width)
    localStorage.ddPanelWidth=width
    if(tab==='')close()
    else if(tab&&(tab!==active||root.hidden))open(tab)
    return true
  }
  return {open,sync,close,closeIfClean:()=>{if(!dirty())close()},guardDraft:()=>{if(!root.hidden&&dirty())holdDraft(dir!==api.dir())},
    layout:()=>({width,pinned,tab:root.hidden?'':active}),applyLayout}
}

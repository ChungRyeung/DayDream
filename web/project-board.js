import { e, icon, clock, label, opt, compact, errorText } from './ui.js'

const phase = { open:'논의 중', research:'조사 중', doing:'진행 중', confirm:'확인 대기', done:'결정됨', dropped:'폐기' }
const gate = { decision:'결정 확정', checked:'검사 통과', reviewed:'최종본 리뷰 통과', applied:'원본 적용' }
const filters = { all:'전체', question:'미답변', blocked:'대기', done:'결정됨', ticket:'작업', here:'이 실행' }
const errors = {
  BOARD_STALE:'다른 곳에서 카드나 근거가 바뀌었습니다. 최신 상태를 열고 다시 검토하세요.',
  BOARD_LINK_INVALID:'이 폴더의 실행과 담당 시도, 봇 업무를 다시 확인하세요.',
  BOARD_REFERENCE:'다른 카드에서 참조 중이거나 선행 조건에 연결한 실행을 찾을 수 없습니다.',
  BOARD_CYCLE:'선행 조건이 순환합니다. 진행을 막지 않는 연결은 참고로 추가하세요.',
  BOARD_LIMIT:'보드에 보관할 수 있는 카드 또는 실행 연결 수를 초과했습니다.',
  BOARD_DECISION_REQUIRED:'결정됨으로 저장하려면 결론을 입력하세요.',
  BOARD_BLOCKED:'남아 있는 질문과 선행 조건을 먼저 확인하세요.',
  BOARD_EVIDENCE_CHANGED:'선행 작업의 파일이나 검사 근거가 바뀌었습니다. 연결한 실행에서 확인하세요.',
  INVALID_INPUT:'항목의 길이와 형식을 확인하고 인증 정보나 비밀값을 제외하세요.',
}
const short = (str, n=35) => str.length > n ? str.slice(0,n)+'…' : str
const action = (name, title, data='', glyph='', css='') =>
  `<button type="button" class="tiny ${css}" data-pb="${name}" data-pbid="${e(data)}">${glyph?icon(glyph,14):''}${e(title)}</button>`
const options = (values,current) => Object.entries(values).map(([key,name])=>opt(key,name,current)).join('')
const sub = (name,content) => content ? `<p><b>${e(name)}</b>${e(content)}</p>` : ''
const open = c=> c.stage!=='dropped' && c.stage!=='done'
const ids = c=>[...new Set(c.links.map(l=>l.runId))]
const runTitle = r=> r ? short(r.title || '실행',26)+' · '+r.id.slice(0,8) : '실행을 찾을 수 없음'
const stale = (r,l)=>l.attempt && r?.roles.find(a=>a.id===l.roleId)?.attempt!==l.attempt

export function boardMatches(c, mode, current, query='') {
  const search=[c.title,c.body,c.criteria,c.decision,c.owner,c.reason,c.question,c.answer].join(' ').toLowerCase()
  if (!search.includes(query.trim().toLowerCase()))return false
  switch(mode) {
    case 'here': return c.links.some(l=>l.runId===current)
    case 'question': return !!c.question && !c.answer && c.stage!=='dropped'
    case 'ticket': return c.kind==='ticket'
    case 'blocked': return !c.ready && c.stage!=='dropped'
    case 'done': return c.stage==='done' && c.ready
    default: return true
  }
}

// No auto-export. Only the fields named on the button are included, never
// transcripts, connected paths, linked bot content, questions or call IDs.
export function decisionMarkdown(c) {
  const safe = s=>s.split('\n').map(line=>'    '+line).join('\n')
  return ['# 결정 기록',safe(c.title),'## 결론',safe(c.decision || '미정'),
    ...(c.criteria ? ['## 완료 조건',safe(c.criteria)] : [])].join('\n\n')+'\n'
}

export function mountBoard(root,ctx) {
  const dir=ctx.dir()
  const state = { mode:'all', search:'', focus:'', draft:null, board:null, preview:null }
  let closed=false, seq=0, saving=false, changeKey='', first=true
  const post=(route,body={})=>ctx.post('/project-board/'+route,{dir,...body})
  const card=id=>state.board.cards.find(c=>c.id===id)
  const run=id=>state.board.runs.find(r=>r.id===id)
  const task=id=>state.board.tasks.find(t=>t.id===id)
  const canJump=id=>ctx.runs().some(r=>r.id===id && r.sessionState!=='deleted' && !r.collected)
  const $=s=>root.querySelector(s)
  const el=document.createElement('section')
  el.className='dd-board'
  root.replaceChildren(el)
  function show(message) {
    if(closed)return
    const note=$('[data-pb-error]')
    if(note){note.hidden=false; note.textContent=message}
    else ctx.toast(message)
  }
  function formLink(l,i) {
    const r=run(l.runId), agent=r?.roles.find(x=>x.id===l.roleId)
    return `<div class="pb-pair"><span>${e(runTitle(r))}${l.roleId?' · '+e(agent?.title||l.roleId):''}
    ${l.attempt?' · '+compact(l.attempt):''}</span>${action('unlink','해제',i,'unlink','plain')}</div>`
  }
  function linkPanel(c,l,i) {
    const r=run(l.runId)
    if(!r)return '<p class="ask">실행 연결을 확인하세요.</p>'
    const a=r.roles.find(x=>x.id===l.roleId), past=stale(r,l), available=canJump(r.id)
    return `<button type="button" class="pb-run" data-pb="jump" data-pbid="${c.id}/${i}" ${available?'':'disabled'}>
      <span>${icon('flow',14)} ${e(runTitle(r))} ${l.roleId?' · '+e(a?.title||l.roleId):''}</span>
      <small>${l.attempt?'시도 '+compact(l.attempt)+' · ':''}${past?'이전 시도':label(a?.state||r.state)}
      ${r.applied?' · 적용됨':r.reviewed?' · 최종본 리뷰 통과':r.checked?' · 검사 통과':''}
      ${available?'':' · 현재 불러온 실행 목록에 없음'}</small></button>`
  }
  function relation(d,i,editing=false) {
    const a=card(d.id)
    const hint=d.runId?' · '+compact(d.runId)+(d.candidate?' · '+e(d.candidate):''):''
    return `<div class="pb-pair"><span>${e(a?.title||'연결 확인')} · ${gate[d.gate]}${hint}</span>
      ${editing?action('undepend','해제',i,'unlink','plain'):action('select','보기',d.id,'next','plain')}</div>`
  }
  function details(c) {
    const bot=task(c.taskId)
    const linked=new Set(ids(c))
    const next=state.board.runs.filter(r=>linked.has(r.parentId) && !linked.has(r.id))
    return `<div class="pb-details">
      ${sub('메모',c.body)}${sub('질문',c.question)}${sub('기록한 답',c.answer)}
      ${sub('결론',c.decision)}${sub('선택 근거',c.reason)}${sub('완료 조건',c.criteria)}
      ${bot?sub('봇 업무',bot.bot+' · '+bot.title+' · '+(bot.status==='done'?'완료':bot.status==='needs_response'?'답변 대기':'진행 중')):''}
      ${c.depends.length?'<h4>선행 조건</h4>'+c.depends.map((d,i)=>relation(d,i)).join(''):''}
      ${c.references.length?'<h4>참고</h4>'+c.references.map(k=>action('select',short(card(k)?.title||'',28),k,'link')).join(''):''}
      ${c.links.length?'<h4>관련 실행 · 담당자</h4>'+c.links.map((l,i)=>linkPanel(c,l,i)).join(''):''}
      ${next.length?`<details><summary>연결 가능한 후속 실행 · ${next.length}건</summary>
        ${next.map(r=>`<div class="pb-pair"><span>${e(runTitle(r))}</span>${action('child','연결 검토',c.id+'/'+r.id,'link','plain')}</div>`).join('')}</details>`:''}
      <div class="pb-row">
        ${action('edit','수정',c.id,'settings')}
        ${c.kind==='topic'&&c.decision?action('promote','작업으로',c.id,'plus'):''}
        ${c.ready&&open(c)?action('preview','초안 검토',c.id,'flow','primary'):''}
        ${ids(c).length>=2?action('review','누적 리뷰',c.id,'list'):''}
        ${c.decision&&c.ready&&c.stage==='done'&&!c.localOnly?action('memory','기억 고정 검토',c.id,'save'):''}
      </div>
      ${c.history.length?`<details><summary>변경 이력 · ${c.history.length}건</summary>
        ${c.history.map(h=>`<div class="pb-version"><small>${clock(h.at)} · ${phase[h.stage]}</small><strong>${e(h.title)}</strong>${sub('결론',h.decision)}${sub('근거',h.reason)}${sub('답변',h.answer)}</div>`).join('')}</details>`:''}
      <div class="pb-row">${action('export','제목·결론·완료 조건을 MD로',c.id,'file','plain')}${action('remove','삭제',c.id,'trash','plain danger')}</div>
    </div>`
  }
  function renderCard(c) {
    const selected=state.focus===c.id, here=ctx.current()?.id
    const linked=c.links.some(l=>l.runId===here && (!l.roleId||ctx.role()===l.roleId))
    return `<article class="pb-card${selected?' is-selected':''}${linked?' is-linked':''}">
      <button type="button" class="pb-head" data-pb="select" data-pbid="${c.id}" aria-expanded="${selected}">
        <small><span>${c.kind==='ticket'?'작업':'논의'} · ${c.stage==='done'&&!c.ready?'재검토 필요':phase[c.stage]}${c.localOnly?' · 로컬 전용':''}</span>
        <span>${linked?'현재 선택 · ':''}${clock(c.updated)}</span></small>
        <strong>${e(c.title)}</strong>
        ${!selected && c.decision?`<span>${e(short(c.decision,85))}</span>`:''}
        <small>${c.owner?'담당 '+e(c.owner)+' · ':''}실행 ${ids(c).length}개 · 선행 ${c.depends.length}개</small>
        ${c.stage==='dropped'?'':c.blocks.map(b=>`<span class="pb-block">${icon('warn',13)} ${e(b)}</span>`).join('')}
      </button>${selected?details(c):''}</article>`
  }
  function drawRows() {
    const {mode,search,board}=state
    const matches=board.cards.filter(c=>boardMatches(c,mode,ctx.current()?.id,search))
    const ask=mode==='all'||mode==='question'||mode==='here'
    const pending=board.questions.filter(q=>ask && (mode!=='here'||q.runId===ctx.current()?.id) &&
      q.text.toLowerCase().includes(search.trim().toLowerCase()))
    const list=$('[data-pb-list]')
    const focus=list.contains(document.activeElement) ? document.activeElement.dataset : null
    const expanded=new Set([...list.querySelectorAll('details[open]')]
      .map(section=>section.querySelector('summary')?.textContent))
    const summary=$('[data-pb-count]')
    const waiting=board.cards.filter(c=>boardMatches(c,'question')).length
    summary.textContent='진행 '+board.cards.filter(open).length+' · 실행 질문 '+board.questions.length+' · 카드 질문 '+waiting
    const overlaps=(board.overlaps||[]).filter(x=> mode==='all' || (mode==='here' && x.runIds.includes(ctx.current()?.id)))
    const warning=overlaps.length?`<details class="pb-question"><summary>변경 범위가 겹치는 파일 · ${overlaps.length}개</summary>
      <small>현재 실행에서 변경할 수 있는 경로입니다. 실제 파일 잠금은 적용 단계에서 확인합니다.</small>
      ${overlaps.map(x=>`<p>${e(x.path)}</p><div class="pb-row">${x.runIds.map(k=>canJump(k)?
        action('overlap',runTitle(run(k)),k,'flow','plain'):'<small>'+e(runTitle(run(k)))+'</small>').join('')}</div>`).join('')}</details>`:''
    list.innerHTML=warning+pending.map(q=>`<article class="pb-question">
      <small>${e(runTitle(run(q.runId)))} · ${e(q.roleId||'실행')}${q.expiresAt?' · '+clock(q.expiresAt)+'까지':''}</small>
      <p>${e(q.text)}</p><div class="pb-row">${canJump(q.runId)?action('answer','실행에서 답변',q.questionId,'chat'):''}
      ${action('pin','논의로 저장',q.questionId,'plus','plain')}</div></article>`).join('')+
      matches.map(renderCard).join('')+
      (!pending.length&&!matches.length&&!warning?`<div class="pb-empty">${icon('chat',24)}<b>${board.cards.length?'표시할 항목이 없습니다.':'첫 결정을 기록하세요.'}</b>
        <span>${board.cards.length?'필터나 검색어를 바꿔 보세요.':'실행과 노드를 연결하고, 다음 작업이 기다리는 조건을 지정할 수 있습니다.'}</span></div>`:'')
    for(const section of list.querySelectorAll('details')) {
      if(expanded.has(section.querySelector('summary')?.textContent))section.open=true
    }
    if(focus?.pb) {
      const hit=[...list.querySelectorAll('[data-pb]')].find(b=>b.dataset.pb===focus.pb && b.dataset.pbid===focus.pbid)
      hit?.focus({preventScroll:true})
    }
  }
  function listView() {
    const {board}=state
    el.innerHTML=`<div class="pb-summary"><span data-pb-count></span>
      ${action('refresh','갱신','','refresh','plain')}</div>
      <div class="pb-row">${action('new','논의','','plus','primary')}${action('new','작업','ticket','plus')}
      ${board.tasks.length?action('new','봇 업무 연결','bot','bot'):''}</div>
      <input data-pb-search type="search" aria-label="카드 검색" placeholder="결정, 담당자, 질문 검색" value="${e(state.search)}">
      <div class="pb-filter">${Object.entries(filters).map(([key,title])=>
        `<button type="button" data-pb="filter" data-pbid="${key}" class="tiny plain" aria-pressed="${key===state.mode}">${title}</button>`).join('')}</div>
      <div class="pb-error" data-pb-error role="alert" hidden></div>
      <div data-pb-list></div><small>이 폴더의 PC 기록입니다. 모델이나 휴대폰으로 자동 전송하지 않습니다.</small>`
    drawRows()
  }
  function fillQuestion(q) {
    openEdit({kind:'topic',title:short(q.text.replace(/\s+/g,' '),90),question:q.text,links:[{runId:q.runId,roleId:q.roleId}]})
  }
  function openEdit(seed) {
    const c={kind:'topic',title:'',owner:'',stage:'open',depends:[],references:[],links:[],...structuredClone(seed)}
    if(c.links.some(l=>run(l.runId)?.localOnly) || c.taskId)c.localOnly=true
    state.draft=c
    const others=state.board.cards.filter(a=>a.id!==c.id)
    const area=(field,title,limit,rows=2)=>`<label>${title}<textarea name="${field}" rows="${rows}" maxlength="${limit}">${e(c[field]||'')}</textarea></label>`
    const current=ctx.current()?.id
    el.innerHTML=`<div class="pb-editor">
      <div class="pb-pair"><strong>${c.id?'카드 수정':'새 카드'}</strong>${action('cancel','닫기','','close','plain')}</div>
      <div class="pb-columns"><label>유형<select name="kind">${options({topic:'논의',ticket:'작업'},c.kind)}</select></label>
      <label>상태<select name="stage">${options(phase,c.stage)}</select></label></div>
      <label>제목<input name="title" required maxlength="96" value="${e(c.title)}" placeholder="무엇을 결정해야 하나요?"></label>
      <label>담당자<input name="owner" maxlength="80" value="${e(c.owner)}" placeholder="역할 또는 별칭"></label>
      ${area('body','메모',1800)}${area('decision','현재 결론',1200)}${area('reason','선택 근거',900)}
      ${area('criteria','완료 조건',1000)}
      <details ${c.question?'open':''}><summary>질문과 답변</summary>
        ${area('question','확인할 질문',400)}${area('answer','기록할 답',800)}
        <small>저장한 답은 메모입니다. 대기 중인 질문은 해당 실행에서 따로 답하세요.</small></details>
      <label>봇 업무<select name="taskId">${opt('','연결 안 함',c.taskId)}${state.board.tasks.map(t=>opt(t.id,t.bot+' · '+short(t.title),c.taskId)).join('')}</select></label>
      <div class="pb-box"><strong>관련 실행과 노드</strong><div data-pb-links></div>
      ${state.board.runs.length?`<select data-pb-run aria-label="연결할 실행">${state.board.runs.map(r=>opt(r.id,runTitle(r),current)).join('')}</select>
       <select data-pb-role aria-label="연결할 역할"></select>${action('link','이 실행 연결','','link')}`:'<small>현재 폴더에 실행 기록이 없습니다.</small>'}</div>
      ${others.length?`<div class="pb-box"><strong>선행 조건과 참고</strong>
        <div data-pb-deps></div>
        <select data-pb-parent aria-label="연결할 카드">${others.map(a=>opt(a.id,a.title)).join('')}</select>
        <select data-pb-gate aria-label="관계">${options({reference:'참고만',...gate},'reference')}</select>
        <div data-pb-evidence></div>${action('depend','관계 추가','','link')}
        <small>참고는 진행을 막지 않습니다. 선행 조건 충족 뒤에도 직접 검토해야 실행됩니다.</small></div>`:''}
      <label class="pb-check"><input name="localOnly" type="checkbox" ${c.localOnly?'checked disabled':''}>로컬 모델로만 초안 만들기</label>
      <small>로컬 전용은 해제할 수 없습니다. 봇 업무와 비공개 실행을 연결할 때도 적용됩니다.</small>
      <div class="pb-error" data-pb-error role="alert" hidden></div>
      <div class="pb-row pb-save">${action('save','카드 저장','','save','primary')}${action('cancel','취소')}</div>
    </div>`
    linked()
    roles(true)
    relations()
    if(c.taskId&&!c.id)chooseTask()
    $('[name=title]').focus()
  }

  function linked(){
    $('[data-pb-links]').innerHTML=state.draft.links.map(formLink).join('')
  }
  function roles(current=false){
    const select=$('[data-pb-role]')
    if(!select)return
    const r=run($('[data-pb-run]').value)
    select.innerHTML=opt('','실행 전체')+r.roles.map(a=>opt(a.id,a.title+' · '+a.id,current?ctx.role():'')).join('')
  }
  function chooseTask(){
    const t=task($('[name=taskId]').value)
    if(!t)return
    const title=$('[name=title]'), criteria=$('[name=criteria]')
    if(!title.value)title.value=t.title.slice(0,96)
    if(!criteria.value)criteria.value=t.criteria
    if(t.runId && !state.draft.links.some(l=>l.runId===t.runId)) {
      state.draft.links.push({runId:t.runId})
      linked()
    }
    $('[name=localOnly]').checked=true
  }
  function relations() {
    if(!$('[data-pb-deps]'))return
    const c=state.draft
    $('[data-pb-deps]').innerHTML=c.depends.map((d,i)=>relation(d,i,true)).join('')+
      c.references.map((k,i)=>`<div class="pb-pair"><span>참고 · ${e(card(k)?.title)}</span>${action('unref','해제',i,'unlink','plain')}</div>`).join('')
    const kind=$('[data-pb-gate]').value, parent=card($('[data-pb-parent]').value)
    const options=ids(parent).map(run).filter(Boolean)
    $('[data-pb-evidence]').innerHTML=['checked','reviewed','applied'].includes(kind)?
      options.length?`<select aria-label="선행 실행" data-pb-source>${options.map(r=>opt(r.id,runTitle(r))).join('')}</select>
        <div data-pb-candidates></div>`:'<small>선행 카드에 실행을 먼저 연결하세요.</small>':''
    candidates()
  }
  function candidates(){
    const select=$('[data-pb-source]')
    if(!select)return
    const r=run(select.value)
    $('[data-pb-candidates]').innerHTML=$('[data-pb-gate]').value==='checked' && r.candidates.length?
      `<select aria-label="검사 대상" data-pb-candidate>${opt('','실행의 최종 검사')}${r.candidates.map(a=>opt(a.id,'후보 '+a.id+(a.passed?' · 통과':''))).join('')}</select>`:''
  }
  async function refresh() {
    if(closed||saving||state.draft||state.preview||!dir)return
    const serial=++seq
    try {
      const result=await post('view')
      if(serial!==seq||closed||state.draft||state.preview)return
      const was=state.board
      state.board=result
      if(first){
        first=false
        const p=ctx.pin?.()
        if(p){
          const q=result.questions.find(q=>q.runId===p.runId && q.questionId===p.questionId)
          if(q)return fillQuestion(q)
          if(run(p.runId))return openEdit({links:[{runId:p.runId,roleId:p.roleId||undefined}]})
        }
      }
      if (!was || was.revision!==result.revision || !!was.tasks.length!==!!result.tasks.length || !$('[data-pb-list]'))listView()
      else drawRows()
    }catch(err){
      if(serial!==seq||closed)return
      if(!state.board)el.innerHTML=`<div class="pb-error" data-pb-error role="alert"></div>${action('refresh','다시 시도','','refresh')}`
      show(errors[err.message]||errorText(err.message))
    }
  }
  function finish(){
    state.draft=null
    state.preview=null
    state.mode='all'
    state.search=''
    listView()
  }
  function openCard(id){
    state.mode='all'
    state.search=''
    state.focus=state.focus===id?'':id
    listView()
    const target=[...el.querySelectorAll('.pb-head')].find(b=>b.dataset.pbid===id)
    if(target) {
      target.focus({preventScroll:true})
      target.scrollIntoView({block:'nearest'})
    }
  }
  async function save(){
    const draft=state.draft
    const {kind,stage,title,owner,body,criteria,decision,reason,question,answer,taskId}=
      Object.fromEntries([...el.querySelectorAll('[name]')].map(x=>[x.name,x.value.trim()]))
    if(!title){$('[name=title]').focus();return show('제목을 입력하세요.')}
    const input={id:draft.id,kind,stage,title,owner,body,criteria,decision,reason,question,answer,
      taskId:taskId||undefined,links:draft.links,depends:draft.depends,references:draft.references,
      localOnly:$('[name=localOnly]').checked}
    const result=await post('save',{revision:state.board.revision,card:input})
    if(closed)return
    state.board=result
    state.focus=result.changed.cardId
    finish()
    ctx.toast('카드를 PC에 저장했습니다.')
  }
  async function preview(c) {
    const p=await post('draft',{cardId:c.id,stamp:c.stamp})
    if(closed)return
    state.preview=p
    el.innerHTML=`<div class="pb-editor"><strong>캔버스 초안 미리보기</strong>
      <p>제목과 메모, 현재 결론, 완료 조건만 옮깁니다. 연결한 자료와 답변, 승인 권한은 포함하지 않습니다.</p>
      <pre>${e(p.goal)}</pre>
      <small>${p.localOnly?'로컬 모델만 사용할 수 있습니다. ':''}초안을 만든 후 모델과 파일, 전달 범위를 확인하세요. 지금은 호출하지 않습니다.</small>
      <div class="pb-error" data-pb-error role="alert" hidden></div>
      <div class="pb-row">${action('draft','캔버스 초안 만들기',c.id,'flow','primary')}${action('cancel','취소')}</div></div>`
  }
  function exportNote(c){
    const url=URL.createObjectURL(new Blob([decisionMarkdown(c)],{type:'text/markdown;charset=utf-8'}))
    const anchor=document.createElement('a')
    anchor.href=url
    anchor.download='DayDream-'+c.id.slice(0,8)+'.md'
    anchor.click()
    setTimeout(()=>URL.revokeObjectURL(url),5000)
  }
  async function click(evt){
    const btn=evt.target.closest('button[data-pb]')
    if(!btn || closed || saving)return
    const {pb:name,pbid:key}=btn.dataset
    if(name==='refresh')return refresh()
    const c=card(key), d=state.draft
    const q=state.board.questions.find(q=>q.questionId===key)
    const runId=ctx.current()?.id, active=run(runId)
    saving=true
    seq++
    btn.disabled=true
    try {
      switch(name) {
        case 'filter':
          state.mode=key
          listView()
          break
        case 'select':
          if(btn.matches('.pb-head')) {
            state.focus=state.focus===key?'':key
            drawRows()
            const hit=[...el.querySelectorAll('.pb-head')].find(b=>b.dataset.pbid===key)
            hit?.focus({preventScroll:true})
          } else openCard(key)
          break
        case 'jump': {
          const [id,i]=key.split('/')
          const link=card(id).links[Number(i)]
          await ctx.jump(link.runId,stale(run(link.runId),link)?undefined:link.roleId)
          break
        }
        case 'overlap': await ctx.jump(key); break
        case 'child': {
          const [cardId,runId]=key.split('/')
          const parent=card(cardId)
          openEdit({...parent,links:[...parent.links,{runId}]})
          break
        }
        case 'pin': fillQuestion(q); break
        case 'answer': await ctx.jump(q.runId,q.roleId); break
        case 'new':
          openEdit({kind:key?'ticket':'topic',taskId:key==='bot'?state.board.tasks[0].id:undefined,
            links:active&&!key?[{runId,roleId:ctx.role()||undefined}]:[]})
          break
        case 'promote':
          openEdit({kind:'ticket',title:c.title,body:c.decision,criteria:c.criteria,localOnly:c.localOnly,
            depends:[{id:c.id,gate:'decision'}]})
          break
        case 'edit': openEdit(c); break
        case 'preview': await preview(c); break
        case 'draft':
          if(await ctx.draft(state.preview) && !closed)finish()
          break
        case 'review': await ctx.review(ids(c),c.title);break
        case 'memory': await ctx.memory(c.decision);break
        case 'export': exportNote(c);break
        case 'link': {
          const runId=$('[data-pb-run]').value, roleId=$('[data-pb-role]').value||undefined
          const attempt=run(runId).roles.find(a=>a.id===roleId)?.attempt
          if(!d.links.some(l=>l.runId===runId && l.roleId===roleId && (!l.attempt||l.attempt===attempt)))
            d.links.push({runId,roleId,attempt})
          if(run(runId).localOnly)$('[name=localOnly]').checked=true
          linked()
          break
        }
        case 'unlink': d.links.splice(Number(key),1);linked();break
        case 'depend': {
          const id=$('[data-pb-parent]').value, gate=$('[data-pb-gate]').value
          if(gate==='reference'){
            if(!d.references.includes(id))d.references.push(id)
          }else{
            const runId=$('[data-pb-source]')?.value, candidate=$('[data-pb-candidate]')?.value||undefined
            if(gate!=='decision'&&!runId)return show('선행 카드에 실행을 먼저 연결하세요.')
            if(!d.depends.some(x=>x.id===id && x.gate===gate && x.runId===runId && x.candidate===candidate))
              d.depends.push({id,gate,runId,candidate})
          }
          relations()
          break
        }
        case 'undepend': d.depends.splice(Number(key),1);relations();break
        case 'unref': d.references.splice(Number(key),1);relations();break
        case 'cancel': finish();break
        case 'save': await save();break
        case 'remove':
          if(!confirm('이 카드와 카드 이력을 PC에서 삭제할까요? 연결된 실행과 실제 파일은 그대로 유지됩니다.'))break
          state.board=await post('remove',{revision:state.board.revision,cardId:c.id})
          if(!closed)finish()
          break
      }
    } catch(err) {
      show(errors[err.message]||errorText(err.message))
    } finally {
      saving=false
      btn.disabled=false
      if(name==='cancel')void refresh()
      else if(['jump','answer','overlap'].includes(name))cleanup.sync()
    }
  }
  el.onclick=click
  el.oninput=evt=>{
    if(evt.target.matches('[data-pb-search]')) {
      state.search=evt.target.value
      drawRows()
    }
  }
  el.onchange=evt=>{
    const target=evt.target
    if(target.matches('[data-pb-parent], [data-pb-gate]'))relations()
    if(target.matches('[data-pb-source]'))candidates()
    if(target.matches('[data-pb-run]'))roles()
    if(target.matches('[name=taskId]'))chooseTask()
  }
  el.onkeydown=event=>{
    if(event.isComposing || !['ArrowDown','ArrowUp'].includes(event.key) || !event.target.matches('.pb-head'))return
    const cards=[...el.querySelectorAll('.pb-head')]
    const index=cards.indexOf(event.target)
    event.preventDefault()
    cards[(index+(event.key==='ArrowDown'?1:cards.length-1))%cards.length]?.focus()
  }
  const selection=()=>JSON.stringify([ctx.current()?.id,ctx.role(),ctx.runs().map(r=>[r.id,r.stateVersion])])
  const cleanup=()=>{
    closed=true
    clearInterval(timer)
    el.remove()
  }
  cleanup.sync=()=>{
    if(closed || saving || state.draft || state.preview || !dir)return
    const next=selection()
    if(next!==changeKey){
      changeKey=next
      void refresh()
    }
  }
  const timer=setInterval(()=>{if(!document.hidden && !el.contains(document.activeElement))void refresh()},15000)
  if(dir){
    el.innerHTML='<small>폴더의 질문과 결정 기록을 불러오는 중…</small>'
    cleanup.sync()
  }else el.innerHTML='<p>먼저 작업 폴더를 선택하세요.</p>'
  return cleanup
}

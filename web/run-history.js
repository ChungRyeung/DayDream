import {e,compact,stamp,badge,tasks,providers,roleName,kv,errorText,label as statusLabel,filename} from './ui.js'
import {mayRerun,needsRulePlan} from './canvas-reply.js'
import {mountDelegations} from './subtasks.js'
import {usageBadge} from './usage-report.js'
const states={connected:'참여 CLI 시작',prepared:'입력 준비',submitted:'Enter 전달',adopted:'결과 채택',gap:'출력 일부 누락',parked:'CLI 보관',reattached:'재연결',closed:'프로세스 종료'}
const clean=r=>r&&!r.collected&&r.sessionState!=='deleted'
const same=(a,b)=>a.input.dir.toLowerCase()===b.input.dir.toLowerCase()
const label=(run,id)=>run.input.graph?.nodes.find(n=>n.id===id)?.label||roleName(id)
const nav=(run,role,title)=>`<button type="button" class="tiny" data-visit="${e(run.id)}" data-node="${e(role||'')}">${e(title)}</button>`
export function lineage(selected,records) {
  const index=new Map(records.filter(r=>clean(r)&&same(selected,r)).map(r=>[r.id,r]))
  const attempts=new Map(),edges=new Map(),parent=new Map()
  for(const r of index.values()){
    for(const a of [...(r.team?.attempts||[]),...Object.values(tasks(r))]){
      if(a.attemptId&&!a.sourceAttempt)attempts.set(a.attemptId,{run:r,id:a.id})
    }
    const id=r.parentId||r.input.rerun?.parentId
    if(!index.has(id)||id===r.id)continue
    parent.set(r.id,id)
    if(!edges.has(id))edges.set(id,[])
    edges.get(id).push(r.id)
  }
  const seen=new Set(),path=new Set()
  let root=selected.id
  while(parent.has(root)&&!path.has(root)){path.add(root);root=parent.get(root)}
  const stack=[[root,0]],rows=[]
  while(stack.length){
    const [id,depth]=stack.pop()
    if(seen.has(id)||!index.has(id))continue
    seen.add(id)
    rows.push({run:index.get(id),depth})
    for(const cid of edges.get(id)??[])stack.push([cid,depth+1])
  }
  return {rows,attempts}
}
export function progressFor(role,info,live){
  const events=(info?.log||[]).filter(x=>x.role===role.id&&x.attempt===role.attemptId)
  const active=live?.console?.turns?.find(t=>t.role===role.id&&t.attempt===role.attemptId)
  const conn=info?.connections?.find(x=>x.role===role.id&&x.attempt===role.attemptId&&(!active||x.call===active.call))
  const call=active?.call??conn?.call??events.at(-1)?.call
  const latest=events.filter(x=>x.call===call)
  const offset=latest.findLastIndex(x=>x.step==='connected')
  const since=latest.slice(Math.max(offset,0))
  const has=step=>since.some(x=>x.step===step)
  const result=has('adopted')?'사용자가 채택함':role.sourceAttempt?'기존 결과 재사용':
    role.state==='completed'?'역할 결과 기록됨':role.state==='question'?'질문 대기':'확인되지 않음'
  const submit=has('submitted')||active?.submitted?'Enter 전달 · 제공자 접수 별도 확인':
    has('prepared')||active?.placed?'입력 준비 · 제출 미확인':'제출 기록 없음'
  const connection=conn?.until?'보관 중 · '+new Date(conn.until).toLocaleTimeString('ko-KR')+'까지':
    conn?.state==='running'?'실행 중':conn?'연결 준비':active?.interactive?'직접 참여 대기':
    active?'자동 실행 중':has('closed')?'종료':info?'활성 연결 없음':'연결 확인 중'
  return {events,connection,submit,result,call,gap:latest.some(x=>x.step==='gap'),interactive:!!active?.interactive,parked:!!conn?.until}
}
function historyMarkup(ctx,r,info,live){
  const {rows,attempts}=lineage(r,ctx.runs())
  const roles=tasks(r),selected=Object.hasOwn(roles,ctx.role())?ctx.role():Object.keys(roles)[0]
  const x=roles[selected]
  const p=x&&progressFor({...x,id:selected},info,live)
  const restart=r.state==='unknown'||r.phase==='interrupted'
  const review=r.review
  const pending=!!r.receiptId
  return `<div class="dd-h-section"><strong>실행 계보 · ${rows.length}</strong>
    <button class="tiny" data-history-action="review">함께 검토</button></div>
    <div class="dd-lineage">${rows.map(({run:q,depth})=>`<button type="button" class="dd-leaf depth-${Math.min(depth,4)}"
    data-visit="${e(q.id)}" aria-pressed="${q.id===r.id}">
      <small>${depth?'↳ '+(q.input.rerun?.intent==='replace'?'대체 실행':q.input.rerun?.intent==='compare'?'독립 비교':q.input.rerun?'부분 재실행':'후속 실행'):'기준 실행'} · ${compact(q.id)} · ${stamp(q.createdAt)}</small>
      <span>${e(q.input.goal.slice(0,60))}</span>${badge(q.state)}</button>`).join('')}</div>
    <h3>역할과 시도</h3>
    <div class="dd-role-tiles">${Object.entries(roles).map(([id,a])=>`<button data-visit="${e(r.id)}" data-node="${e(id)}" aria-pressed="${id===selected}">
    ${e(label(r,id))} ${badge(a.state)}<small>${e(providers[a.provider]||a.provider||'이 PC')} · ${a.sourceAttempt?'재사용':compact(a.attemptId)}</small></button>`).join('')}</div>
    ${!x?'':`<article class="card">
      <div class="dd-h-section"><strong>${e(label(r,selected))}</strong><button class="tiny" data-desk="usage" data-desk-role="${e(selected)}">${usageBadge(r,selected,live)}</button></div>
      <div title="${e(r.input.dir)}">${kv('작업 폴더',filename(r.input.dir))}</div>${kv('모델',x.actualModel||x.model||'기본값')}
      ${kv('쓰기 범위',x.writePaths?.join(', ')||'기록 없음')}
      ${x.sourceAttempt?`<p>${attempts.has(x.sourceAttempt)?nav(attempts.get(x.sourceAttempt).run,attempts.get(x.sourceAttempt).id,'원본 시도 열기'):'원본 기록 미확인'} · ${compact(x.sourceAttempt)}</p>`:''}
      ${x.referenceDelivery?.sources.map(src=>`<p>참고 변경 ${nav(r,src.id,label(r,src.id))} · 시도 ${compact(src.attempt)} · ${src.bytes} B</p>`).join('')||''}
      ${r.team?kv('CLI 연결',p.connection)+kv('입력',p.submit):kv('요청',r.delivery)}
      ${kv('결과',p.result)}
      ${p.gap?'<p class="ask">일부 출력이 누락됐습니다. 전체 응답과 실제 변경을 확인하세요.</p>':''}
      ${x.reason?`<p class="ask">${e(errorText(x.reason))}</p>`:''}
      ${p.events.length?`<details><summary>CLI 기록 · ${p.events.length}건</summary>${p.events.map(evt=>`<p>${stamp(evt.at)} · ${compact(evt.call)} · ${e(states[evt.step])}</p>`).join('')}</details>`:''}
      ${p.interactive?`<button class="tiny" data-history-action="cli">${p.parked?'보관한 CLI에서 재연결 확인':'참여 CLI 보기'}</button>`:''}
    </article>`}
    <h3>검사와 원본 반영</h3>
    ${kv('검사',statusLabel(review?.check?.status||r.check?.status))}
    ${kv('최종본',review?review.finalHash.slice(0,12):'최종본 없음')}
    ${kv('영수증',pending?(r.receiptState||r.state)+' · '+r.receiptId.slice(0,9):'발급 전')}
    ${pending?'<p class="note">다시 실행하기 전에 적용 내역과 Undo·복구 범위를 확인하세요.</p>':''}
    ${restart?'<p class="ask">이전 실행이 중단되었습니다. 접수 여부가 불명확한 요청을 자동으로 다시 보내지 않습니다. 기존 파일과 영수증을 확인하세요.</p>':''}
    <div class="dd-readout">
    <button data-history-action="details">기록·검사</button><button data-history-action="diff">변경 보기</button>
    <button data-history-action="result">${pending?'영수증·복구':'실행 상세'}</button>
    ${r.input.graph&&!r.input.automation&&!r.input.localInference&&!pending&&(mayRerun(r)||needsRulePlan(r)||restart)?
      `<button data-history-action="rerun">${restart?'새 초안 검토':needsRulePlan(r)?'공통 지시 유지 · 부분 재실행':'부분 재실행 검토'}</button>`:''}</div>`
}
export function mountHistory(root,ctx){
  root.innerHTML='<div data-history></div><div data-subtasks></div>'
  const body=root.firstElementChild
  let stopped=false,generation=0,lastRun,info,live,error='',html
  const jobs=mountDelegations(root.lastElementChild,ctx)
  function draw(){
    const r=ctx.current()
    const next=clean(r)?historyMarkup(ctx,r,info,live)+(error?`<p class="ask">${e(error)}</p>`:''):
      '<section class="desk-blank">실행 목록에서 기록을 선택하세요.</section>'
    if(html!==next){
      const opened=body.querySelector('details')?.open
      const focused=body.contains(document.activeElement)?document.activeElement:null
      const buttons=[...body.querySelectorAll('button')]
      const i=buttons.indexOf(focused)
      body.innerHTML=html=next
      if(opened&&body.querySelector('details'))body.querySelector('details').open=true
      if(i>=0){
        const candidate=body.querySelectorAll('button')[i]
        if(candidate&&JSON.stringify(candidate.dataset)===JSON.stringify(focused.dataset))candidate.focus({preventScroll:true})
      }
    }
    jobs.sync(r,live)
  }
  async function load(){
    const r=ctx.current()
    if(!clean(r)||stopped||document.hidden)return
    const n=++generation
    try {
      const [status,events]=await Promise.all([
        ctx.post('/studio/progress',{runId:r.id}),
        r.team?ctx.get('/runs/'+r.id+'/live'):null])
      if(stopped||generation!==n||r.id!==ctx.current()?.id)return
      info=status
      if(!live||!events||events.revision>=live.revision)live=events
      error=''
    }catch{
      if(stopped||generation!==n||r.id!==ctx.current()?.id)return
      info=live=null;error='최근 연결을 확인하지 못했습니다. 기록을 갱신하세요.'
    }
    draw()
  }
  function sync(){
    if(lastRun!==ctx.current()?.id){
      lastRun=ctx.current()?.id;info=null;live=null;error='';void load()
    }
    const update=ctx.live()
    if(lastRun&&update?.runId===lastRun&&(!live||update.revision>=live.revision))live=update
    draw()
  }
  body.addEventListener('click',event=>{
    const b=event.target.closest('button')
    if(!b)return
    Promise.resolve().then(async()=>{
      const r=ctx.current()
      if(!clean(r))return
      if(b.dataset.visit)return ctx.jump(b.dataset.visit,b.dataset.node)
      switch(b.dataset.historyAction){
        case 'details':return ctx.details(1)
        case 'diff':return ctx.details(0)
        case 'result':return ctx.step('result')
        case 'cli':return ctx.jump(r.id,ctx.role())
        case 'rerun':return ctx.rerun(r.id,ctx.role())
        case 'review':return ctx.review(lineage(r,ctx.runs()).rows.map(x=>x.run.id),'연결된 실행')
      }
    }).catch(err=>ctx.toast(err.message))
  })
  sync()
  const timer=setInterval(load,2800)
  return Object.assign(()=>{stopped=true;clearInterval(timer);jobs.destroy()}, {sync})
}

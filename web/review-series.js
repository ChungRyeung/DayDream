import {e,compact,stamp,badge,errorText} from './ui.js'
const errors={
  SERIES_SCOPE:'같은 폴더에 남아 있는 실행만 선택하세요.',
  SERIES_LIMIT:'자료가 큽니다. 검토할 실행을 더 적게 선택하세요.',
  STALE_SERIES:'검토 대상이나 메모가 바뀌었습니다. 다시 비교하세요.',
  SECRET_DETECTED:'민감한 내용이 감지되어 표시하지 않습니다.',
  NO_PATCH:'검토할 코드 변경안이 없습니다.'
}
export function reviewerDetails(row,v,run){
  const team=run?.id===row.id&&!run.collected&&run.sessionState!=='deleted'?run.team:null
  const role=team?.roles?.[v.role]
  const current=!!role&&role.attemptId===v.attempt
  const match=team?.reviews?.find(x=>x.attemptId===v.attempt&&x.roleId===v.role&&
    x.targetHash===v.target&&x.verdict===v.verdict&&x.scope===v.scope)
  const issues=match?.findings?.map(f=>`<li><b>${e(f?.path||'검토 범위 전체')}${f?.line?' · '+e(f.line)+'행':''}</b>
    <p>${e(f?.request||'검토 의견 확인')}</p>${f?.evidence?`<small>${e(f.evidence)}</small>`:''}</li>`).join('')
  return `<section class="dd-hop">
    <b>${e(v.role)} ${e(v.model||'')}</b> · ${badge(v.verdict)}
    <p>${e(v.scope)} · 대상 ${compact(v.target)} · 시도 ${compact(v.attempt)} · 지적 ${v.findings}건</p>
    ${match?.summary?`<p>${e(match.summary)}</p>`:''}
    ${issues?`<details><summary>검토 당시 지적 사항</summary><ul>${issues}</ul></details>`:''}
    ${current?`<button class="tiny" data-review-jump="${e(row.id)}" data-review-role="${e(v.role)}" data-review-attempt="${e(v.attempt)}">리뷰 담당 열기</button>`:'<small>이전 시도 기록</small>'}
  </section>`
}
export function mountReview(root,ctx){
  const selection=ctx.selection()
  const dir=ctx.dir().toLowerCase()
  const choices=ctx.runs().filter(r=>r.input.dir.toLowerCase()===dir&&!r.collected&&r.sessionState!=='deleted')
  const picked=new Set(selection?.runIds??[ctx.current()?.id])
  const ids=choices.filter(r=>picked.has(r.id)&&(r.patchHash||r.review)).slice(0,32).reverse().map(r=>r.id)
  const entries=choices.filter(r=>r.patchHash||r.review)
  root.innerHTML=`<h3>${e(selection?.title||'프로젝트 누적 리뷰')}</h3>
    <p class="note">기록된 변경안을 실행 생성 순서로 비교합니다. 원본을 변경하거나 모델을 호출하지 않습니다.</p>
    <div class="dd-series-picker">${entries.map(r=>`<label><input type="checkbox" value="${e(r.id)}" ${ids.includes(r.id)?'checked':''}>
    <span>${e(r.input.goal.slice(0,72))}<small>${stamp(r.createdAt)} · ${compact(r.id)} · ${badge(r.state)}</small></span></label>`).join('')||'<p>변경안이 있는 실행이 없습니다.</p>'}</div>
    <button type="button" class="primary tiny" data-review-load>선택한 변경 비교</button>
    <p class="ask" role="status"></p><div data-review-report></div>`
  const $=sel=>root.querySelector(sel)
  const status=$('[role=status]'),output=$('[data-review-report]'),load=$('[data-review-load]')
  let report,closed=false,seq=0,busy=false,prior=''
  const read=()=>[...root.querySelectorAll('input:checked')].map(el=>el.value).reverse()
  const revision=()=>JSON.stringify(ctx.runs().filter(r=>read().includes(r.id)).map(r=>[r.id,r.stateVersion,r.review?.reviewHash,r.receiptState,r.collected,r.sessionState]))
  function invalidate(reason){
    seq++;report=null
    output.replaceChildren()
    status.textContent=reason
    load.disabled=!read().length||read().length>32
  }
  async function perform(save=false){
    if(busy||closed)return
    const runIds=read()
    if(!runIds.length||runIds.length>32)return invalidate('검토할 변경을 1~32개 선택하세요.')
    const n=++seq
    busy=true;load.disabled=true
    status.textContent=save?'검토 의견을 저장하는 중…':'저장된 변경과 판정을 대조하는 중…'
    prior=revision()
    try{
      if(save){
        if(!report)return
        await ctx.post('/review-series/note',{runIds,revision:report.revision,fingerprint:report.fingerprint,
          verdict:$('[data-series-verdict]').value,note:$('[data-series-note]').value.trim()})
        if(closed||seq!==n)return
        ctx.toast('PC에 검토 의견을 저장했습니다.')
      }
      const data=await ctx.post('/review-series/view',{runIds})
      if(closed||seq!==n)return
      if(revision()!==prior)return invalidate(errors.STALE_SERIES)
      report=data
      status.textContent=''
      output.innerHTML=`<h3>누적 변경 · ${data.entries.length}개 실행</h3>
        ${data.repeated.length?`<p class="ask">여러 번 수정된 파일 · ${e(data.repeated.join(', '))}</p>`:''}
        ${data.continuous?`<p>저장된 최종본 기준 · 현재 디스크와 차이가 있을 수 있습니다.</p><pre>${e(data.delta||'처음과 마지막 파일 내용이 같습니다.')}</pre>`:
          `<p class="ask">${data.conflicts.length?'변경 전후의 내용이 이어지지 않습니다. '+e(data.conflicts.join(', ')):'초안, 미완료 또는 되돌린 변경이 포함돼 있습니다.'} 아래에서 실행별로 확인하세요.</p>`}
        ${data.entries.map(row=>`<details class="card"><summary>${compact(row.id)} · ${row.basis==='final'?'최종본':row.basis==='proposal'?'변경 제안':'근거 없음'} · ${badge(row.state)}</summary>
        <p>검사 ${badge(row.check)} · ${compact(row.hash)}</p>
        <p>${row.files.map(e).join(', ')}</p>
        ${row.reviews.map(v=>reviewerDetails(row,v,ctx.runs().find(r=>r.id===row.id))).join('')}
        <button class="tiny" data-review-jump="${e(row.id)}">실행 열기</button><pre>${e(row.patch)}</pre></details>`).join('')}
        <h3>개인 검토 기록</h3>
        <p class="note">이 의견은 선택한 범위와 지문에 연결됩니다. 각 실행의 독립 리뷰 및 원본 적용 승인은 별도로 진행하세요.</p>
        <label>판정<select data-series-verdict><option value="checked">내용 확인</option><option value="changes_requested">추가 수정 필요</option></select></label>
        <label>검토 의견<textarea data-series-note maxlength="1500" rows="3"></textarea></label>
        <button type="button" data-series-save class="tiny">검토 의견 저장</button>
        ${data.previous.map(x=>`<article class="card"><strong>${x.verdict==='checked'?'내용 확인':'수정 요청'}</strong> · ${stamp(x.at)}
        <small>${x.fingerprint===data.fingerprint?'현재 대상':'이전 대상'} · ${compact(x.fingerprint)}</small><p>${e(x.note)}</p></article>`).join('')}`
    }catch(err){
      if(!closed&&seq===n){
        status.textContent=errors[err.message]||errorText(err.message)
        if(!save)output.replaceChildren()
      }
    }finally{busy=false;load.disabled=!read().length||read().length>32}
  }
  root.addEventListener('change',ev=>{if(ev.target.matches('input'))invalidate(read().length>32?'최대 32개를 선택하세요.':'')})
  root.addEventListener('click',ev=>{
    const b=ev.target.closest('button')
    if(!b)return
    if(b===load)void perform()
    if(b.hasAttribute('data-series-save')){
      if(!$('[data-series-note]').value.trim())return $('[data-series-note]').focus()
      void perform(true)
    }
    if(b.dataset.reviewJump){
      const {reviewJump:id,reviewRole:role,reviewAttempt:attempt}=b.dataset
      const run=ctx.runs().find(r=>r.id===id)
      if(role&&run?.team?.roles?.[role]?.attemptId!==attempt)return ctx.toast(errors.STALE_SERIES)
      void ctx.jump(id,role).catch(err=>ctx.toast(err.message))
    }
  })
  if(!ids.length)load.disabled=true
  else void perform()
  return Object.assign(()=>{closed=true;seq++},{sync(){
    if(prior&&report&&revision()!==prior){
      status.textContent=errors.STALE_SERIES
      report=null
      const b=$('[data-series-save]')
      if(b)b.disabled=true
    }
  }})
}

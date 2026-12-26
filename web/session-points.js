import { button, clock, compact, e, fold, kv, opt } from './ui.js'
import { fresh } from './launch.js'

const pointActions=(run,p)=>{
  const attrs=`data-id="${e(p.id)}"`
  if(!p.available)return ''
  return p.runId===run.id ? button('restore-branch','이 자료로 새 실행','branch','tiny',attrs)
    : button('open-context','원래 턴 열기','link','tiny',`data-id="${e(p.runId)}"`)
}
export function pointPanel(run, context) {
  const points=context.restorePoints
  if(!points || !context.memory)return ''
  const rows=[...points.items].reverse()
  if (!points.allowed && !rows.length)return ''
  return `<h3>사용자 복원 지점</h3>
    <p class="note">선택한 수정안과 참고 자료로 새 대화를 시작합니다. 모델의 계정 대화와 적용 권한은 이어지지 않습니다.</p>
    ${points.allowed ? button('restore-save','이 턴에서 지점 저장','plus','tiny') : ''}
    ${rows.length ? fold('이 세션의 지점 '+rows.length+'개',rows.map(p=>`<article class="card plain">
      <b>${e(p.title)}</b>
      ${kv('출처',compact(p.runId)+' · '+clock(p.createdAt))}
      ${p.available ? kv('참고 자료',p.selections.join(' · ') || '파일만')+kv('코드 파일',p.files.join(', ')) : ''}
      ${kv('만료',clock(p.expiresAt))}
      <div class="actions">${pointActions(run,p)}
      ${button('restore-drop','지점 회수','','tiny',`data-id="${e(p.id)}"`)}</div>
      </article>`).join(''),true) : ''}`
}
const field=id=>document.getElementById(id)
const rangeHtml=()=>`<label>요청 원문<textarea id="point-original" readonly rows="5" spellcheck="false"></textarea></label>
  <div class="actions"><button type="button" id="point-select">선택한 구간만 첨부</button>
  <button type="button" id="point-all">전체 첨부</button>
  <button type="button" id="point-none">첨부 해제</button></div>
  <p class="note" id="point-count" role="status"></p><pre id="point-excerpt"></pre>`
// textarea normalizes line endings. Convert the browser's selection back
// to offsets in the immutable original before sending a reference.
function rangeEditor() {
  const original=field('point-original'), excerpt=field('point-excerpt')
  let goal='', range
  function set(next){
    range=next
    excerpt.hidden=!range
    excerpt.textContent=range ? goal.slice(range.start,range.end) : ''
    field('point-count').textContent=range?'원문 '+excerpt.textContent.length+'자 선택':'선택한 원문 없음'
  }
  field('point-select').onclick=()=>{
    const offsets=[0]
    for(let i=0;i<goal.length;i++){
      if(goal[i]==='\r' && goal[i+1]==='\n')i++
      offsets.push(i+1)
    }
    const start=offsets[original.selectionStart], end=offsets[original.selectionEnd]
    set(start<end && goal.slice(start,end).trim() ? {start,end} : undefined)
  }
  field('point-none').onclick=()=>set()
  field('point-all').onclick=()=>set(goal?{start:0,end:goal.length}:undefined)
  return {
    load(text,selection){
      goal=text || ''
      original.value=goal
      set(selection)
    },
    value:()=>range,
  }
}
export function sourceDialog(s, r, turns, id, draft, {dialog,paint}) {
  const applicable=new Map(s.runs.filter(x=>x.hostSessionId===r.hostSessionId && !x.collected).map(x=>[x.id,x]))
  const options=turns.slice(-96).reverse().filter(t=>t.attachable!==false && applicable.has(t.runId))
  const previous=s.drafts.get(draft+'/source')
  if(previous && !options.some(t=>t.runId===previous)){
    s.drafts.delete(draft+'/source')
    s.drafts.delete(draft+'/source-range')
    paint()
  }
  if(!options.length)throw Error('현재 첨부할 수 있는 이전 지시가 없습니다. 회수·만료된 자료는 첨부할 수 없습니다.')
  const initial=id||s.drafts.get(draft+'/source')||''
  if(initial && !options.some(t=>t.runId===initial))throw Error('첨부할 턴을 다시 선택하세요.')
  let editor
  dialog('이전 지시 원문 첨부',
    `<label>이전 턴<select id="source-turn">${opt('','첨부 안 함')}${options.map(t=>
      opt(t.runId,t.sequence+'번째 턴 · '+t.state+' · '+t.runId.slice(0,8),initial)).join('')}</select></label>
      <p>이전 턴을 고르면 전체 지시와 실패 위치를 첨부합니다. 원문의 일부를 드래그한 뒤 구간 첨부를 선택할 수 있습니다. 다른 대화 이력과 고정된 자료는 기존 설정을 따릅니다.</p>${rangeHtml()}`,
    '선택',()=>{
      const source=field('source-turn').value
      const range=editor.value()
      s.drafts.set(draft+'/source',range?source:'')
      s.drafts.delete(draft+'/source-range')
      if(range && source && (range.start || range.end!==applicable.get(source).input.goal.length))
        s.drafts.set(draft+'/source-range',range)
      field('modal').close()
      paint()
    })
  editor=rangeEditor()
  const select=field('source-turn')
  const load=(prior)=>{
    const goal=applicable.get(select.value)?.input.goal
    editor.load(goal,prior || (goal?{start:0,end:goal.length}:undefined))
  }
  select.onchange=()=>load()
  load(initial===previous?s.drafts.get(draft+'/source-range'):undefined)
}

export function pointAction(s, el, {select,paint,dialog,mutate,toast}) {
  const r=s.run, ctx=s.detail?.context
  if(!ctx?.restorePoints || ctx.runId!==r.id)throw Error('실행 기록을 다시 여세요.')
  const {act,id}=el.dataset
  const point=ctx.restorePoints.items.find(p=>p.id===id)
  const root='/runs/'+r.id+'/restore-points'
  const basis={stateVersion:r.stateVersion,revision:ctx.memory.revision}
  const {create,remove,moves}=r.input
  const grouped=!!(create?.length || remove?.length || moves?.length)
  if(act==='restore-drop' && point) {
    return dialog('복원 지점을 회수할까요?',
      `<p>${e(point.title)} 지점에서 새 대화를 시작하거나 이 자료에 의존하는 대화를 이어갈 수 없게 됩니다. 이미 보낸 내용은 유지됩니다.</p>`,
      '지점 회수',()=>mutate(root,{...basis,action:'forget',pointId:id},'복원 지점을 회수했습니다.'),'danger')
  }
  if(act==='restore-branch' && point?.available && point.runId===r.id){
    s.d={...fresh(),recipe:'single',dir:r.input.dir,localOnly:!!r.input.localOnly,
      base:r.input.base,files:(grouped?r.input.files:point.files).join('\n'),tests:r.input.tests.join('\n'),
      ...(grouped?{pointOps:{create,remove,moves}}:{}),
      checkpoint:r.id, restorePoint:point.id, restoreTitle:point.title}
    select()
    paint()
    toast('수신 모델과 작업 지시를 선택하세요. 전송 전 참고 자료를 확인할 수 있습니다.')
    return
  }
  if(act!=='restore-save' || !ctx.restorePoints.allowed)throw Error('사용할 수 없는 지점입니다.')
  // Keep the source paths for the clean snapshot and pin the resulting
  // paths for the model. A rename must not send a deleted source file.
  const paths=ctx.restorePoints.files ?? ctx.context.files.map(item=>item.path)
  if(!paths.length)throw Error('인계할 코드 파일이 없습니다. 새 작업에서 파일을 다시 선택하세요.')
  const checkbox=(name,text,sample)=>sample ?
    `<label class="inline"><input type="checkbox" id="point-${name}">${text}</label>${fold('내용 보기',`<pre>${e(sample)}</pre>`)}` : ''
  const failure=[r.failurePhase,r.reason||r.check?.reason,r.check?.candidate?.find(x=>x.status==='failed')?.id].filter(Boolean).join(' · ')
  let editor
  dialog('복원 지점 저장',
    `<p>이 PC에 자료의 출처와 선택 범위, 직접 입력한 메모를 보관합니다. 저장할 때 모델을 호출하지 않습니다. 인증 정보와 비공개 자료는 제외하세요.</p>
    <label>지점 이름<input id="point-name" maxlength="80" autofocus placeholder="예시 — 결제 규칙 확정"></label>
    <label>유효 시간<input id="point-hours" type="number" min="1" max="8760" value="168"></label>
    <h3>${r.patchHash?'후보의 코드':'이 턴의 입력 코드'}</h3>
    ${grouped?'<p class="note">생성·삭제·이동이 있는 작업은 코드 전체를 한 묶음으로 인계합니다. 원본 적용에는 새 승인이 필요합니다.</p>':''}
    ${paths.map((path,i)=>`<label class="inline"><input type="checkbox" data-point-file="${i}" checked ${grouped?'disabled':''}>${e(path)}</label>`).join('')}
    <label>결정 사항<textarea id="point-decision" rows="2" maxlength="2048"></textarea></label>
    <label>미완료 작업<textarea id="point-next" rows="2" maxlength="2048"></textarea></label>
    ${checkbox('summary','모델 응답 요약',r.summary)}
    ${checkbox('question','남은 질문',r.question)}
    ${checkbox('failure','실패 위치와 첫 오류',failure)}
    ${rangeHtml()}
    <p class="note">원본 기준이 달라지거나 권한이 회수되면 분기가 차단됩니다. 이 지점은 원본 파일을 변경하는 Undo와 별도로 관리됩니다.</p>`,
    '지점 저장',()=>{
      const files=[...field('modal').querySelectorAll('[data-point-file]:checked')].map(x=>paths[x.dataset.pointFile])
      const title=field('point-name').value.trim()
      const hours=field('point-hours').valueAsNumber
      if(!title || !files.length || !Number.isInteger(hours) || hours<1 || hours>8760)
        throw Error('이름, 코드 파일 1개 이상과 1~8760시간의 유효 시간을 지정하세요.')
      const choice={title,hours,files,decision:field('point-decision').value,unfinished:field('point-next').value,
        summary:!!field('point-summary')?.checked,question:!!field('point-question')?.checked,
        failure:!!field('point-failure')?.checked,range:editor.value()}
      return mutate(root,{...basis,action:'save',choice},'사용자 복원 지점을 저장했습니다.')
    })
  editor=rangeEditor()
  editor.load(r.input.goal)
}

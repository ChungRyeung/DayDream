import {e,fold,json,kv,providers,button} from './ui.js'

export function correctionHistory(r){
  const info=r.team?.corrections
  if(!info)return ''
  const rows=info.routes.map(item=>{
    const current=item.reviewer&&r.team.reviews.find(v=>v.roleId===item.reviewer)
    const role=r.team.roles[item.role]
    const status=!role||role.attemptId===item.attempt?'이전 시도':
      role.state!=='completed'?'작성 결과 대기':
      !item.reviewer?'새 변경에 메모 반영 여부 확인':
      !current||current.reviewId===item.reviewId?'재검토 대기':
      current.verdict==='approved'?'재검토 통과':current.verdict==='changes_requested'?'추가 수정 요청':'검토 보류'
    return '<p>'+e(item.candidate)+' · '+e(item.reviewer||'줄 메모')+' → '+e(item.role)+' · '+e(status)+'</p>'
  })
  return fold('수정 요청 이력 · '+rows.length+'건',kv('이전 실행',info.parent,true)+
    button('open','이전 실행에서 메모 관리','','tiny','data-id="'+e(info.parent)+'"')+
    rows.join('')+fold('시도와 지문',json(info.routes)),true)
}

export async function corrections(r,{get,post,dialog,mutate},after){
  const {preview}=await import('./canvas-view.js')
  const modal=document.getElementById('modal')
  const {graph,answers,flowId,flowVersion}=r.input
  const {stateVersion,rows}=await get('/runs/'+r.id+'/corrections')
  if(stateVersion!==r.stateVersion)throw Error('CORRECTION_CHANGED')
  if(!rows.length)throw Error('전달할 최신 줄 메모나 작성자와 연결된 수정 요청이 없습니다.')
  const markup=rows.map((row,i)=>{
    const dest=row.recipients.map(a=>{
      const role=r.team.roles[a.role]
      return '<option value="'+e(a.role)+'">'+e([a.candidate,a.role,providers[role.provider]||role.provider,role.model].filter(Boolean).join(' · '))+'</option>'
    }).join('')
    return '<section class="card"><b>'+e(row.reviewer||'내 줄 메모')+'</b> · '+e(row.path||'전체')+
      (row.line?' #'+e(row.line):'')+'<p class="ask">'+e(row.text)+'</p><label>수정 담당자<select data-route="'+i+'"><option value="">전송 안 함</option>'+dest+'</select></label></section>'
  }).join('')
  dialog('작성자별 수정 요청',
    '<p>경로와 이전 변경을 기준으로 수신자를 찾았습니다. 선택한 지적과 메모만 전달합니다. 다른 모델의 답변을 전달할 권한과 내용도 확인하세요.</p>'+
    markup+'<label class="inline"><input type="checkbox" id="prior-patch">수신자 본인이 작성한 직전 패치도 함께 전송</label>',
    '전송 전 검토',async()=>{
      const items=[...modal.querySelectorAll('[data-route]')].filter(el=>el.value)
        .map(el=>({ref:rows[Number(el.dataset.route)].ref,role:el.value}))
      if(!items.length||items.length>64)throw Error('한 번에 1~64개 항목의 담당자를 지정하세요.')
      const from=[...new Set(items.map(i=>i.role))].sort()
      const request={graph,flowId,version:flowVersion,answers,rerun:{parentId:r.id,from},
        corrections:{stateVersion,items,includePatch:modal.querySelector('#prior-patch').checked}}
      const plan=await post('/flows/plan',request)
      const sent=plan.roles.filter(x=>from.includes(x.id))
        .map(x=>fold(x.id+' · '+(x.model||x.provider)+'에 전송',json(x.context),true)).join('')
      dialog('수정 담당자와 후속 실행',
        '<p class="ask">새 실행을 접수하면 기존 승인 권한이 닫힙니다. 선택한 작성자와 영향을 받은 후속 담당자가 새로 작업합니다. 재사용되지 않는 다른 호출도 아래에서 확인하세요.</p>'+
        sent+preview(graph,plan,{graph,rerun:request.rerun},answers),
        '수정 요청하고 재실행',async()=>{
          const next=await mutate('/flows/run',{...request,planHash:plan.planHash,allowSend:true},'수정 요청을 접수했습니다.',true)
          if(after)await after(next)
        })
    })
}

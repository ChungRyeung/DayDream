import {view,type Run} from '../shared/contracts.ts'
import type {Engine} from './engine.ts'
import type {NativeApi} from './native-api.ts'
import {button,deny,type Panel} from './native-panel.ts'
import {field,fmt,focus,idx,lines,open,pick,roleTitle,yes,type LocalActions} from './native-focus-common.ts'
import type {routingOptions} from './review-routing.ts'

const notes=button('focus.notes','줄 의견')
const series=button('focus.series','누적 리뷰')
const review=button('review','변경 검토')
const back=[notes,review,focus]

function preview(ui:LocalActions,api:NativeApi,path:string,body:object,plan:{planHash:string},canvas=false):Panel{
  if(!plan.planHash)deny('PLAN_CHANGED')
  return {title:'전송과 재실행 검토',text:lines('전달할 지시와 줄 의견, 각 모델의 전송 범위와 재사용 여부를 확인하세요. 새 실행이 접수되면 이전 승인이 만료됩니다.',fmt(body),fmt(plan)),
    actions:[ui.action('submitRetry','동의하고 재실행',async()=>{
      const next=await api<{id:string}>(path,{...body,planHash:plan.planHash,...(canvas?{allowSend:true}:{})})
      return open(next.id)
    },'검토한 계획대로 데이터를 전송하고 재실행할까요?'),...back]}
}
async function corrections(ui:LocalActions,api:NativeApi,r:Run):Promise<Panel>{
  const {graph,flowId,flowVersion,answers}=r.input
  const {stateVersion,rows}=await api<{stateVersion:number;rows:ReturnType<typeof routingOptions>}>('/runs/'+r.id+'/corrections')
  if(!rows.length)return {title:'작성자별 수정 요청',text:'유효한 줄 의견과 수정 요청이 없습니다.',actions:back}
  return {title:'작성자별 수정 요청',text:lines('항목 번호와 담당자를 한 줄씩 입력하세요. 예시  1=code  ·  최대 64개',
    ...rows.map((row,i)=>lines('\n'+(i+1)+'   '+(row.reviewer??'줄 의견')+'   '+(row.path??'전체')+' '+(row.line??''),row.text,
      '수신 가능  '+row.recipients.map(m=>roleTitle(r,m.role)).join(' / ')))),
    fields:[field('assign','번호=담당자','',true),yes('include','본인 직전 패치 전달')],
    actions:[ui.action('map','계획 미리보기',async v=>{
      const items=v.assign.trim().split(/\r?\n/).map(entry=>{
        const m=/^(\d+)\s*=\s*([a-zA-Z][\w-]*)$/.exec(entry.trim())
        if(!m)deny('INVALID_ROUTE')
        const row=idx(rows,String(Number(m[1])-1)),role=m[2]
        if(!row.recipients.some(x=>x.role===role))deny('INVALID_ROUTE')
        return {ref:row.ref,role}
      })
      if(new Set(items.map(i=>i.ref)).size!==items.length||items.length>64)deny('INVALID_ROUTE')
      const rerun={parentId:r.id,from:[...new Set(items.map(i=>i.role))].sort()}
      const body={graph,flowId,version:flowVersion,answers,rerun,corrections:{stateVersion,items,includePatch:v.include==='yes'}}
      return preview(ui,api,'/flows/run',body,await api('/flows/plan',body),true)
    }),...back]}
}

export function focusNotes(ui:LocalActions,api:NativeApi,r:Run,role:string):Panel{
  const actions=view(r).allowedActions
  const canvas=actions.includes('canvas_comment')
  const enabled=canvas||actions.includes('comment')
  const list=r.team?.comments??[]
  const active=list.filter(c=>!c.stale)
  const actors=Object.values(r.team?.roles??{})
  const authors=actors.filter(a=>a.patchHash&&a.patch)
  const path='/runs/'+r.id
  const stateVersion=r.stateVersion
  const fields=[]
  const buttons=[]
  if(enabled&&authors.length){
    const targets=authors.flatMap(a=>[undefined,...(r.team?.candidates??[]).filter(c=>c.authors?.some(x=>x.id===a.id&&x.attemptId===a.attemptId&&x.patchHash===a.patchHash))]
      .map(candidate=>({a,candidate})))
    fields.push(pick('target','수정 대상',targets.map(({a,candidate},i)=>[String(i),a.id+' · '+(candidate?.id??'개별 패치')]),String(targets.findIndex(x=>x.a.id===role))))
    buttons.push(ui.action('newComment','변경에 의견',v=>{
      const {a,candidate:c}=idx(targets,v.target)
      return {title:'줄 의견 · '+a.id,text:lines('패치에서 파일명과 줄 번호를 입력하세요. 삭제된 줄은 변경 전을 고르세요.',a.attemptId,c?.id,c?.patch??a.patch),
        fields:[field('path','상대 경로',a.files?.length===1?a.files[0]:''),pick('side','기준',[['new','변경 후'],['old','변경 전']]),field('line','줄 번호'),field('note','줄 의견','',true)],
        actions:[ui.action('saveComment','의견 저장',async w=>{
          await api(path+'/comments',{stateVersion,role:a.id,attemptId:a.attemptId,patchHash:a.patchHash,path:w.path,side:w.side,line:Number(w.line),text:w.note,
            ...(c?{candidate:{id:c.id,attemptId:c.attemptId,patchHash:c.patchHash}}:{})})
          return {title:'의견 저장',text:'줄 의견을 저장했습니다. 작성자에게 전달하려면 수정 요청을 검토하세요.',actions:back}
        }),...back]}
    }))
  }
  if(enabled&&active.length){
    fields.push(pick('comment','상태 변경 대상',active.map((n,i)=>[String(i),(n.resolvedAt?'해결':'미해결')+' · '+n.role+' · '+n.path+' #'+n.line+' · '+n.text])))
    buttons.push(ui.action('resolve','해결 상태 전환',async v=>{
      const c=idx(active,v.comment)
      await api(path+'/comments/status',{stateVersion,comment:c.id,resolved:!c.resolvedAt})
      return {title:'줄 의견',text:(c.resolvedAt?'다시 열었습니다.':'해결했습니다.')+'\n'+c.text,actions:back}
    }))
  }
  if(canvas)buttons.push(ui.action('corrections','작성자별 수정',()=>corrections(ui,api,r)))
  if(actions.includes('retry')&&actors.length){
    fields.push(pick('actor','재시도 대상',actors.map(a=>[a.id,roleTitle(r,a.id)]),role))
    buttons.push(ui.action('retryActor','역할 재실행',v=>{
      const actor=actors.find(a=>a.id===v.actor)
      if(!actor)deny()
      return {title:'역할 재실행',text:lines(roleTitle(r,actor.id),actor.question,actor.summary),
        fields:[field('memo','추가 지시 또는 답','',true)],actions:[ui.action('retryPlan','전송 계획',async w=>{
          const body={role:actor.id,stateVersion,answerId:actor.questionId,memo:w.memo.trim()||undefined}
          return preview(ui,api,path+'/retry',body,await api(path+'/retry/preview',body))
        }),...back]}
    }))
  }
  return {title:'줄 의견과 후속 수정',fields,actions:[...buttons,series,review,focus],
    text:lines(!enabled&&'현재 실행은 읽기 전용입니다.',!list.length&&'저장된 줄 의견이 없습니다.',
      ...list.map(n=>lines((n.stale?'만료':n.resolvedAt?'해결':'미해결')+' · '+n.role+' · '+(n.candidate?.id??'')+' · '+n.side+' · '+n.path+' #'+n.line,n.text)),
      r.team?.corrections&&fmt(r.team.corrections))}
}

export function focusSeries(ui:LocalActions,api:NativeApi,r:Run,engine:Engine):Panel{
  const runs=engine.store.list().filter(x=>x.input.dir===r.input.dir&&!x.collected&&x.sessionState!=='deleted')
  const current=runs.findIndex(x=>x.id===r.id)
  if(!runs.length)return {title:'누적 리뷰',text:'검토할 실행이 없습니다.',actions:[focus]}
  return {title:'누적 리뷰',text:lines('같은 폴더의 실행 번호를 시간 순으로 나열하세요. 최대 32개까지 묶어서 검토합니다.',
    ...runs.map((x,i)=>(i+1)+'   '+x.createdAt+' · '+x.state+' · '+x.input.goal+'   '+x.id)),
    fields:[field('ids','실행 번호 · 3,2,1',current>=0?String(current+1):'')],
    actions:[ui.action('seriesView','변경 합치기',async v=>{
      const runIds=v.ids.trim().split(/[ ,]+/).map(n=>idx(runs,String(Number(n)-1)).id)
      if(new Set(runIds).size!==runIds.length||runIds.length>32)deny('SERIES_SCOPE')
      const {delta,revision,fingerprint,...report}=await api<{revision:number;fingerprint:string;delta:string}>('/review-series/view',{runIds},'POST','studio')
      return {title:'누적 변경 · '+runIds.length+'개',text:lines('이 메모는 리뷰 기록용입니다. 실제 적용은 실행별로 승인해야 합니다.',delta||'연속된 변경이 없어 개별 패치를 표시합니다.',fmt(report)),
        fields:[pick('verdict','검토 결과',[['changes_requested','수정 요청'],['checked','검토 완료']]),field('note','누적 메모','',true)],
        actions:[ui.action('seriesNote','메모 기록',async w=>{
          const note=await api('/review-series/note',{runIds,revision,fingerprint,verdict:w.verdict,note:w.note},'POST','studio')
          return {title:'누적 의견 기록',text:fmt(note),actions:[series,focus]}
        }),series,review,focus]}
    }),notes,focus]}
}

import { e, size, label, clock, button } from './ui.js'

const status={
  protected:'보호 중',retained:'보관 중',scheduled:'사전 안내 중',ready:'만료 확정 가능',
  soon:'보관 기한 임박',overdue:'기한 경과 · 보관 중',retired:'만료됨',deferred:'만료 · 사본 정리 보류',
}
const commands={
  schedule:'만료 사전 안내 시작',cancel:'만료 계획 취소',
  retire:'백업 만료 검토',cleanup:'남은 백업 파일 정리',
}
const buttons=(r,index)=>r.actions.map(action=>
  button('backups',commands[action],'',action==='retire'||action==='cleanup'?'tiny danger':'tiny',
    `data-backup-action="${action}" data-backup-row="${index}"`)).join('')
const card=(r,i)=>`<li class="dd-checkpoint-card">
  <div class="row wrap"><strong>${e(status[r.status])} · ${size(r.bytes)}</strong><span>${e(label(r.state))}</span></div>
  <small>생성 ${e(clock(r.createdAt))} · ${r.kind?'파일 작업 '+e(r.kind):'실행'} ${e(r.run)}</small>
  <code>${e(r.receipt)}</code>
  ${r.due?`<span>${r.status==='scheduled'||r.status==='ready'?'확정 가능 시점':'보관 기준일'} · ${e(new Date(r.due).toLocaleString('ko-KR'))}</span>`:''}
  ${r.blocked?`<span class="ask">${e(r.blocked)}</span>`:''}
  ${r.expired?`<span>${e(clock(r.expired))} 만료 처리 · Undo와 백업 내보내기 종료</span>`:''}
  <div class="actions">${buttons(r,i)}</div>
</li>`

export function backupPanel({get,post,dialog,modal,toast,refresh}){
  let data
  const changed=async result=>{
    toast(result.status==='deferred'?'백업은 만료됐지만 파일 정리가 보류됐습니다.':'백업 설정을 반영했습니다.')
    await refresh()
    if(modal.open)await open()
  }
  async function open(){
    data=await get('/backups')
    const {policy:p,rows,bytes,protectedBytes,readyBytes,over}=data
    dialog('백업 보관 관리',`
      <p class="note">코드 변경과 파일 작업 영수증의 보관 기한을 함께 관리합니다. 기한이 지나도 자동으로 삭제하지 않습니다.</p>
      <h3>확인한 파일 ${size(bytes)}${over?' · 용량 기준 도달':''}</h3>
      <p>보호 중 ${size(protectedBytes)} · 만료 확정·정리 가능 ${size(readyBytes)}</p>
      <p class="note">코드 백업 파일과 파일 작업 백업 데이터의 크기를 합산합니다. 디스크에서 실제로 확보되는 용량은 다를 수 있습니다.</p>
      <details><summary>이 PC의 보관 기준 변경</summary>
        <label>보관 일수 · 0이면 계속 보관<input id="backup-days" type="number" min="0" max="3650" value="${p.days}" required></label>
        <label>사전 안내 일수 · 1~90일<input id="backup-warning" type="number" min="1" max="90" value="${p.warning}" required></label>
        <label>용량 알림 기준 · MiB · 0이면 끄기<input id="backup-capacity" type="number" min="0" max="1048576" value="${p.capacityMiB}" required></label>
        <p class="note">저장하면 기존 사전 안내 일정을 취소합니다. 이미 만료된 백업은 복원되지 않습니다.</p>
        ${button('backups','보관 기준 저장','','tiny','data-backup-action="rule"')}
      </details>
      <label>백업 찾기<input type="search" placeholder="실행 ID 또는 영수증 ID" id="backup-find" maxlength="64"></label>
      <label class="inline"><input type="checkbox" id="backup-due">기한 임박·경과·안내 중·정리 보류만</label>
      <ol id="backup-list" class="dd-checkpoint-list"></ol>`)
    const find=modal.querySelector('#backup-find'),due=modal.querySelector('#backup-due')
    function draw(){
      const q=find.value.trim().toLowerCase()
      modal.querySelector('#backup-list').innerHTML=rows.map((r,i)=>
        (r.run.includes(q)||r.receipt.includes(q)) &&
        (!due.checked||['scheduled','ready','soon','overdue','deferred'].includes(r.status))?card(r,i):'').join('')||
        '<li class="note">해당하는 백업이 없습니다.</li>'
    }
    find.oninput=due.onchange=draw
    draw()
  }
  return async el=>{
    const {backupAction:action,backupRow:row}=el.dataset
    if(!action)return open()
    if(action==='rule'){
      const [days,warning,capacityMiB]=['days','warning','capacity'].map(name=>{
        const input=modal.querySelector('#backup-'+name)
        if(!input.reportValidity())throw Error('보관 설정의 범위를 확인하세요.')
        return input.valueAsNumber
      })
      const body={days,warning,capacityMiB,revision:data.policy.revision}
      dialog('백업 보관 기준 저장',`<p>보관 ${days?days+'일':'무기한'} · 사전 안내 ${warning}일 · 용량 알림 ${capacityMiB?capacityMiB+' MiB':'끔'}</p>
        <p>기존 사전 안내 일정이 모두 취소됩니다. 백업 파일은 유지됩니다.</p>`,
        '기준 저장',async()=>changed(await post('/backups/rule',body)))
      return
    }
    const r=data?.rows[Number(row)]
    if(!r||!r.actions.includes(action))throw Error('백업 목록을 다시 여세요.')
    const permanent=action==='retire'||action==='cleanup'
    const body={action,receipt:r.receipt,stamp:r.stamp}
    const note=action==='schedule'?
      '보관 기준일과 지금부터 '+data.policy.warning+'일 뒤 중 늦은 시점에 만료를 확정할 수 있습니다. 그때까지 취소할 수 있습니다. 자동 삭제되지 않습니다.':
      action==='cancel'?'이 영수증의 만료 계획을 취소하고 백업을 계속 보관합니다.':
      action==='retire'?'이 백업 파일을 삭제하고 해당 영수증의 Undo와 백업 내보내기를 영구 종료합니다.':
      '이미 만료된 영수증의 남은 백업 파일을 삭제합니다.'
    dialog(commands[action],`<p>실행 ${e(r.run)} · ${size(r.bytes)}</p><p>영수증 ID</p><code>${e(r.receipt)}</code><p>${e(note)}</p>
      ${permanent?`<p class="ask">원본과 DB 이력은 그대로 남습니다. 삭제한 백업은 복원되지 않습니다.</p>
        <label>계속하려면 위 영수증 ID를 입력하세요<input id="backup-confirm" autocomplete="off" maxlength="64" autofocus></label>`:''}`,
      permanent?'파일 삭제 확정':commands[action],async()=>{
        if(permanent) {
          body.confirmation=modal.querySelector('#backup-confirm').value.trim()
          if(body.confirmation!==r.receipt)throw Error('영수증 ID를 정확히 입력하세요.')
        }
        await changed(await post('/backups/change',body))
      },permanent?'danger':'primary')
  }
}

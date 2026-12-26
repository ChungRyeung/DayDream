import {button,clock,e,errorText,fold,json,size,writeControl,writeProgress} from './ui.js'

const names={move:'폴더·파일 이동',binary:'바이너리 생성·교체',remove:'바이너리 삭제',
  undo:'실행 취소',recover:'원래 상태 복구',keep:'현재 상태 유지'}
const states={pending:'진행 중',partial:'복구 필요',applied:'적용 완료',undone:'복원 완료',aborted:'변경 없이 종료',kept:'현재 상태 유지'}
const command=(label,action,id='',css='tiny')=>button('pc-files',label,'',css,
  'data-file-action="'+action+'" data-file-id="'+e(id)+'"')
const receiptActions=r=>'<div class="actions">'+
  (r.backupExpiredAt?'백업 만료 · Undo 종료':r.state==='applied'?command('Undo','undo',r.id):r.state==='partial'?
    command('복구 계획','recover',r.id)+command('현재 상태 유지','keep',r.id,'tiny danger'):'')+'</div>'
function stamp(label,record) {
  if(!record)return ''
  return '<li class="dd-checkpoint-card"><strong>'+e(label)+' · '+(record.bytes==null?'없음':size(record.bytes))+
    '</strong><code>'+e(record.path)+'</code>'+(record.sha256?'<small>SHA-256</small><code>'+e(record.sha256)+'</code>':'')+'</li>'
}
function details(p) {
  const root='<p class="note">작업 폴더</p><code>'+e(p.root)+'</code>'
  if(p.kind!=='move')return root+'<ul class="dd-checkpoint-list">'+stamp('변경 전 대상',p.before)+
    stamp('선택한 후보',p.candidate)+'</ul>'
  const files=p.items.filter(i=>i.type==='F')
  const items=p.items.map(item=>'<li class="dd-checkpoint-card"><strong>'+
    (item.type==='D'?'폴더':size(item.bytes))+' · '+e(p.route[0]+item.suffix)+'</strong>'+
    '<code>→ '+e(p.route.at(-1)+item.suffix)+'</code>'+
    (item.sha256?'<small>SHA-256</small><code>'+e(item.sha256)+'</code>':'')+'</li>').join('')
  return root+'<h3>이동 경로</h3><code>'+p.route.map(e).join(' → ')+'</code>'+
    (p.route.length===3?'<p class="note">대소문자 변경을 위해 가운데 임시 경로를 거칩니다.</p>':'')+
    '<h3>파일 '+files.length+'개 · 폴더 '+(p.items.length-files.length)+'개 · '+
    size(files.reduce((n,i)=>n+i.bytes,0))+'</h3><ul class="dd-checkpoint-list">'+items+'</ul>'
}

export async function filePanel(el,{get,post,dialog,modal,toast,folders}) {
  const {fileAction:action,fileId:id}=el.dataset
  const value=name=>modal.querySelector('#dd-file-'+name).value.trim()
  async function review(input) {
    let plan
    try {plan=await post('/files/preview',input)}
    catch(error) {
      if(input.kind!=='recover'||error.message!=='FILE_DELETION_UNCONFIRMED')throw error
      return dialog('삭제 결과 확인 필요',
        '<p class="ask">파일이 없지만 DayDream이 삭제를 완료했다는 기록이 없습니다. 자동 복원을 중지하고 잠금을 유지합니다.</p>'+
        '<p>대상 경로와 직접 변경한 내용을 확인한 뒤 현재 상태 유지를 별도로 승인할 수 있습니다.</p>'+
        command('영수증과 경로 보기','inspect',input.id)+command('현재 상태 유지 검토','keep',input.id,'tiny danger'))
    }
    const token=plan.fingerprint.slice(0,8)
    const message={
      move:'목록에 표시된 모든 항목을 함께 이동합니다. 원본 파일의 내용은 바꾸지 않습니다.',
      binary:'로컬 후보를 대상 경로에 복사합니다. 기존 대상은 백업하며 후보는 유지합니다.',
      remove:'대상 파일을 백업한 뒤 삭제합니다.',
      undo:'아래 최초 변경을 취소하고 원래 위치와 내용으로 되돌립니다.',
      recover:'중단된 작업의 현재 위치를 기준으로 최초 변경 전 상태로 되돌립니다.',
      keep:'디스크와 임시 경로를 그대로 두고 작업 잠금을 해제합니다. 이 영수증으로 다시 복구하거나 취소할 수 없습니다.',
    }[input.kind]
    dialog(names[input.kind]+' 승인','<p class="ask">'+e(message)+'</p>'+
      (plan.observation?fold('현재 위치와 상태',json(plan.observation),true):'')+
      (plan.kept?fold('유지할 현재 상태',json(plan.kept),true):'')+
      details(plan.plan)+fold('경로·속성·지문 전체',json(plan))+
      '<label>승인하려면 <strong>'+e(token)+'</strong> 입력'+
      '<input id="dd-file-confirm" maxlength="8" spellcheck="false" autocomplete="off" placeholder="지문 앞 8글자"></label>'+
      command('목록으로','list'),names[input.kind],async()=>{
        if(value('confirm')!==token)throw Error('화면에 표시한 지문 앞 8글자를 입력하세요.')
        let result
        try {result=await post('/files/apply',{input,confirm:plan.fingerprint})}
        catch(error) {
          if(modal.open)dialog('파일 작업 상태 확인','<p class="ask">'+e(error.message)+'</p>'+
            '<p>다시 승인하기 전에 최근 영수증과 복구 필요 여부를 확인하세요.</p>'+command('파일 영수증 보기','list'))
          return
        }
        toast(states[result.state]??result.state)
        await inspect(result.id)
      },['keep','remove'].includes(input.kind)?'danger':'primary')
  }
  async function inspect(receiptId) {
    const record=await get('/files/'+encodeURIComponent(receiptId))
    const operations=await get('/writes').catch(()=>[])
    dialog('파일 영수증 · '+states[record.state],'<code>'+e(receiptId)+'</code>'+
      writeControl(operations.find(row=>row.id===receiptId))+
      (record.fileProgress?.length?fold('파일별 시도와 소요 시간',record.fileProgress.map(writeProgress).join(''),true):'')+
      (record.problem?'<p class="ask">'+e(errorText(record.problem))+'</p>':'')+receiptActions(record)+
      details(record.plan)+'<ul class="dd-checkpoint-list">'+stamp('변경 예정 지문',record.after)+
      stamp('복원 예정 지문',record.restored)+'</ul>'+fold('처리 이력과 속성',json(record))+
      command('파일 작업 목록','list'))
  }
  if(action==='inspect')return inspect(id)
  if(action==='resume-group'||action==='stop-group'){
    const resume=action==='resume-group',endpoint='/file-groups/'+(resume?'resume':'stop')
    const plan=await post(endpoint+'-preview',{id})
    const token=plan.fingerprint.slice(0,8)
    const detail=resume?
      '<p>완료된 단계와 원본을 다시 대조했습니다. 아래 남은 작업만 순서대로 적용합니다. 도중에 멈추면 묶음 잠금은 유지됩니다.</p>'+
      fold('완료된 단계 · 다시 쓰지 않음',json(plan.completed),true)+
      (plan.code?'<h3>코드 변경 · '+e(plan.code.run)+'</h3><pre>'+e(plan.code.patch)+'</pre>'+fold('최종 승인 근거',json(plan.code.review),true):'')+
      plan.plans.map((x,i)=>'<h3>'+e(plan.remaining[i]+1)+' · '+e(names[x.plan.kind])+'</h3>'+details(x.plan)).join('')+
      (!plan.plans.length&&!plan.code?'<p>모든 단계가 이미 끝났습니다. 완료 기록과 묶음 잠금 해제만 진행합니다.</p>':''):
      '<p class="ask">완료된 변경은 현재 상태로 둡니다. 남은 단계를 취소하고 묶음 잠금을 해제합니다. 이 묶음의 적용을 다시 시작할 수 없습니다. 개별 영수증은 유지됩니다.</p>'+json(plan.view)+
      (plan.code?fold('코드 영수증',json(plan.code),true):'')
    return dialog(resume?'남은 단계 재승인':'묶음 진행 종료',detail+
      '<label>승인하려면 '+e(token)+' 입력<input id="dd-file-confirm" autocomplete="off" maxlength="8"></label>',
      resume?'남은 단계만 승인':'변경 유지 후 잠금 해제',async()=>{
        if(value('confirm')!==token)throw Error('승인 지문을 다시 확인하세요.')
        const result=await post(endpoint,{id,confirm:plan.fingerprint})
        dialog(result.locked?'중단 · 영수증 확인':resume?'묶음 완료':'진행 종료',json(result)+command('파일 작업 목록','list'))
      },'danger')
  }
  if(action==='reverse'){
    const plan=await post('/file-groups/undo-preview',{id})
    const token=plan.fingerprint.slice(0,8)
    return dialog('묶음 Undo 검토',
      '<p>남은 파일 작업부터 역순으로 되돌리고 마지막에 코드 변경을 복원합니다. 중간에 중단되면 이전 단계의 복원 결과는 유지됩니다.</p>'+
      plan.steps.map((x,i)=>'<h3>'+(i+1)+' · '+e(names[x.plan.kind])+'</h3>'+details(x.plan)+
        fold('복원 대상과 현재 상태',json(x.observation))).join('')+
      (plan.code?fold('마지막 단계 · 코드 복원 대상',json(plan.code),true):'')+
      '<label>승인하려면 '+e(token)+' 입력<input id="dd-file-confirm" autocomplete="off" maxlength="8"></label>',
      '남은 변경 되돌리기',async()=>{
        if(value('confirm')!==token)throw Error('승인 지문을 다시 확인하세요.')
        const result=await post('/file-groups/undo',{id,confirm:plan.fingerprint})
        dialog(result.undo?.state==='complete'?'복원 완료':'복원 중단 · 영수증 확인',json(result)+command('파일 작업 목록','list'))
      },'danger')
  }
  if(action==='batch'){
    const inputRoot=value('root')
    dialog('코드와 파일 작업 함께 검토',
      '<label>작업 폴더<input id="dd-file-root" value="'+e(inputRoot)+'"></label>'+
      '<label>적용 대기 중인 코드 실행 ID · 선택<input id="dd-file-run" maxlength="36"></label>'+
      '<p>같은 프로젝트의 독립 작업을 줄마다 하나씩 입력하세요. 최대 8개입니다. 경로에 공백을 사용할 수 있습니다.</p>'+
      '<label>작업 종류 | 원본 | 목적지<textarea rows="6" id="dd-file-batch" placeholder="binary | incoming/new.png | assets/icon.png&#10;move | docs/old | docs/archive&#10;remove | assets/old.ico"></textarea></label>'+
      '<p class="note">민감한 코드 변경은 개별 승인이 필요합니다. 파일은 생성·교체 binary, 이동 move, 삭제 remove를 지원합니다.</p>',
      '전체 계획 보기',async()=>{
        const files=value('batch').split(/\r?\n/).filter(x=>x.trim()).map(x=>{
          const [kind,from,to,...extra]=x.split('|').map(v=>v.trim())
          if(extra.length||!from||!['move','binary','remove'].includes(kind)||(kind==='remove'?to!==undefined:!to))
            throw Error('작업과 경로의 구분 기호를 확인하세요.')
          return kind==='remove'?{kind,from}:{kind,from,to}
        })
        if(!files.length||files.length>8)throw Error('파일 작업을 1~8개 입력하세요.')
        const input={root:value('root'),run:value('run')||undefined,files}
        const preview=await post('/file-groups/preview',input),token=preview.fingerprint.slice(0,8)
        dialog('묶음 승인 · '+input.root,
          '<p class="ask">프로젝트를 잠그고 코드부터 순서대로 적용합니다. 중단 시 완료한 변경은 남고 잠금이 유지됩니다. 개별 복구를 먼저 마친 뒤 남은 단계 재승인, 묶음 Undo 또는 진행 종료를 선택하세요. 사후 검사는 포함하지 않습니다.</p>'+
          (preview.code?'<h3>코드 변경 · '+e(preview.code.run)+'</h3><p>'+e(preview.code.goal)+'</p><pre>'+e(preview.code.patch)+'</pre>'+fold('최종 승인 근거',json(preview.code.review),true):'')+
          preview.plans.map((p,i)=>'<h3>'+(i+1)+' · '+e(names[p.plan.kind])+'</h3>'+details(p.plan)).join('')+
          '<label>승인하려면 '+e(token)+' 입력<input id="dd-file-confirm" maxlength="8"></label>',
          '순서대로 적용',async()=>{
            if(value('confirm')!==token)throw Error('승인 지문을 다시 확인하세요.')
            const result=await post('/file-groups/apply',{input,confirm:preview.fingerprint})
            dialog(result.state==='complete'?'전체 적용 완료':'작업 중단 · 영수증 확인',json(result)+command('파일 작업 목록','list'))
          },'danger')
      })
    return
  }
  if(['undo','recover','keep'].includes(action))return review({kind:action,id})
  const [list,groups,writes]=await Promise.all([get('/files'),get('/file-groups'),get('/writes').catch(()=>[])])
  const held=new Set(groups.filter(g=>g.locked).flatMap(g=>g.files.map(f=>f.receipt?.id)))
  const records=list.map(r=>'<li class="dd-checkpoint-card"><strong>'+e(names[r.kind])+' · '+
    e(states[r.state])+'</strong><small>'+clock(r.at)+' · '+e(r.root)+'</small>'+
    '<code>'+e(r.paths.join(' · '))+'</code><small>'+e(r.id)+'</small>'+
    writeProgress(r.latestFile)+
    command('영수증 상세','inspect',r.id)+(held.has(r.id)&&r.state==='applied'?'묶음 잠금 중':receiptActions(r))+'</li>').join('')
  dialog('파일 작업과 복구','<p class="note">PC에서 직접 승인한 경로만 변경합니다. 파일 내용은 AI에 전송하지 않습니다.</p>'+
    (writes.length?'<h3>진행 중인 파일 작업</h3><p class="note">중단하면 현재 파일의 처리 결과를 기다립니다. 이미 변경된 파일은 영수증에서 확인하고 복구하세요.</p>'+
      writes.filter(row=>!row.parent).map(writeControl).join('')+command('진행 상황 새로고침','list'):'')+
    '<label>작업 폴더<input id="dd-file-root" list="dd-file-folders" value="'+e(folders[0])+
    '" maxlength="512" placeholder="C:\\Work\\app" autocomplete="off"></label>'+
    '<datalist id="dd-file-folders">'+folders.map(path=>'<option value="'+e(path)+'"></option>').join('')+'</datalist>'+
    '<label>작업<select id="dd-file-kind">'+['move','binary','remove'].map(k=>'<option value="'+k+'">'+names[k]+'</option>').join('')+'</select></label>'+
    '<label><span id="dd-file-label"></span><input id="dd-file-from" maxlength="512" autocomplete="off"></label>'+
    '<label id="dd-file-destination">목적지 상대 경로<input id="dd-file-to" maxlength="512" autocomplete="off"></label>'+
    '<p class="note" id="dd-file-hint"></p>'+command('여러 작업과 코드 함께 승인','batch')+
    groups.map(g=>fold('묶음 '+clock(g.at)+' · '+({complete:'완료',closed:'종료',stopped:'중단',interrupted:'재시작 후 확인',applying:'적용 중'}[g.state]||g.state)+(g.locked?' · 잠금 중':''),
      (g.locked?'<p class="ask">이 프로젝트의 다른 변경은 대기합니다. 미완료 영수증을 먼저 복구하세요. 원본이 바뀌었다면 개별 변경을 확인한 뒤 묶음 진행을 종료하세요.</p>':'')+
      (g.canResume?command('남은 단계 검토·재개','resume-group',g.id):'')+
      (g.locked&&g.state!=='applying'&&g.undo?.state!=='running'?command('묶음 진행 종료','stop-group',g.id):'')+
      (g.run&&g.code?button('open-request','코드 실행과 복구 열기','','tiny','data-id="'+e(g.run)+'"'):'')+
      (g.undo?.state==='complete'?'<p>묶음 복원 완료</p>':g.undo?.state==='running'?'<p>복원 중</p>':
        g.state!=='applying'&&(g.code||g.files.some(x=>x.receipt?.state==='applied'))?
          command(g.undo?'남은 Undo 검토·재개':'묶음 Undo 검토','reverse',g.id):'')+
      json(g)+g.files.map(x=>x.receipt?command('영수증 '+x.receipt.id.slice(5,13),'inspect',x.receipt.id):'').join(''),g.locked||id===g.id)).join('')+
    '<h3>파일 영수증 · '+list.length+'건</h3>'+
    command('새로고침','list')+'<ol class="dd-checkpoint-list">'+(records||'<li class="note">아직 파일 작업이 없습니다.</li>')+'</ol>',
    '변경 계획 보기',async()=>{
      const root=value('root'),kind=value('kind'),from=value('from'),to=value('to')
      if(!root||!from||(!to&&kind!=='remove'))throw Error('작업 폴더와 필요한 상대 경로를 입력하세요.')
      return review({kind,root,from,...(kind==='remove'?{}:{to})})
    })
  const kind=modal.querySelector('#dd-file-kind')
  const draw=()=>{
    const move=kind.value==='move',remove=kind.value==='remove'
    modal.querySelector('#dd-file-label').textContent=move?'원본 상대 경로':remove?'삭제할 파일 상대 경로':'후보 파일 상대 경로'
    modal.querySelector('#dd-file-from').placeholder=move?'assets/Icons':remove?'assets/old.png':'incoming/icon.png'
    modal.querySelector('#dd-file-destination').hidden=remove
    modal.querySelector('#dd-file-to').placeholder=move?'assets/icons':'assets/icon.png'
    modal.querySelector('#dd-file-hint').textContent=move?
      '목적지 상위 폴더가 있어야 합니다. 폴더 전체 256개 항목, 합계 32 MiB까지 지원합니다.':
      '파일당 8 MiB까지 지원합니다. PNG, JPG, JPEG, GIF, ICO, WebP, BMP, WOFF, WOFF2, WAV와 제한된 BIN 형식만 가능합니다.'
  }
  kind.onchange=draw
  draw()
}

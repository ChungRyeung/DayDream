import {
  e,
  checked,
  opt,
  split,
  json,
  fold,
  roleName,
  errorText,
  sharedReplay,
  writeControl,
  tasks,
  pathInfo,
  clock,
  kv,
  providers,
  button,
  chip,
} from './ui.js'
import { fresh, choices, localScope, normalize } from './launch.js'
import { checkInfo, candidates } from './views.js'
import { candidateLineAuthors, candidateLock, selectionMatches, selectionBlocker } from './candidate-gate.js'
import { diff } from './inspector.js'
import { pointAction, sourceDialog } from './session-points.js'
import { checkRevisionChoices, confirmCheckRevision } from './consult.js'

const directions = { apply:'적용', rollback:'역순 복원', undo:'실행 취소' }
const fileStates = {
  checking:'교체 전 확인', waiting:'파일 잠금 해제 대기', committing:'교체 결과 확인 중',
  confirmed:'교체 확인', stopped:'중단', unchanged:'미변경 확인',
}
function fileProgress(info, detailed=false) {
  const rows=info.fileProgress||[], last=rows.at(-1), confirmed=info.lastEffect
  const time=value=>new Date(value).toLocaleTimeString('ko-KR',{hour12:false})
  const progress=row=>{
    const delay=row.status==='waiting'? ' · '+row.retryDelayMs+'ms 뒤 재시도':''
    const elapsed=row.durationMs==null?'':' · '+(row.durationMs/1000).toFixed(2)+'초'
    return kv(row.round+'차 '+directions[row.direction]+' · '+row.path,
      (fileStates[row.status]||row.status)+' · '+row.attempts+'회 시도'+delay+elapsed+
      (row.reason?' · '+errorText(row.reason):''))
  }
  return kv('파일 처리', (directions[info.direction]||info.direction)+' · '+info.completed+'/'+info.total+
    ' 완료 · '+(info.pendingPaths?.length??0)+' 대기')+
    (last?progress(last):'')+
    (confirmed?kv('마지막 교체 확인',time(confirmed.at)+' · '+directions[confirmed.direction]+' · '+confirmed.path):'')+
    (detailed&&rows.length?fold('파일별 시도와 소요 시간 · 최근 '+rows.length+'건',rows.map(progress).join('')):'')
}

// The normal page refresh is suspended during confirmation. Poll *only*
// the receipt here and never replay a mutation on a timeout.
async function withFileProgress(run,get,submit) {
  const modal=box(), footer=modal?.querySelector('.modal-foot')
  if(!footer)return submit()
  const area=document.createElement('section')
  area.className='card'
  area.setAttribute('role','status')
  area.textContent='영수증을 기다리는 중…'
  footer.before(area)
  let receiptId=run.receiptId, active=true, timer
  const visible=()=>active&&modal.open&&area.isConnected
  const update=async()=>{
    if(!visible())return
    try{
      if(!receiptId)receiptId=(await get('/runs/'+run.id)).receiptId
      if(receiptId&&visible()){
        const info=await get('/receipts/'+receiptId)
        if(visible()&&info.runId===run.id)area.innerHTML=fileProgress(info)
      }
    }catch{
      if(visible())area.textContent='진행 상태를 읽을 수 없습니다. 명령은 다시 보내지 않습니다.'
    }
    if(visible())timer=setTimeout(update,1000)
  }
  timer=setTimeout(update,400)
  try{return await submit()}
  finally{active=false;clearTimeout(timer);area.remove()}
}

export function receiptDetails(info) {
  const p = info.postEvidence
  const status = {
    running: '실행 중',
    passed: '통과',
    failed: '실패',
    interrupted: '중단',
    unverified: '미검증',
  }
  const input = { unchanged: '검사 사본과 일치', changed: '변경 감지', unconfirmed: '일치 여부 미확인' }
  return (
    kv('영수증 ID', info.id, true) +
    (info.backupExpiredAt?kv('백업 만료 · Undo 종료',clock(info.backupExpiredAt)):'')+
    kv('파일 처리 상태', info.state) +
    (info.writeStop?kv('중단 요청',clock(info.writeStop.at)+' · '+errorText(info.writeStop.reason)):'')+
    (info.changedPaths?.length?kv('교체 확인 · 미복원',info.changedPaths.join(' · ')):'')+
    (info.uncertainPaths?.length?kv('결과 대조 필요',info.uncertainPaths.join(' · ')):'')+
    fileProgress(info,true) +
    (info.problem ? kv('처리 사유', errorText(info.problem)) : '') +
    kv('적용 후 검사', info.postTest ? (status[info.postTest] ?? info.postTest) : '결과 없음') +
    (p
      ? kv('검사 위치', '격리 사본') +
        kv('검사 당시 원본', input[p.input] ?? '확인 필요') +
        kv('기록 시각', clock(p.at)) +
        (p.reason ? kv('이유', errorText(p.reason)) : '') +
        (p.hash ? kv('검사 입력 지문', p.hash, true) : '')
      : '') +
    fold('영수증 전체 기록', json(info))
  )
}

const box = () => document.getElementById('modal')
const field = (id) => box().querySelector('#' + id)
const selection = (name) =>
  [...box().querySelectorAll('input[name="' + name + '"]:checked')].map((el) => el.value)
const consent = (id, text, on = false) =>
  `<label class="inline consent"><input type="checkbox" id="${id}"${checked(on)}>${e(text)}</label>`
const requireChecked = (id) => {
  if (field(id) && !field(id).checked) throw Error('내용을 검토한 뒤 확인란을 선택하세요.')
}
const memo = (text = '', limit = 2048) =>
  `<textarea id="memo" aria-label="내용" autofocus rows="4" maxlength="${limit}">${e(text)}</textarea>`
const groupList = (groups, initial = []) =>
  groups
    .map(
      (g) =>
        `<label class="inline group-line"><input type="checkbox" name="group" value="${e(g.id)}"${checked(g.required || !initial.length || initial.includes(g.id))}${g.required ? ' disabled' : ''}><span>${e(g.paths.join(' · '))}${g.required ? ' (필수)' : ''}${g.reason?'<br><small>'+e(g.reason)+'</small>':''}${(g.requires??[]).map(x=>'<br><small>함께 선택 · '+e(x.reason)+'</small>').join('')}</span></label>`,
    )
    .join('')
function groupConflict(groups,ids){
  const chosen=new Set(ids)
  const missing=[]
  for(const group of groups){
    if(group.required&&!chosen.has(group.id))missing.push(group.paths.join(' · '))
    if(!chosen.has(group.id))continue
    for(const edge of group.requires??[])if(!chosen.has(edge.id))missing.push(edge.reason)
  }
  return missing.length?'다음 의존 파일을 함께 선택하세요. '+[...new Set(missing)].join(' / '):''
}
const chosenGroups = (groups=[]) => {
  const ids = selection('group')
  if (!ids.length) throw Error('한 묶음 이상 선택하세요.')
  const warning=groupConflict(groups,ids)
  if(warning)throw Error(warning)
  return ids
}
// The daemon can reconstruct extra dependencies from an older sealed candidate.
// Keep the preview bound to this dialog, state version, patch and exact selection.
function previewGroups(post, root, version, pick) {
  const area = field('approval-groups'), note = field('group-warning')
  const output = document.createElement('div')
  output.setAttribute('role','status')
  const include = document.createElement('button'), retry = document.createElement('button')
  include.type = retry.type = 'button'
  include.textContent = '필요한 묶음 함께 선택'
  retry.textContent = '범위 다시 조회'
  area.append(output, include, retry)
  const submit = box().querySelector('[data-act=submit]')
  let preview, revision = 0, timer
  const update = () => {
    const seq = ++revision, ids = selection('group')
    const current = () => seq === revision && area.isConnected && box().open
    clearTimeout(timer)
    preview = undefined
    submit.disabled = include.hidden = retry.hidden = true
    note.textContent = ids.length ? '' : '한 묶음 이상 선택하세요.'
    output.textContent = ids.length ? '필요한 파일을 확인하고 있습니다.' : ''
    if (!ids.length) return
    timer = setTimeout(async () => {
      if (!current()) return
      try {
        const result = await post(root + '/prepare/preview', {
          ...version, candidate: pick.id, groupIds: ids, full: field('full').checked,
        })
        if (!current()) return
        if (!selectionMatches(result, version.stateVersion, pick, ids)) throw Error('STALE_SELECTION')
        preview = result
        const paths = (name, items) => kv(name+' · '+items.length, items.join(' · ') || '없음')
        output.innerHTML = paths('포함',result.includedPaths) + paths('제외',result.excludedPaths) +
          paths('필수',result.requiredPaths) +
          result.groups.filter(g=>g.requiredBy?.length).map(g=>kv(g.paths.join(' · '),
            g.requiredBy.map(x=>x.reason).join(' / '))).join('')
        const warning = selectionBlocker(result)
        note.textContent = warning
        include.hidden = !result.missingGroupIds.length
        submit.disabled = !!warning || !!box().dataset.obsolete
      } catch (err) {
        if (!current()) return
        preview = undefined
        note.textContent = errorText(err.message)
        output.textContent = ''
        retry.hidden = false
      }
    }, 140)
  }
  include.onclick = () => {
    if (!preview) return
    for (const el of area.querySelectorAll('input[name=group]'))
      if (preview.missingGroupIds.includes(el.value)) el.checked = true
    update()
  }
  retry.onclick = update
  area.addEventListener('change',update)
  field('full').addEventListener('change',update)
  update()
  return () => {
    const ids = chosenGroups(pick.groups)
    if (!area.isConnected || !preview || !selectionMatches(preview, version.stateVersion, pick, ids) ||
        preview.full !== field('full').checked || selectionBlocker(preview))
      throw Error('묶음 선택과 필수 파일을 다시 확인하세요.')
    return ids
  }
}
export async function roleSkills(d, key, { dialog, post, paint }) {
  const role = d.roles[key]
  if (!d.dir.trim()) throw Error('먼저 작업 폴더를 입력하세요.')
  const { resources } = await post('/providers/probe', {
    dir: d.dir.trim(),
    provider: role.provider,
    skills: true,
    localOnly: d.localOnly,
  })
  const inventory = (kind, title) => {
    const items = resources[kind]
    return `<h3>${title} · ${items.length}개</h3>${items
      .map((item) => {
        const blocked = item.compatibility === 'blocked' || (kind === 'hooks' && !item.executable)
        return `<div class="card"><label class="inline"><input type="checkbox" name="${kind}" value="${e(item.id)}"${blocked ? ' disabled' : checked(split(role[kind]).includes(item.id))}><b>${e(item.name)}</b></label><p class="note">${e(item.source)} · ${e(item.compatibility || item.status)}${blocked ? ' · 선택 불가' : ''}</p>${fold('세부 정보', json(item))}</div>`
      })
      .join('')}`
  }
  dialog(
    (role.title || roleName(key)) + ' · ' + providers[role.provider],
    `<p>선택한 지시문은 실행할 때 모델에 전달됩니다. 훅은 PC에서 승인한 이벤트에만 실행됩니다. 검사 전후 훅은 후보 작성자에게 지정하세요.</p>${inventory('skills', '스킬')}${inventory('hooks', '호스트 훅')}${resources.warnings?.length ? fold('확인 필요', json(resources.warnings)) : ''}`,
    '선택 저장',
    () => {
      for (const name of ['skills', 'hooks']) role[name] = selection(name).join(',')
      role.touched = true
      box().close()
      paint()
    },
  )
}
function replanDraft(i){
  const d={...fresh(),recipe:i.recipe??'single',dir:i.dir,goal:i.goal,base:i.base,
    localOnly:!!i.localOnly,files:i.files.join('\n'),tests:i.tests.join('\n'),
    newPaths:i.create?.join('\n'),removePaths:i.remove?.join('\n'),
    renamePaths:i.moves?.map(m=>m.from+' => '+m.to).join('\n')}
  normalize(d)
  for(const [name,role] of Object.entries(d.roles)){
    const selected=i.team?.roles?.[name]??(name==='single'?i:undefined)
    role.active=!!selected
    if(!selected)continue
    Object.assign(role,{provider:selected.provider,model:selected.model??'',effort:selected.effort??'',
      required:selected.required??role.required,outputTokens:selected.outputTokens??''})
    for(const k of ['skills','hooks','readPaths','sendPaths','writePaths'])
      role[k]=(selected[k]??[]).join('\n')
  }
  return d
}
function fixedTeamDraft(run){
  if (run.input.graph) return
  const i=run.input,d=replanDraft(i)
  Object.assign(d,{scope:i.scope,minSuccess:run.team.minSuccess,maxCalls:run.team.maxCalls,timeoutSec:run.team.timeoutSec,
    fromFixedTeam:true,costPlan:i.costPlan})
  for(const [id,a] of Object.entries(i.team?.roles??{})){
    if(d.roles[id])Object.assign(d.roles[id],{paths:a.writePaths?.join('\n')||'',
      localSteps:a.localSteps,localCheck:a.localCheck,localDetail:a.localDetail})
  }
  return d
}
export async function runAction(s, el, { select, paint, dialog: openDialog, get, post, mutate, toast, replan,rulePlan }) {
  const { act, id, role, path, line, side } = el.dataset
  const r = s.run
  const root = '/runs/' + r.id
  const version = { stateVersion: r.stateVersion }
  let receiptVersion
  const dialog = (...args) => {
    const bound = ['approve','prepare','decide','hooks','reject','handoff','undo','recover','confirm-kept','selection-replan'].includes(act) && args[2]
    if (!bound) return openDialog(...args)
    return openDialog(...args.slice(0,4), args[4], args[5],
      {run:r, receiptVersion, action:act === 'hooks' ? 'hook_decision' : act === 'confirm-kept' ? 'recover' : act})
  }
  const key = role || s.role
  const x = tasks(r)[key]
  const session = '/sessions/' + r.hostSessionId
  const receipt = '/receipts/' + r.receiptId
  const draft = r.id + '/' + key
  const send = (action, params = {}, message) =>
    mutate(root + '/' + action, { ...version, ...params }, message)
  const ask = (title, text, fn, css = 'primary') =>
    dialog(title, `<p>${e(text)}</p>${chip('folder', r.input.dir)}`, title, fn, css)
  switch (act) {
    case 'rule-plan':
      return rulePlan(r,key,fixedTeamDraft(r))
    case 'selection-replan':
    case 'selection-draft': {
      if (!r.allowedActions?.includes(act) || !r.manualSelection) throw Error('STALE_RUN')
      const open=run=>{
        if (run.id!==r.id || run.manualSelection?.attempt!==r.manualSelection.attempt ||
            run.state!=='cancelled' || run.receiptId || !run.allowedActions?.includes('selection-draft'))
          throw Error('REWORK_BLOCKED')
        const fixed=fixedTeamDraft(run)
        return run.team.instructionHash ? rulePlan(run,key,fixed) : replan(run,fixed)
      }
      if (act==='selection-draft') return open(await get(root))
      return dialog('준비를 중단하고 다시 계획할까요?',
        kv('직접 선택한 후보',r.manualSelection.candidate)+
        '<p>현재 검사와 승인 요청을 닫고 종료를 확인한 뒤 편집 가능한 새 캔버스를 엽니다. 기존 원본과 실행 기록은 유지됩니다.</p>'+
        '<p class="ask">이전 승인과 실행 결과, 질문 답변을 가져오지 않습니다. 지시, 파일 범위, 예산과 검사 조건을 다시 확인하세요. 새 실행은 직접 승인해야 시작됩니다.</p>'+
        (r.team.instructionHash?'<p>공통 지시의 수신자를 다시 선택합니다.</p>':''),
        '준비 중단 후 새 초안',async()=>open(await send('selection-replan',{attempt:r.manualSelection.attempt},'기존 후보 준비를 중단했습니다.')),
        'danger')
    }
    case 'memory-status': {
      const m=await get('/ui/local-memory'),mb=n=>n+' MiB'
      return dialog('로컬 추론 메모리 · 같은 PC의 DayDream 요청',
        kv('호출 중 / 대기',m.active+' / '+m.pending)+kv('RAM 예약 / 한도',mb(m.ramReserved)+' / '+mb(m.ramLimit))+
        kv('현재 여유 RAM / 최소 유지',mb(m.ramFree)+' / '+mb(m.ramFloor))+
        kv('VRAM 예약 / 한도',m.cpuOnly?'CPU 전용':mb(m.vramReserved)+' / '+(m.vramLimit?mb(m.vramLimit):m.observed?mb(m.observed.total):'미지정'))+
        kv('VRAM 측정',m.observed?mb(m.observed.free)+' 여유':m.monitor?'최근 측정값 없음':'비활성')+
        '<p>예약량은 모델 파일 크기와 문맥 길이에 따른 추정치입니다. 외부 프로그램과 서버에 남아 있는 모델은 직접 제어하지 않습니다.</p>')
    }
    case 'warm-copies': {
      const endpoint=root+'/prepared-copies',pool=await get(endpoint)
      return dialog('선택한 파일의 Git 사본 미리 준비',
        chip('folder',r.input.dir)+kv('사용 가능',pool.ready.length)+
        pool.ready.map(x=>kv('만료',clock(new Date(x.expires).toISOString()))).join('')+
        (pool.held?kv('사용 보류',pool.held):'')+
        '<p>같은 기준본의 다음 실행마다 하나씩 사용합니다. 원본 이력은 포함하지 않습니다. 15분간 보관하며 전체 한도는 8개입니다. 기준이 바뀌면 새 실행에서 준비하세요.</p>'+
        '<label>유지할 최소 수<select id="warm-count"><option value="1">1개</option><option value="2">2개</option><option value="3">3개</option><option value="0">이 기준본의 준비 사본 정리</option></select></label>',
        '요청',async()=>{
          const info=await mutate(endpoint,{...version,count:Number(field('warm-count').value)})
          toast('사용 가능 '+info.ready.length+'개 · 보류 '+info.held+'개')
        })
    }
    case 'codex-links':{
      const path='/studio/codex-links',runId=r.id
      const {items}=await post(path,{runId})
      const summary=items.map(x=>kv(x.role,(x.available?'연결 가능':'현재 사용 불가')+' · '+new Date(x.expires).toLocaleString()+'까지')).join('')
      const body=kv('이전 실행 ID',runId,true)+(summary||'<p>현재 연결된 역할 기록이 없습니다.</p>')+
        '<p>새 실행 전 참여 CLI의 Codex 역할 대화 저장을 열어 이 ID를 입력하세요. 대화를 이어가려면 계정·역할·자료가 일치해야 합니다. 연결 해제는 공식 Codex 기록에 영향을 주지 않습니다.</p>'
      if(!items.length)return dialog('Codex 역할 대화',body)
      return dialog('Codex 역할 대화',body+'<label>해제할 역할<select id="codex-unlink"><option value="">역할 선택</option>'+
        items.map(x=>'<option value="'+e(x.role)+'">'+e(x.role)+'</option>').join('')+'</select></label>',
        '선택한 연결 해제',async()=>{
          const forget=field('codex-unlink').value
          if(!forget)throw Error('해제할 역할을 선택하세요.')
          await post(path,{runId,forget,consent:true})
          field('codex-unlink').closest('dialog')?.close()
          toast('이전 대화 연결을 해제했습니다.')
        })
    }
    case 'origin-review':{
      const info=await get(root+'/origin')
      if(info.state!=='pending')return dialog('Git 기준 변경',info.state==='clear'?'<p>대기 중인 변경이 없습니다.</p>':json(info))
      return dialog('Git 참조 변경 · 원인 확인',
        '<p>브랜치, HEAD, stash 또는 다른 Git 참조가 변경되었습니다. PC에서 직접 변경 원인을 확인하세요. 이전 실행은 계속 격리됩니다.</p>'+
        kv('변경된 항목',info.hold.reason.join(', '))+fold('변경 전후 지문',json(info),true)+
        '<label>원인<select id="origin-reason"><option value="">미확인</option><option value="user_git">직접 실행한 Git 작업</option><option value="known_sync">허용한 동기화</option><option value="investigated">그 외 원인 조사 완료</option></select></label>',
        '새 기준으로만 작업 허용',()=>{
          const cause=field('origin-reason').value
          if(!cause)throw Error('원인을 확인해야 새 작업을 시작할 수 있습니다.')
          return mutate(root+'/origin/ack',{digest:info.digest,cause,freshOnly:true},'이전 실행은 격리했습니다. 새 작업을 시작하세요.')
        })
    }
    case 'answer':
      document.getElementById('follow')?.focus()
      return
    case 'cancel':
      return ask(
        '실행 중지',
        '이 실행의 진행 중인 작업과 대기 중인 요청을 중지합니다.',
        () => send('cancel'),
        'danger',
      )
    case 'proceed':
      return ask('성공한 후보로 진행', '완료되지 않은 역할의 결과는 이번 선택에서 제외합니다.', () =>
        send('proceed'),
      )
    case 'resume':
    case 'pause':
      return send(act)
    case 'reject':
      return ask(
        '반려',
        '승인 절차를 중단합니다. 반려 후 잠시 동안 철회할 수 있습니다.',
        () => send('reject', { generation: r.generation ?? 0 }),
        'danger',
      )
    case 'withdraw':
      return send('withdraw', { decisionId: r.rejection.id }, '반려를 철회했습니다.')
    case 'takeover':
      return ask(
        '직접 편집 요청',
        '지금 실행 중인 모델의 응답이 끝나면 PC에서 수정할 별도 사본을 준비합니다. 수집을 마칠 때까지 검사와 다음 호출은 시작하지 않습니다.',
        () => send('takeover', {}, '직접 편집을 요청했습니다.'),
      )
    case 'handoff': {
      const info = await get(root + '/open')
      dialog(
        '직접 편집',
        `<p>이 폴더의 아래 파일만 수정하고 저장한 뒤 제출하세요. 이동·삭제와 생성 경로는 앞서 지정한 계획으로 고정됩니다.</p>${pathInfo('편집할 폴더', info.folder)}${json(info.files)}
        ${info.moves?.length?fold('이동 계획',json(info.moves),true):''}
        ${info.create?.length?fold('생성 계획',json(info.create),true):''}
        ${info.remove?.length?fold('삭제 계획',json(info.remove),true):''}`,
        '편집본 제출',
        () => send('handoff'),
      )
      return
    }
    case 'hooks': {
      const data = await get(root + '/hooks')
      if(data.drift){
        const {before,after}=data.drift
        return dialog('실행 중 훅이 바뀌었습니다',
          '<p>이번 실행에 고정한 이전 스크립트를 계속 사용할 수 있습니다. 새 파일을 사용하려면 취소 후 새 실행을 시작하세요.</p>'+
          '<h3>이전 고정본</h3>'+json(before)+'<h3>현재 파일</h3>'+json(after)+
          '<label>진행 방법<select id="driftDecision"><option value="" disabled selected>진행 방법 선택</option><option value="cancel">실행 취소</option><option value="allow_once">이번 실행에만 이전 고정본 사용</option>'+
          (data.drift.canDisable?'<option value="disable">바뀐 선택 훅만 이번 실행에서 제외</option>':'')+
          (!r.input.automation?'<option value="replan">취소 후 새 초안에서 다시 계획</option>':'')+
          '</select></label><p>새 초안에는 이전 전송 동의, 승인, 체크포인트와 실행 결과를 복사하지 않습니다.</p>',
          '결정 제출',async()=>{
            const decision=field('driftDecision').value
            if(!decision)throw Error('바뀐 훅의 진행 방법을 선택하세요.')
            if(decision!=='replan')return send('hooks',{fingerprint:data.drift.fingerprint,decision})
            const draft=r.input.graph?null:replanDraft(r.input)
            if(draft&&!window.confirm('기존 실행을 취소하고 새 작업 입력란을 바꿀까요? 역할과 파일 범위를 다시 확인하세요.'))return
            await send('hooks',{fingerprint:data.drift.fingerprint,decision:'cancel'},'기존 실행을 취소했습니다.')
            if(!draft)return replan(r)
            s.d=draft
            select()
            paint()
            toast('새 초안의 연결과 훅을 확인하고 다시 계획하세요.')
          }, 'primary', r.hookRequest?.expiresAt)
      }
      dialog(
        '호스트 훅 검토',
        `<p>이 PC에서 아래 명령이 실행됩니다. 신뢰하는 프로젝트의 지시만 허용하세요.</p>${json(data.selected)}${kv('만료', clock(r.hookRequest.expiresAt))}
   ${data.canDisable ? '' : '<p>필수 훅을 건너뛸 수 없습니다. 실행을 원하지 않으면 작업을 취소하세요.</p>'}
   <label>처리 방식<select id="decision"><option value="" disabled selected>처리 방식 선택</option><option value="allow_once">이번 실행에만 허용</option>${data.canDisable ? '<option value="disable">선택 훅 없이 진행</option>' : ''}${data.canTrust && !r.input.automation ? '<option value="trust">같은 조건에서 실행 허용</option>' : ''}<option value="cancel">작업 취소</option></select></label>`,
        '결정 제출',
        () => {
          const decision=field('decision').value
          if(!decision)throw Error('훅 처리 방식을 선택하세요.')
          return send('hooks', { fingerprint: r.hookRequest.fingerprint, decision })
        },
        'primary', r.hookRequest.expiresAt,
      )
      return
    }
    case 'revoke':
      return ask('훅 승인 회수', '이미 실행한 훅은 유지됩니다. 대기 중인 훅과 같은 조건의 다음 실행에 기존 승인을 사용할 수 없게 됩니다.', () => send('hooks/revoke'))
    case 'revise-check': {
      const live=await get(root+'/live')
      const change=live.checkRevision
      if (!change || change.stateVersion!==r.stateVersion) throw Error('STALE_LIVE_CONTROL')
      return dialog('검사 중 지시 변경',
        `<label>재작업 범위<select id="check-scope">${checkRevisionChoices(change.options)}</select></label>
         <label>새 요구사항<textarea rows="4" id="check-goal" maxlength="1536"></textarea></label>`,
        '수신자와 재실행 범위 검토',()=>{
          const option=change.options.find(o=>o.digest===field('check-scope').value)
          const text=field('check-goal').value.trim()
          if (!text) throw Error('전달할 내용을 입력하세요.')
          if (!option) throw Error('STALE_LIVE_CONTROL')
          if (!confirmCheckRevision(option,text)) return
          return mutate(root+'/live',{...version,revision:live.revision,action:'reviseCheck',audience:option.digest,text},
            '기존 검사를 닫고 변경한 역할을 다시 배정합니다.')
        })
    }
    case 'decide': {
      const t = r.tool,
        review = t.stage === 'review'
      if (t.command?.[0]==='paid.node') {
        const path='/tool-requests/'+t.id
        const p=await get(path+'/paid-preview')
        const usd=n=>'$'+(n/1e9).toFixed(9)
        const rate=p.rate
        const extra=p.provider==='gemini-api'?' Gemini API는 전문·업무 목적의 사용 자격이 있습니다.':
          p.provider==='xai-api'?' xAI API의 유효한 이용 계약을 확인했습니다.':''
        return dialog('유료 API 호출 1회 검토',`
          ${kv('노드',p.role+' · '+providers[p.provider])}${kv('모델',p.model,true)}${kv('실행 회차',p.attempt,true)}
          ${kv('전송 주소',p.endpoint,true)}${kv('만료',clock(t.expiresAt))}
          ${kv('권한',t.permission)}${kv('인자 지문',t.argsHash,true)}${kv('정책 지문',t.policyVersion,true)}
          ${kv('입력 예상 · 출력 상한',rate.input+' · '+rate.output+' 토큰')}
          ${kv('입력 · 출력 단가 / 100만 토큰','$'+rate.inputRate/1000+' · $'+rate.outputRate/1000)}
          ${kv('이번 예상액 · 실행 예산',usd(p.estimate)+' · '+usd(p.limit))}
          <p class="ask">예산은 입력한 단가와 예상량 기준입니다. 실제 청구액은 더 클 수 있고 중단해도 이미 전송한 호출은 과금될 수 있습니다.</p>
          ${p.recipients.length?kv('배선에 따라 결과를 받을 수 있는 다른 담당자',p.recipients.join(' / ')):''}
          ${fold('실제 전송 본문 · 인증 헤더 제외',json(p.body),true)}
          ${consent('paid-rights','본인이 사용 권한이 있는 API 키와 자료이며 위 수신자와 배선에 따른 전달을 허용합니다. 모델 학습·증류나 경쟁 모델 개발에 사용하지 않습니다.'+extra)}
          ${consent('paid-bill','구독과 별도로 과금되는 위 본문 1회 전송에 동의합니다.')}
          ${button('deny-tool','거부하고 중단','','danger')}`,'동의하고 한 번 전송',()=>{
            if(!field('paid-rights')?.checked || !field('paid-bill')?.checked)
              throw Error('자료 전송 권한과 별도 과금 동의를 확인하세요.')
            return mutate(path+'/decision',{...version,decision:'allow_once',
              fingerprint:t.fingerprint,acceptedChanges:t.binding,
              paidConsent:{token:p.token,billing:true,rights:true}})
          }, 'primary', t.expiresAt)
      }
      const revise = r.team && !review && !t.localDraft && !r.input.automation && !r.input.localInference &&
        (await get(root+'/live').catch(()=>null))?.checkRevision
      const decide = (decision) =>
        mutate('/tool-requests/' + t.id + '/decision', {
          ...version,
          decision,
          fingerprint: t.fingerprint,
          acceptedChanges: decision === 'allow_once' && t.sensitive ? t.binding : undefined,
        })
      dialog(
        review ? '리뷰 담당에게 최종본 전달' : '검사 실행 검토',
        `<p>${review ? '저장본에 있던 변경까지 아래 리뷰 담당에게 보냅니다.' : '이 PC에서 테스트 코드가 실행됩니다. 신뢰하는 프로젝트만 허용하세요.'}</p>
    ${kv(
      review ? '수신자' : '실행 명령',
      review
        ? t.recipients?.map(a=>[a.role,a.nodeRole,providers[a.provider]||a.provider,a.model||'기본 모델',a.target,a.scope,'회차 '+a.attemptId].filter(Boolean).join(' · ')).join('\n') || t.command.slice(1).join(' · ')
        : t.command.join(' '),
      true,
    )}${kv('만료', clock(t.expiresAt))}${kv('허용 지문', t.fingerprint, true)}
    ${t.permission?kv('권한',t.permission):''}
    ${t.cwd?.length?kv('실행 사본 경로',t.cwd.join('\n'),true):''}
    ${t.argsHash?kv('인자 지문',t.argsHash,true)+kv('정책 지문',t.policyVersion,true):''}
    ${t.stage === 'candidate' && !t.localDraft && r.input.graph?.nodes.some((n) => n.kind === 'Check' && n.config.redGreen) ? '<p class="note">기준본, 테스트 추가본, 구현 통합본, 전체 회귀를 최대 '+t.cwd?.length+'회 검사합니다. 자동 수정 뒤에는 다시 묻습니다.</p>' : ''}
    ${t.localDraft?.commands?'<p class="ask">'+e(t.localDraft.role)+'의 임시 사본에서 표시한 도구 한 번만 허용합니다. 로컬 모델에는 변경 통계 또는 구문 판정만 전달됩니다.</p>':t.localDraft?'<p class="ask">'+e(t.localDraft.role)+'의 중간 검사를 한 번 실행하고 '+(t.localDraft.detail?'건수와 실패 분류·비교 연산·값의 자료형·전송 허용 파일의 위치를 최대 5건':'통과·실패·생략 건수만')+' 로컬 모델에 돌려줍니다. 최종 검사와 원본 적용은 별도로 승인합니다.</p>':''}
    ${t.reviewPatch ? diff(t.reviewPatch) : ''}
    ${t.sensitive ? consent('sensitive', review ? '선행 변경을 검토했고 위 담당자에게 전송하는 데 동의합니다.' : '테스트 또는 설정 변경을 확인했습니다.') : ''}
    ${revise?.stateVersion===r.stateVersion?button('revise-check','검사 중 지시 변경','list','tiny'):''}
    ${r.allowedActions?.includes('selection-replan')?button('selection-replan','준비 중단 후 새 초안','refresh','tiny'):''}
    ${button('deny-tool', '거부하고 중단', '', 'danger')}`,
        review ? '한 번 전송' : '한 번 허용',
        () => {
          requireChecked('sensitive')
          return decide('allow_once')
        },
        'primary', t.expiresAt,
      )
      return
    }
    case 'deny-tool': {
      const t = r.tool
      return mutate('/tool-requests/' + t.id + '/decision', {
        ...version,
        decision: 'deny',
        fingerprint: t.fingerprint,
      })
    }
    case 'prepare': {
      const choices = candidates(r).filter(c => !candidateLock(r,c))
      if (r.team && role && !choices.some(c => c.id === role))
        throw Error('현재 선택할 수 없는 후보입니다. 실행 상태를 다시 확인하세요.')
      const pick =
        choices.find((c) => c.id === (role || r.team?.selected)) ||
        (!role && choices.length === 1 ? choices[0] : null)
      if (r.team && !pick) {
        if (!choices.length) throw Error('검사를 통과한 후보가 없습니다.')
        dialog(
          '후보 선택',
          choices
            .map((c) => button('prepare', roleName(c.id), 'code', 'wide', `data-role="${e(c.id)}"`))
            .join(''),
        )
        return
      }
      const initial = r.team?.selected === pick?.id ? r.team?.selectedGroups : []
      let reviewed
      dialog(
        pick ? roleName(pick.id) + ' · 변경 묶음' : '최종본 다시 준비',
        `<p>선택한 변경을 기준으로 다시 검증합니다. 이 단계에서 원본 파일은 바뀌지 않습니다.</p>
    ${pick ? '<p class="note">이동 경로와 필수 설정은 함께 선택합니다. 선택한 파일 안의 정적 참조를 분석하며 동적 경로나 별칭은 직접 확인하세요.</p><div id="approval-groups">' + groupList(pick.groups, initial) + '<p id="group-warning" class="bad" role="alert"></p></div>' + fold('묶음 ID와 경로', json(pick.groups)) + fold('후보 전체 변경', diff(pick.patch)) : ''}${consent('full', '캐시 없이 전체 검사')}`,
        '검증 시작',
        () =>
          send('prepare', {
            full: field('full').checked,
            candidate: pick?.id,
            groupIds: pick ? reviewed() : undefined,
          }),
      )
      if (pick) reviewed = previewGroups(post, root, version, pick)
      return
    }
    case 'approve': {
      const final = await get(root + '/final')
      if (final.stateVersion !== r.stateVersion || final.reviewHash !== r.review?.reviewHash ||
          final.generation !== r.review?.generation || final.state !== 'waiting_approval')
        throw Error('STALE_APPROVAL')
      const selected = candidates(r).find((c) => c.id === r.team?.selected)
      const selectedPatch = r.patchHash ? await get(root + '/diff') : null
      if (selectedPatch && selectedPatch.patchHash !== r.patchHash) throw Error('STALE_APPROVAL')
      const warning = final.staleReason
        ? `<p class="bad">승인할 수 없습니다. 다시 준비하세요. ${e(final.staleReason)}</p>`
        : ''
      dialog(
        '최종본 검토 및 승인',
        `${warning}${pathInfo('반영할 원본', final.root)}
   ${kv('브랜치', r.workspace?.branch || '브랜치 없음')}${kv('기준', r.input.base + ' · ' + r.input.expectedHash, true)}
   ${selected ? kv('후보', roleName(selected.id)) + kv('후보 검사', clock(selected.checkedAt)) : ''}
   ${selected&&r.team?.selectedGroups?fold('선택과 제외 근거',json(selected.groups.map(g=>({...g,included:r.team.selectedGroups.includes(g.id)})))):''}
   ${selectedPatch ? fold('선택 결과와 기준의 차이', diff(selectedPatch.patch)) : ''}
   ${r.team?.reviews?.length ? fold('리뷰 판정과 근거', json(r.team.reviews)) : ''}
   <h3>현재 원본과 최종본의 차이</h3>
   ${kv('승인 세대', final.generation)}${kv('승인 만료', clock(final.expiresAt))}${kv('승인 지문', final.reviewHash, true)}
   ${kv('반영 파일', final.changed.join(' · '))}${final.oursDiffersFromBase ? '<p class="ask">기준 이후의 변경과 합쳐졌습니다.</p>' : ''}
   ${checkInfo(final.check)}${diff(final.patch)}${final.existing.length ? json(final.existing) + consent('existing', '기존 실패를 확인했으며 이를 포함해 반영합니다.') : ''}
   ${consent('post-test', '반영한 뒤 테스트 다시 실행', r.input.graph?.nodes?.find((n) => n.kind === 'Apply')?.config.postTest)}${consent('apply', '위 변경을 확인했고 원본 반영에 동의합니다.')}`,
        final.staleReason ? null : '백업 후 ' + final.changed.length + '개 파일에 적용',
        () => {
          requireChecked('existing')
          requireChecked('apply')
          return withFileProgress(r,get,()=>send('apply', {
            generation: final.generation,
            reviewHash: final.reviewHash,
            postTest: field('post-test').checked,
            acceptExisting: final.acceptExisting,
          }))
        },
        'primary', final.expiresAt,
      )
      return
    }
    case 'undo':
    case 'receipt': {
      const info = await get(receipt)
      if (act === 'receipt') {
        const operations=await get('/writes').catch(()=>[])
        return dialog('적용 영수증',writeControl(operations.find(x=>x.id===info.id))+receiptDetails(info))
      }
      if (info.id!==r.receiptId || info.runId!==r.id || info.backupExpiredAt ||
          !['applied','partially_undone'].includes(info.state)) throw Error('STALE_RECEIPT')
      receiptVersion = info.version
      dialog(
        '코드 되돌리기',
        `<p>선택한 변경 묶음을 적용 직전 상태로 복원합니다.</p>${groupList(info.groups.filter((g) => !g.restored))}${fold('영수증', json(info))}`,
        '선택한 변경 되돌리기',
        () => withFileProgress(r,get,()=>mutate(receipt + '/undo', { version: info.version, groups: chosenGroups() })),
        'danger',
      )
      return
    }
    case 'confirm-kept':
    case 'recover': {
      const info = await get(receipt + '/inspect')
      if (info.receipt.state!=='partial'||info.receipt.runId!==r.id)throw Error('STALE_RECEIPT')
      receiptVersion = info.receipt.version
      const token=info.observation.slice(0,8)
      const rows=info.actual.map(file=>{
        const selected=info.receipt.selected.includes(file.group)
        const state=!selected?'이번 복구 대상 밖':file.matches?'기록과 일치':
          file.plannedEffect?'계획한 결과와 일치 · 교체 근거 대조 필요':'외부 변경 또는 미확인'
        return '<article class="card">'+kv(file.path,state)+
          (file.content!=null?fold('현재 파일 내용','<pre>'+e(file.content)+'</pre>',!file.matches):
            !file.matches?'<p class="note">내용을 표시할 수 없습니다. PC에서 파일의 존재 여부와 직접 변경한 내용을 확인하세요.</p>':'')+
          fold('파일 식별 정보와 속성',kv('기록한 지문',file.expectedIdentity,true)+
            kv('관찰 지문',file.identity,true)+kv('변경 묶음',file.group,true)+
            json({기록:file.expectedAttributes===undefined?'미확인':file.expectedAttributes,
              관찰:file.observedAttributes===undefined?'미확인':file.observedAttributes}))+'</article>'
      }).join('')
      const evidence=pathInfo('작업 폴더',r.input.dir)+fileProgress(info.receipt,true)+rows+
        fold('영수증과 복구 범위',json(info.receipt))
      if(act==='confirm-kept'){
        if(el.dataset.receipt!==r.receiptId||el.dataset.observation!==info.observation)
          throw Error('파일 상태가 달라졌습니다. 복구 검토를 다시 여세요.')
        return dialog('현재 상태 유지 및 잠금 해제',
          '<p class="ask">선택한 영수증의 미해결 변경도 그대로 남습니다. 파일을 복원하지 않으며 이 영수증으로 다시 Undo할 수 없습니다. 다른 영수증의 잠금은 유지됩니다.</p>'+
          evidence+consent('keep-files','남은 파일과 직접 편집한 내용을 확인했습니다.')+
          '<label>확인 지문 '+e(token)+' 입력<input id="keep-token" maxlength="8" autocomplete="off" spellcheck="false"></label>',
          '그대로 유지하고 종료',()=>{
            requireChecked('keep-files')
            if(field('keep-token').value.trim()!==token)throw Error('확인 지문을 다시 입력하세요.')
            return mutate(receipt+'/confirm-kept',{version:info.receipt.version,observation:info.observation},
              '현재 변경을 유지한 채 복구를 종료했습니다.')
          },'danger')
      }
      dialog(
        '복구 검토',
        '<p>이번 차수에서 교체가 확인된 파일만 원본 백업으로 복구합니다. 충돌한 묶음은 잠금을 유지합니다.</p>'+
          evidence+consent('recover','관찰한 파일과 대상 경로를 확인했습니다.')+
          '<hr><p class="note">수동 변경을 포함한 현재 상태를 유지하려면 별도 확인이 필요합니다.</p>'+
          button('confirm-kept','현재 상태 유지 검토','','tiny danger',
            'data-receipt="'+e(r.receiptId)+'" data-observation="'+e(info.observation)+'"'),
        '복구 시도',
        () => {
          requireChecked('recover')
          return withFileProgress(r,get,()=>mutate(receipt + '/recover', {
            version: info.receipt.version,
            observation: info.observation,
          }))
        },
        'danger',
      )
      return
    }
    case 'corrections': {
      const {corrections}=await import('./corrections.js')
      return corrections(r,{get,post,dialog,mutate})
    }
    case 'comment-status': {
      if(s.historyAttempt||s.freeze)throw Error('현재 회차로 돌아가세요.')
      const resolved=el.dataset.resolve==='yes'
      return send('comments/status',{comment:el.dataset.note,resolved},resolved?'해결한 메모는 전송에서 제외합니다.':'메모를 다시 열었습니다.')
    }
    case 'comment': {
      if(s.historyAttempt||s.freeze)throw Error('현재 회차로 돌아가세요.')
      const target={path,side,line:Number(line)}
      const candidate=el.dataset.candidate&&r.team?.candidates.find(c=>
        c.id===el.dataset.candidate&&c.attemptId===el.dataset.attempt)
      if(el.dataset.candidate&&!candidate)throw Error('후보가 바뀌었습니다. 변경 내용을 다시 여세요.')
      const authors=candidate?candidateLineAuthors(r,candidate,target):[x]
      if(!authors.length)throw Error('이 줄과 일치하는 작성자가 없습니다. 담당 변경 탭에서 원래 패치를 확인하세요.')
      const contributor=candidate?`<label>수정 담당자<select id="note-owner">
        ${authors.length>1?opt('','직접 선택하세요',''):''}
        ${authors.map(a=>opt(a.id,[roleName(a.id),providers[a.provider]||a.provider,a.model,a.attemptId.slice(0,8)].filter(Boolean).join(' · '))).join('')}
        </select></label>`:''
      dialog(
        (candidate?'통합 후보 '+candidate.id:roleName(key)) + ' · 줄 메모',
        `${kv(path, (side === 'old' ? '이전 ' : '변경 ') + line + '번 줄')}${contributor}${memo()}<p class="muted">지금은 기록에만 저장합니다. ${r.input.graph?'수정 요청에서 선택한 뒤 전송합니다.':'같은 역할을 다시 실행할 때 미해결 메모만 전송됩니다.'}</p>`,
        '메모 저장',
        () => {
          const text = field('memo').value.trim()
          if (!text) throw Error('메모 내용을 입력하세요.')
          const owner=candidate?authors.find(a=>a.id===field('note-owner').value):x
          if(!owner)throw Error('수정을 요청할 작성자 한 명을 선택하세요.')
          return send(
            'comments',
            {
              role: candidate?owner.id:key,
              attemptId: owner.attemptId,
              patchHash: owner.patchHash,
              candidate:candidate?{id:candidate.id,attemptId:candidate.attemptId,patchHash:candidate.patchHash}:undefined,
              ...target,
              text,
            },
            '메모를 저장했습니다.',
          )
        },
      )
      return
    }
    case 'retry': {
      const fixedRules=!!r.team?.instructionHash
      const list = fixedRules?[x.provider]:choices({...r.input,profiles:s.d?.profiles??[{provider:x.provider}]}, key)
        .filter(provider=>!x.localSteps||['ollama','lmstudio'].includes(provider))
      const describe=role=>[
        [providers[role.provider],role.model||'기본 모델'].join(' / '),
        role.effort&&'추론 '+role.effort,role.outputTokens&&'출력 한도 '+role.outputTokens,
        role.localSteps?'로컬 호출 최대 '+role.localSteps+'회':'기본 실행',
        role.localCheck&&(role.localDetail?'중간 검사 및 상세 결과 전달':'중간 검사'),
        '스킬 '+(role.skills?.join(', ')||'없음'),'훅 '+(role.hooks?.join(', ')||'없음'),
      ].filter(Boolean).join(' · ')
      dialog(
        roleName(key) + ' 재실행',
        `${x.question ? `<p class="ask">${e(x.question)}</p>${kv('답변 기한', clock(x.questionExpiresAt))}` : ''}
   <label>${x.question ? '질문에 답하기' : '추가 지시 (선택)'}${memo(s.drafts.get(draft), 4096)}</label>
   <div class="pair"><label>제공자<select id="new-provider">${list.map((p) => opt(p, providers[p], x.provider)).join('')}</select></label>
    <label>모델<input id="new-model" placeholder="기본 모델" value="${e(x.model)}"></label></div>
    <label>스킬 ID (쉼표 구분)<input id="new-skills" value="${e((x.skills || []).join(', '))}"></label>
    ${x.hooks?.length ? kv('유지할 훅',x.hooks.join(', ')) : ''}
    ${x.effort ? kv('유지할 추론 강도',x.effort) : ''}
    ${x.outputTokens ? kv('유지할 출력 한도',x.outputTokens+' 토큰') : ''}
    ${x.localSteps?kv('로컬 도구 설정',describe(x))+'<p class="note">추가 호출과 중간 검사 설정은 유지됩니다. 이 설정을 바꾸거나 다른 종류의 모델로 전환하려면 새 실행을 만드세요.</p>':''}
    ${fixedRules?'<p class="ask">공통 지시가 적용된 시도입니다. 모델과 스킬을 유지하고 다음 화면에서 수신자를 확인합니다. 대상을 바꾸려면 공통 지시 재계획을 선택하세요.</p>':''}
    <p class="note">기존 경로·훅·역할 한도를 유지합니다. 호환되지 않는 모델은 새 실행에서 설정하세요.</p>
    <p class="note">이전 시도는 보존됩니다. 리뷰와 영향을 받는 후속 역할도 다시 실행될 수 있습니다.</p>`,
        '전송 전 검토',
        async () => {
          const assignment = {
            provider: field('new-provider').value,
            model: field('new-model').value.trim() || undefined,
            skills: split(field('new-skills').value),
            hooks:x.hooks, effort:x.effort, outputTokens:x.outputTokens,
            localSteps:x.localSteps,localCheck:x.localCheck,localDetail:x.localDetail,
          }
          const body = {
            ...version,
            role: key,
            answerId: x.questionId,
            memo: field('memo').value.trim() || undefined,
            assignment,
          }
          if (x.questionId && !body.memo) throw Error('질문에 대한 답을 입력하세요.')
          if (['ollama', 'lmstudio'].includes(assignment.provider) && !assignment.model)
            throw Error('MODEL_REQUIRED')
          const plan = await post(root + '/retry/preview', body)
          if (!plan.planHash) throw Error('PLAN_CHANGED')
          dialog(
            '재실행 전송 범위',
            `${plan.retrySettings?kv('기존 설정',describe(plan.retrySettings.previous))+kv('재실행 설정',describe(plan.retrySettings.next)):''}
     <p>${e(plan.transfer)}</p>${kv('추가 지시', body.memo)}${kv('줄 메모', plan.lineComments?.length || 0)}
     ${kv('예상 배정',plan.estimatedCalls+'회 · 결과 재사용으로 기본 호출 '+(plan.avoidedCalls??0)+'회 절약 예상')}
     ${sharedReplay(plan)}
     ${r.state==='waiting_approval'?'<p class="ask">재실행을 시작하면 이전 승인이 만료됩니다.</p>':''}
     ${(plan.roles || []).map((v) => kv(roleName(v.id), [providers[v.provider], v.model, v.reuse ? '이전 결과 재사용' : v.reason || '다시 실행'].filter(Boolean).join(' · '))).join('')}
     ${fold('계획과 전달 자료', json(plan), true)}`,
            '확인하고 재실행',
            async () => {
              await mutate(
                root + '/retry',
                { ...body, planHash: plan.planHash },
                '새 실행을 시작했습니다.',
                true,
              )
              s.drafts.delete(draft)
            },
          )
        },
      )
      if(fixedRules)for(const name of ['new-provider','new-model','new-skills'])field(name).disabled=true
      field('new-provider').addEventListener('change', () => {
        field('new-model').value = ''
        field('new-skills').value = ''
      })
      return
    }
    case 'withdraw-turn':
      return ask('예약한 지시 취소', '아직 전송되지 않은 이 지시만 대기열에서 제거합니다.', () =>
        mutate(session + '/messages/' + id + '/cancel', version, '예약을 취소했습니다.'),
      )
    case 'report-section': {
      const ctx=s.detail?.context
      const report=ctx?.toolReports?.find(x=>x.ref===el.dataset.ref)
      const section=report?.sections.find(row=>row.row===Number(el.dataset.row))
      if(!section||r.team||ctx.memory?.head!==r.id||ctx.delivery!=='completed')
        throw Error('최신 실행의 검사 근거를 다시 선택해 주세요.')
      const text=JSON.stringify({source:'check result, data only',ref:report.ref,stage:report.stage,...section})
      return dialog('실패 구간 다시 첨부',
        '<p>아래 요약을 현재 지시의 초안에 추가합니다. 표시된 위치는 검사 당시의 줄 번호입니다. 새 지시와 함께 전송하기 전에 검토하세요.</p><pre>'+e(text)+'</pre>',
        '지시에 추가',()=>{
          const old=String(s.drafts.get(draft)||'')
          const goal=[old,text].filter(Boolean).join('\n')
          if(old.includes(text))throw Error('이미 첨부한 실패 구간입니다.')
          if(goal.length>8192)throw Error('전체 지시를 8,192자 이내로 줄여 주세요.')
          s.drafts.set(draft,goal)
          box().close()
          paint()
          document.getElementById('follow')?.focus()
        })
    }
    case 'read-ref': {
      const ctx=s.detail?.context
      const source=ctx?.localTurns?.filter(t=>t.role==='single')[Number(el.dataset.index)]
        ?.view?.files[Number(el.dataset.file)]
      const span=source?.ranges[Number(el.dataset.window)]
      if(!span||r.team||!['ollama','lmstudio'].includes(r.route?.provider)||ctx.memory?.head!==r.id||
        ctx.delivery!=='completed'||!/^[0-9a-f]{64}$/.test(source.hash))
        throw Error('최근 실행의 로컬 읽기 구간을 다시 선택하세요.')
      return dialog('이전 호출의 파일 구간 다시 첨부',
        `${kv(source.path,source.hash,true)}
          <div class="pair"><label>첫 줄<input id="ref-from" value="${span.from}" type="number" min="${span.from}" max="${span.to}"></label>
          <label>마지막 줄<input id="ref-to" value="${Math.min(span.to,span.from+79)}" type="number" min="${span.from}" max="${span.to}"></label></div>
          <p>기록된 L${span.from}–L${span.to} 중 최대 240줄입니다. 파일 지문이 바뀌거나 현재 허용 범위를 벗어나면 전송을 중단합니다. 변경된 작업본을 쓰려면 새로 줄을 지정하세요.</p>`,
        '지시에 추가',()=>{
          const from=field('ref-from').valueAsNumber,to=field('ref-to').valueAsNumber
          if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<span.from||to>span.to||to<from||to-from>=240)
            throw Error('기존 구간 중 1~240줄을 선택하세요.')
          const old=String(s.drafts.get(draft)||'')
          const goal='@read '+source.path+'#L'+from+'-L'+to+' sha256='+source.hash+'\n'+old
          if(goal.length>8192||(goal.match(/^\s*@read\s/gm)||[]).length>16)
            throw Error('16개 구간과 전체 지시 8,192자 이내로 줄여 주세요.')
          s.drafts.set(draft,goal)
          box().close()
          paint()
          document.getElementById('follow')?.focus()
        })
    }
    case 'line-read': {
      if(!['ollama','lmstudio'].includes(r.route?.provider)||r.team)throw Error('로컬 모델의 단일 실행에서 사용할 수 있습니다.')
      const input=r.input
      const afterUndo=r.state==='undone'
      const paths=input.files.map(path=>path.replaceAll('\\','/')).filter(path=>afterUndo||
        !(input.remove||[]).some(p=>p.replaceAll('\\','/')===path)).map(path=>afterUndo?path:
          (input.moves||[]).find(m=>m.from.replaceAll('\\','/')===path)?.to.replaceAll('\\','/')||path)
      if(!afterUndo&&(r.patchHash||s.detail?.context?.context?.candidateSource))
        paths.push(...(input.create||[]).map(path=>path.replaceAll('\\','/')))
      if(!paths.length)throw Error('읽어 올 코드가 없습니다. 새 파일 선택으로 시작하세요.')
      const last=s.detail?.context?.localTurns?.[Number(el.dataset.index)]?.view?.files
        ?.find(f=>paths.includes(f.path)&&f.ranges.length)
      const start=last?.ranges[0]?.from||1
      const end=Math.min(start+79,last?.ranges[0]?.to||1)
      return dialog('로컬 모델에 보낼 줄 지정',
        `${r.question?fold('모델의 질문','<p>'+e(r.question)+'</p>',true):''}
        <label>작업 파일<select id="read-path">${paths.map(path=>opt(path,path,last?.path||paths[0])).join('')}</select></label>
        <div class="pair"><label>첫 줄<input id="read-from" value="${e(start)}" type="number" min="1"></label>
          <label>마지막 줄<input id="read-to" value="${e(end)}" type="number" min="1"></label></div>
        ${last?'<p>작업본에 확정되지 않은 중간 편집은 이어받지 않습니다. 다음 요청의 원본 줄 번호를 확인하세요.</p>':''}
        <p>1부터 시작하는 줄 번호를 지정하세요. 한 번에 최대 240줄입니다. 요청은 초안에 추가되며 전송 전에 검토할 수 있습니다. 새 지시와 현재 세션의 허용된 이전 문맥도 함께 전달됩니다.</p>`,
        '지시에 추가',()=>{
          const path=field('read-path').value, from=field('read-from').valueAsNumber,to=field('read-to').valueAsNumber
          if(!paths.includes(path)||!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<1||to<from||to-from>=240)
            throw Error('유효한 파일과 1~240줄 범위를 지정하세요.')
          const old=String(s.drafts.get(draft)||'')
          if((old.match(/^\s*@read\s/gm)||[]).length>=16)throw Error('최대 16개 구간까지 지정합니다.')
          const goal='@read '+path+'#L'+from+'-L'+to+'\n'+old
          if(goal.length>8192)throw Error('전체 지시를 8,192자 이내로 줄여 주세요.')
          s.drafts.set(draft,goal)
          box().close()
          paint()
          document.getElementById('follow')?.focus()
        })
    }
    case 'source-turn': {
      const { turns, head } = await get(session)
      if (head !== r.id) throw Error('이 세션의 가장 최근 실행을 선택하세요.')
      if (id && !turns.slice(-96).some(t => t.runId === id)) throw Error('사용할 이전 턴을 다시 선택하세요.')
      return sourceDialog(s,r,turns,id,draft,{dialog,paint})
    }
    case 'steer': {
      const text=s.drafts.get(draft)?.trim()
      if(!text) throw Error('전달할 내용을 입력하세요.')
      return ask('현재 Codex 턴에 전달',text,async()=>{
        await send('steer',{text},'Codex가 지시를 수신했습니다.')
        s.drafts.delete(draft)
        paint()
      })
    }
    case 'message':
    case 'next-turn': {
      const goal = s.drafts.get(draft)?.trim()
      if (!goal) throw Error('전달할 내용을 입력하세요.')
      const next = act === 'next-turn'
      const sourceTurn = !next && s.drafts.get(draft + '/source') || undefined
      const sourceRange=sourceTurn ? s.drafts.get(draft+'/source-range') : undefined
      if (sourceTurn) {
        const mem=await get(session)
        if (mem.head!==r.id || !mem.turns.some(t=>t.runId===sourceTurn && t.attachable!==false)) {
          s.drafts.delete(draft+'/source')
          s.drafts.delete(draft+'/source-range')
          paint()
          throw Error('이전 지시를 사용할 수 없어 첨부를 해제했습니다. 지시 내용을 다시 확인하세요.')
        }
      }
      const reviseVersion = !next && r.allowedActions?.includes('revise_turn') ? r.instructionVersion ?? r.turn ?? 1 : undefined
      const body = { ...version, parentId: r.id, allowSend: true, goal, questionId: r.questionId, next, sourceTurn,sourceRange, reviseVersion }
      const plan = next ? null : await post(session + '/preview', body)
      const change = plan?.context?.revisionOf
      dialog(
        next ? '다음 턴 예약' : change ? '지시 변경 · v'+change.instructionVersion+' → v'+(change.instructionVersion+1) : '전송 전 검토',
        (change ? `<p class="ask">진행 중인 검사를 종료하고 기존 승인과 검사 결과를 만료합니다. 원본 파일은 그대로 두고 새 실행에서 다시 검토합니다.</p>${kv('이전 수정안',change.affected.join(', ')||'변경 없음')}` : '') +
        `${kv('수신자', providers[x.provider])}<p>${e(goal)}</p>${localScope(plan?.context?.localView)}${r.input.nativeCodex?'<p class="ask">Codex가 보관한 이전 스레드를 다시 열어 이 요청을 추가합니다.</p>':''}${plan ? fold('전송 계획과 자료', json(plan), true) : '<p>먼저 예약한 지시가 끝나면 같은 수신자에게 순서대로 전달합니다. 지시마다 모델을 한 번 더 호출합니다. 컨텍스트 탭에서 전송 전에 취소할 수 있습니다.</p>'}`,
        next ? '예약' : change ? '검사 중단 후 재작업' : '확인하고 전송',
        async () => {
          await mutate(
            session + '/messages',
            { ...body, planHash: plan?.context?.planHash },
            next ? '다음 턴을 예약했습니다.' : '후속 실행을 시작했습니다.',
            !next,
          )
          s.drafts.delete(draft)
          s.drafts.delete(draft + '/source')
          s.drafts.delete(draft + '/source-range')
          paint()
        },
      )
      return
    }
    case 'pin':
    case 'exclude':
    case 'forget':
    case 'reset': {
      const mem = s.detail.context.memory
      if (mem.head!==r.id || mem.id!==r.hostSessionId) throw Error('기억을 관리하려면 최신 턴을 여세요.')
      const revision=mem.revision
      const impact=act==='pin'?'':`<p>이전 문맥에 의존하는 예약 지시와 복원 지점의 재사용도 중단됩니다. 이미 보낸 내용은 회수되지 않습니다.</p>
        ${mem.branchCount ? kv('관련 분기',mem.branchCount+'개') : ''}`
      const prompt = {
        pin: '고정할 규칙',
        exclude: '자료 제외',
        forget: '이 기억을 삭제할까요?',
        reset: '세션 기억을 모두 비울까요?',
      }[act]
      dialog(
        prompt,
        act === 'pin'
          ? memo() +
              '<label>유효 시간 (1~8760시간, 비우면 만료 없음)<input id="pin-hours" type="number" min="1" max="8760" step="1"></label>'
          : act === 'exclude'
            ? `<label>다음 턴에서 제외할 자료<select autofocus id="memo">${opt('history', '이전 대화와 요약')}${(s.detail.context.context.files ?? []).map((f) => opt(f.path, '파일 · ' + f.path)).join('')}${(s.detail.context.context.skills ?? []).map((i) => opt(i.id, '스킬 · ' + i.name + ' · ' + i.source)).join('')}${(s.detail.context.context.references ?? []).map((id) => opt(id, '이전 턴 · ' + id)).join('')}</select></label><p>다음 전송에서 이전 대화와 요약, 수정안을 제외합니다.</p>${impact}`
            : impact,
        '확인',
        async () => {
          await mutate(session + '/context', {
            revision,
            action: act,
            item: id,
            text: field('memo')?.value.trim(),
            hours: act === 'pin' && field('pin-hours').value ? Number(field('pin-hours').value) : undefined,
          })
          if(act!=='pin'){
            s.drafts.delete(draft+'/source')
            s.drafts.delete(draft+'/source-range')
            paint()
          }
        },
      )
      return
    }
    case 'scan': {
      const info = await post('/providers/probe', {
        dir: r.input.dir,
        provider: x.provider,
        localOnly: r.input.localOnly,
        skills: true,
      })
      dialog('현재 설치 정보', json(info.resources))
      return
    }
    case 'session-state': {
      const mem=s.detail?.context?.memory
      if(!mem?.canManage||mem.id!==r.hostSessionId)throw Error('현재 세션에서 진행 중인 동작을 먼저 마쳐 주세요.')
      const action=el.dataset.change
      const label={close:'세션 닫기',archive:'기록에 보관',reopen:'다시 열기',delete:'대화 삭제'}[action]
      if(!label)throw Error('세션 작업을 다시 선택하세요.')
      const deleting=action==='delete'
      const text={
        close:'이 대화의 추가 지시와 분기를 중단합니다. 컨텍스트에서 다시 열 수 있습니다.',
        archive:'최근 실행 목록에서 숨기고 기록에 보관합니다. 기록의 컨텍스트에서 다시 열 수 있습니다.',
        reopen:'새 지시를 보내거나 새 작업을 분기할 수 있게 합니다. 실행이나 승인은 자동으로 재개되지 않습니다.',
        delete:'이 PC에 저장한 대화 원문·요약·질문, 고정 규칙, 복원 지점을 지웁니다. 취소할 수 없습니다. 코드와 패치, 영수증, 복구 사본, 사용량 기록은 남습니다. 공급자 기록과 기존 백업은 삭제하지 않습니다.',
      }[action]
      const body={head:mem.head,revision:mem.revision,stateVersion:mem.headVersion,action}
      return dialog(label,`<p>${text}</p>${chip('folder',r.input.dir)}${kv('세션',mem.id,true)}
        ${kv('전체 대화',mem.turns.length+'턴')}
        ${deleting?'<label>삭제할 세션 ID를 그대로 입력하세요.<input id="session-confirm" autocomplete="off" spellcheck="false"></label>':''}`,
        label,async()=>{
          if(deleting) {
            body.confirm=field('session-confirm').value.trim()
            if(body.confirm!==mem.id)throw Error('세션 ID가 다릅니다.')
          }
          await mutate(session+'/lifecycle',body,'세션 상태를 변경했습니다.')
          if(deleting) {
            const own=new Set(mem.turns.map(t=>t.runId))
            for(const key of s.drafts.keys())if(own.has(key.split('/')[0]))s.drafts.delete(key)
          }
        },deleting?'danger':'primary')
    }
    case 'restore-save':
    case 'restore-drop':
    case 'restore-branch':
      return pointAction(s,el,{select,paint,dialog,mutate,toast})
    case 'fork': {
      const input = r.input
      s.d = {
        ...fresh(),
        recipe: 'single',
        dir: input.dir,
        files: input.files.join('\n'),
        tests: input.tests.join('\n'),
        base: input.base,
        localOnly: !!input.localOnly,
        checkpoint: r.id,
        pointOps:{create:input.create,remove:input.remove,moves:input.moves},
      }
      select()
      paint()
      toast('체크포인트에서 분기할 새 작업을 입력하세요.')
      return
    }
  }
}

import {
  isPaid,
  e,
  icon,
  button,
  ib,
  compact,
  roleName,
  providerName,
  tabLabels,
  opt,
  fold,
  json,
  kv,
  pathInfo,
  badge,
  size,
  count,
  stamp,
  clock,
  label,
  empty,
  tasks,
} from './ui.js'
import { can, activeCandidate, checkInfo } from './views.js'
import { nodeContext, sessionHistory } from './context-timeline.js'
import { pointPanel } from './session-points.js'
import { localScope } from './launch.js'
import { roleAttempts, attemptRows } from './attempts.js'

import { parseDiff } from './candidate-gate.js'
export function diff(text, editable = false, comments = [], scope) {
  if (!text) return empty('file', '표시할 변경 내용이 없습니다.')
  const files = parseDiff(text)
  if (!files.length) return `<pre>${e(text)}</pre>`
  const renderLine = (file, row) => {
    if (!row.mark) return `<div class="hunk">${e(row.text)}</div>`
    const side = row.mark === '-' ? 'old' : 'new'
    const path = file[side],
      line = row[side]
    const notes = comments.filter((c) => !c.stale && row[c.side]===c.line && file[c.side]===c.path)
    const candidate = scope?.candidate
    const anchor = candidate ? ` data-candidate="${e(candidate.id)}" data-attempt="${e(candidate.attemptId)}"` : ''
    const content = `<span class="num">${row.old ?? ''}</span><span class="num">${row.new ?? ''}</span><span class="mark">${e(row.mark)}</span><code>${e(row.text)}</code>`
    const css = 'delta ' + (row.mark === '+' ? 'added' : row.mark === '-' ? 'removed' : 'same')
    const rendered =
      editable && path && line
        ? `<button type="button" class="${css}" data-act="comment" data-line="${line}" data-side="${side}" data-path="${e(path)}"${anchor} title="${line}번 줄에 메모 추가">${content}<span class="sr">줄 메모 작성</span></button>`
        : `<div class="${css}">${content}</div>`
    return rendered + notes.map(c => {
      const status = c.resolvedAt?'해결됨':'미해결'
      const controls=scope?.manage&&c.id?button('comment-status',c.resolvedAt?'다시 열기':'해결','', 'tiny',
        `data-note="${e(c.id)}" data-resolve="${c.resolvedAt?'no':'yes'}"`):''
      return `<p class="line-note">${icon('chat',14)} <b>${e(roleName(c.role))}</b> · ${status} ${controls}<br>${e(c.text)}</p>`
    }).join('')
  }
  const name = f => f.new || f.old || f.header
  const chosen = scope?.path && files.find(f => name(f) === scope.path)
  const select = scope && files.length>1
    ? `<label>변경 파일<select id="diff-file" data-scope="${e(scope.id)}">
        ${opt('','전체 파일 · '+files.length, chosen ? name(chosen) : '')}
        ${files.map((f,i)=>opt(name(f),String(i+1)+'. '+name(f),chosen && name(chosen))).join('')}
      </select></label>` : ''
  return select+`<div class="diff">${(chosen?[chosen]:files).map((f) => `<details open><summary>${e(name(f))}</summary><div class="code">${f.lines.map((l) => renderLine(f, l)).join('')}</div></details>`).join('')}</div>`
}
function diffSource(s,r,x,data,c) {
  const rolePatch = x.patch || (!r.team ? data.patch : undefined)
  const gitMode=['staged','unstaged','all'].includes(s.diffMode)
  const options = [
    ['role', '담당 변경', rolePatch, x.patchHash ?? x.targetHash ?? (!r.team ? r.patchHash : undefined), x.attemptId],
    ['candidate', '통합 후보', c?.patch, c?.patchHash, c?.attemptId],
    ['collected', '선택 결과', r.team ? data.patch : null, r.patchHash, r.attemptId],
    ['final', '최종본', data.final?.patch, data.final?.finalHash, r.attemptId],
  ].filter(v=>v[2] || v[0]===s.diffMode)
  options.push(['run','이번 실행',data.patch,r.patchHash,r.attemptId],['staged','스테이징'],['unstaged','미스테이징'],['all','전체'])
  const picked = options.find((o) => o[0] === s.diffMode) ?? options[0]
  if (gitMode && data.git?.mode===s.diffMode) {
    picked[2]=data.git.patch
    picked[3]=data.git.patchHash
    picked[4]=r.attemptId
  }
  const id=[r.id,s.role,picked[0],picked[4],picked[3]||r.stateVersion].join('/')
  return {picked,options,gitMode,scope:{id,path:s.diffFiles?.get(id)}}
}
function changeTab(s, r, x, data, c) {
  let body = ''
  const {picked,options,gitMode,scope}=diffSource(s,r,x,data,c)
  const combined=picked[0]==='candidate'&&!!c
  const comments=(r.team?.comments??[]).filter(n=>combined?n.candidate?.id===c.id:n.role===s.role)
  const current=comments.filter(n=>{
    const author=r.team.roles?.[n.role]
    if(n.stale||author?.attemptId!==n.attemptId||author?.patchHash!==n.patchHash)return false
    return !n.candidate||r.team.candidates.some(candidate=>candidate.id===n.candidate.id&&
      candidate.attemptId===n.candidate.attemptId&&candidate.patchHash===n.candidate.patchHash)
  })
  const historic = comments.filter(n => !current.includes(n))
  const canvasEdit=can(r,'canvas_comment')&&(combined||(['code','test'].includes(x.nodeRole)&&x.state==='completed'))
  const editable = !s.historyAttempt&&!s.freeze&&!r.collected&&
    (combined?!!c.patchHash&&['passed','failed'].includes(c.state):picked[0]==='role')&&
    (can(r, 'comment')||canvasEdit)
  scope.candidate=combined?c:undefined
  scope.manage=editable||(!s.historyAttempt&&!s.freeze&&r.state==='superseded'&&!r.receiptId&&!r.collected)
  const cross = data.final
  if (options.length > 1)
    body += `<div class="segments wrap">${options.map(([k, t]) => button('diff-mode', t, '', k === picked[0] ? 'chosen' : '', `data-key="${k}" aria-pressed="${k === picked[0]}"`)).join('')}</div>`
  if (r.watchedChanges || cross?.oursDiffersFromBase)
    body += '<p class="ask">원본의 선행 변경이 있습니다. 최종본을 검토하세요.</p>'
  if (picked?.[0] === 'final' && cross)
    body += `<p>승인 세대 ${e(cross.generation)} · 만료 ${stamp(cross.expiresAt)}</p>${cross.staleReason ? badge(cross.staleReason) : ''}${checkInfo(cross.check)}`
  if (editable) {
    const open=current.filter(n=>!n.resolvedAt)
    const authors=combined?[...new Set(open.map(n=>n.role))]:[s.role]
    const hint=combined?'줄을 선택해 해당 변경의 작성자에게 메모하세요.':'줄을 선택해 '+roleName(s.role)+'에 메모하세요.'
    const actions=canvasEdit?button('corrections','메모와 리뷰로 수정 요청','refresh','tiny'):
      authors.map(id=>button('retry',roleName(id)+' 수정 요청','refresh','tiny',`data-role="${e(id)}"`)).join('')
    body += `<div class="row wrap"><span class="note">${e(hint)} · 미해결 ${open.length}건</span>${actions}</div>`
  }
  if(gitMode)body+=`<p class="note">선택 파일의 현재 Git 상태 · 읽기 전용 · 다시 누르면 갱신</p>`
  if(gitMode && data.git?.mode!==s.diffMode)body+=`<p class="note">${e(data.gitError || '변경을 확인하는 중입니다.')}</p>`
  else if (picked?.[2])
    body += `<div class="actions">${button('unchanged', s.collapse ? '그대로인 줄 펼치기' : '그대로인 줄 접기', '', 'tiny')}${button('gray', s.gray ? '색상 차이' : '회색조', '', 'tiny')}</div><div class="${s.collapse ? 'collapse' : ''}">${diff(picked[2], editable, combined||picked[0] === 'role' ? current : [],scope)}</div>`
  else body += empty('code', '수집된 코드 변경이 없습니다.')
  if (historic.length)
    body += fold(
      '이전 버전 메모 ' + historic.length,
      historic.map(n=>`<p>${e(n.path)} #${e(n.line)} · ${e(roleName(n.role))} · ${compact(n.attemptId)}<br>${e(n.text)}</p>`).join(''),
    )
  if (x.findings?.length) body += fold('검토 의견', json(x.findings), true)
  return body
}
function attemptPicker(s,r) {
  const attempts=roleAttempts(r,s.role)
  if(attempts.length<2||r.collected||r.sessionState==='deleted')return ''
  return '<div class="attempt-picker"><select id="log-attempt" aria-label="실행 회차">'+
    attempts.map((role,i)=>opt(i===attempts.length-1?'':role.attemptId,
      '#'+(i+1)+' · '+(i===attempts.length-1?'현재':'이전')+' · '+role.state+' · '+role.attemptId.slice(0,8),s.historyAttempt||'')).join('')+
    '</select>'+(s.historyAttempt?button('present-attempt','현재 회차','play','tiny'):'')+'</div>'
}
function logsTab(s, r, x, data, c) {
  const history=!!s.historyAttempt
  const events = r.team ? attemptRows(r,x,data.events,data.transfers) : data.events || []
  const common=r.team?data.events?.filter(row=>!row.roleUpdates?.length):[]
  return `<div class="row">${badge(s.freeze ? 'paused' : x.state)}${button('freeze', s.freeze ? '표시 재개' : '표시 일시정지', s.freeze ? 'play' : 'pause', 'tiny')}</div>
 ${s.freeze?'<p class="ask">로그 표시 정지 · 실제 실행은 계속됩니다.</p>':''}
 ${kv('단계', r.team?x.state:x.state + ' · ' + r.phase)}${kv('연결', providerName(x))}
 ${r.team?kv('역할 시도',x.attemptId,true):''}
 ${x.attemptUsage?kv('회차 사용량','전송 '+x.attemptUsage.sent+' · 입력 '+count(x.attemptUsage.input_tokens)+' · 출력 '+count(x.attemptUsage.output_tokens)+' · 미보고 '+x.attemptUsage.unknown):''}
 ${x.sourceAttempt?kv('재사용한 시도',x.sourceAttempt,true):''}
 ${x.summary?fold('응답 요약','<p>'+e(x.summary)+'</p>',history):''}
 ${history&&x.patch?fold('이 회차의 변경',diff(x.patch,false,[])):''}
 ${kv('요청 키', r.requestKey, true)}
 ${x.elapsedMs !== undefined ? kv('역할 수행', ((x.elapsedMs - (x.queueMs || 0)) / 1000).toFixed(1) + '초') : ''}
 ${x.queueMs ? kv('호출 전 대기', (x.queueMs / 1000).toFixed(1) + '초') : ''}
 ${r.team&&!history ? kv('팀 권한 결정 대기', (r.team.waitMs / 1000).toFixed(1) + '초') : ''}
 ${x.reason ? `<p class="bad">${e(x.reason)}</p>` : ''}
 ${history?'':checkInfo(c?.check ?? r.check)}
 <div class="row wrap">${button('project-costs','폴더 및 실행 비용','timer','tiny')}
 ${r.team?button('live-role',history||s.freeze?'현재 회차의 CLI로 복귀':'참여 CLI와 질문','terminal','tiny'):''}</div>
 <h3>${r.team?'선택한 역할과 회차':'실행 타임라인'}</h3>
 <ol class="logs">${events.map((ev) => `<li><time>${stamp(ev.at)}</time><span>${r.team?e([ev.kind,ev.route,ev.text,ev.files?.join(' · ')].filter(Boolean).join(' · ')):label(ev.phase)}</span></li>`).join('')}</ol>
 ${!events.length?'<p class="note">이 회차에 연결된 최근 기록이 없습니다.</p>':''}
 ${fold('기록된 이벤트 원문', json(events))}
 ${common?.length&&!history?fold('실행 공통 및 회차 미지정 기록',json(common)):''}`
}
function worktreeHistory(s,run){
  const groups=[[],[]]
  for(const r of s.runs||[]){
    if(r.input.dir!==run.input.dir||!r.workspace||!Number.isFinite(r.workspace.prepareMs)) continue
    const item=r.workspace
    groups[Number(!!item.privateWorktree)].push(item)
  }
  const rows=groups.map((entries,i)=>{
    const label=i?'비공개 worktree':'독립 사본'
    if(!entries.length)return `<p>${label} · 준비 기록 없음</p>`
    const average=f=>Math.round(entries.reduce((s,x)=>s+f(x),0)/entries.length)
    return `<p>${label} · ${entries.length}건 · 평균 ${average(x=>x.prepareMs)}ms · 선택 파일 평균 ${size(average(x=>x.bytes||0))}
     ${i?' · 미러 평균 '+size(average(x=>x.privateWorktree.mirrorBytes)):''}</p>`
  })
  return fold('작업본 유형별 준비 기록',rows.join('')+'<small>최근 불러온 같은 폴더의 자료입니다. 선택 파일·커밋·캐시 상태는 실행별로 다를 수 있습니다. 원본 Git 객체는 공유하지 않습니다.</small>')
}
function folderTab(s, r, x, data, c) {
  const ws = data.context?.workspace || {}
  return `<h3>이 PC의 작업 위치</h3>
 ${(s.editNotices?.rows??[]).map(n=>`<section class="note" role="status"><strong>${n.uncertain?'이전 편집 사본 확인 필요':'제출 후 별도 변경 발견'}</strong><p>${e(n.runId)} · ${e(n.role)} · ${e(n.changed.join(', '))}</p>${n.folder?pathInfo('보호된 편집 사본',n.folder):''}<p>이전 후보에는 반영되지 않습니다. 추가 작업은 별도 요청으로 진행하세요.</p></section>`).join('')}
 ${pathInfo('원본', r.input.dir)}
 ${button('origin-review','Git 기준 변경·격리 확인','history','tiny')}
 ${r.team&&!r.input.automation&&!r.input.localOnly&&Object.values(r.team.roles).some(role=>role.provider==='codex')?
     button('codex-links','Codex 역할 대화 관리','history','tiny'):''}
 ${!r.team&&r.state==='waiting_handoff'&&!r.input.localOnly&&!r.collected?`<div class="row wrap">
   ${button('desktop-code','편집 사본 · VS Code','code','tiny')}${button('desktop-shell','편집 사본 · 셸','terminal','tiny')}</div>`:
   r.team?button('live-role','역할별 CLI · 편집 사본 열기','terminal','tiny'):'<p class="note">직접 편집권을 인계받으면 편집기와 셸을 열 수 있습니다.</p>'}
 ${ws.handoff ? pathInfo('직접 편집 사본', ws.handoff) : ''}${ws.editLease ? kv('편집권 세대', ws.editLease.epoch + ' · ' + ws.editLease.status) : ''}
 ${pathInfo('시도', ws.attempt)}${pathInfo('역할 작업본', x.workspace)}${pathInfo('후보', c?.workspace || ws.candidate)}${pathInfo('제공자 폴더', x.cwd || ws.provider)}
 ${(Array.isArray(ws.slots) ? ws.slots : []).map((p, i) => pathInfo('검사 슬롯 ' + (i + 1), p)).join('')}
 ${kv('브랜치', r.workspace?.branch || ws.branch || '브랜치 없음')}${kv('기준', r.input.base + ' · ' + r.input.expectedHash, true)}
 ${kv('보호 사유', ws.protected || r.receiptState || r.state)}
 ${kv('소유자', r.receiptId || r.attemptId, true)}
 ${kv('선택 용량', size(r.workspace?.bytes ?? ws.bytes))}
 ${worktreeHistory(s,r)}
 ${['ollama','lmstudio'].includes(x.provider)?button('memory-status','로컬 RAM·VRAM 예약 현황','history','tiny'):''}
 ${r.workspace&&!r.input.automation&&!r.input.localInference&&!r.collected?button('warm-copies','다음 실행 사본 준비','folder','tiny'):''}
 ${r.workspace?.privateWorktree?.borrowedBytes!=null ? kv('원본에서 읽기 전용으로 재사용한 Git 객체',size(r.workspace.privateWorktree.borrowedBytes)) : ''}
 ${kv('캐시', r.workspace?.cache)}${kv('준비 소요', r.workspace?.prepareMs != null ? r.workspace.prepareMs + ' ms' : undefined)}
 ${r.workspace?.privateWorktree ? kv('비공개 worktree 해제 완료', r.workspace.privateWorktree.preparationMs + ' ms · Git 자료 ' + size(r.workspace.privateWorktree.mirrorBytes) + ' · 기준 파일 ' + size(r.workspace.privateWorktree.checkoutBytes)) : ''}
 ${fold('허용한 파일', json({ files: r.input.files, tests: r.input.tests, create: r.input.create, remove: r.input.remove, moves: r.input.moves }), true)}`
}
function localHistory(ctx,key) {
  const turns=(ctx.localTurns||[]).filter(t=>t.role===key)
  if(!turns.length)return localScope(ctx.context?.localView)
  return '<h3>로컬 모델 호출 이력</h3>'+turns.map(({at,view,usage,fragment,tool,attempt,edits},i)=>{
    const kind=fragment?'출력 중단':usage?'응답 수신':'요청 준비 · 수신 미확인'
    const result=tool?.kind==='inspect'?JSON.stringify(tool.results,null,2):tool?.kind==='check'?
      `중간 검사 · 통과 ${tool.passed} · 실패 ${tool.failed} · 생략 ${tool.skipped}`:tool?.requests?.join('\n')
    return `<details ${i===turns.length-1||fragment?'open':''}>
      <summary>${i+1} · ${kind} · ${e(stamp(at))} · ${e(attempt.slice(0,8))}</summary>
      ${localScope(view)}
      ${view.files.some(f=>f.ranges.length)?fold('자료 참조와 줄 선택',view.files.map((f,j)=>
        f.ranges.length?'<article class="card plain">'+kv(f.path,f.hash,true)+f.ranges.map((w,k)=>
          '<div class="row"><span>L'+w.from+'–L'+w.to+'</span>'+
          (key==='single'&&ctx.delivery==='completed'&&ctx.memory?.head===ctx.runId?
            button('read-ref','같은 줄 다시 첨부','file','tiny','data-index="'+i+'" data-file="'+j+'" data-window="'+k+'"'):'')+
          '</div>').join('')+'</article>':'').join('')):''}
      ${usage?kv('보고된 토큰',usage.input_tokens+' 입력 · '+usage.output_tokens+' 출력'):''}
      ${edits?.paths?.length?kv('형식과 범위를 통과한 편집 순서',edits.paths.join(' → ')):''}
      ${edits?.rejected?.length?fold('일부 편집 보류 · 나머지 파일은 초안에 유지',json(edits.rejected),true):''}
      ${turns[i].chain?.length?fold('도구 요청 순서와 의존 결과',json(turns[i].chain),true):''}
      ${edits?.reason?`<p class="bad">${edits.failedAt?e(edits.failedAt)+'번째 편집':'후보 구성'} 실패 · ${e(edits.reason)} · 전체 편집과 후속 검사 보류</p>`:''}
      ${result?`<pre>${e(result)}</pre>`:''}
      ${tool?.failures?.length?fold('로컬 모델용으로 선별한 실패 정보',json({ref:tool.ref,failures:tool.failures})):''}
      ${fragment?`<p class="ask">미완성 응답 · ${e(fragment.reason)} · 본문 ${e(fragment.bytes)} B · ${e(fragment.hash.slice(0,12))}</p>
        <p class="note">적용하거나 재전송하지 않습니다. 마지막 작업 구간을 확인한 뒤 새 요청에 필요한 줄을 지정하세요.</p>
        ${key==='single'&&ctx.delivery==='completed'&&ctx.memory?.head===ctx.runId&&view.files.some(f=>f.ranges.length)?
          button('line-read','마지막 입력에서 줄 선택','file','tiny','data-index="'+i+'"'):''}
        ${fragment.excerpt?fold(fragment.clipped?'첫 부분과 중단 위치 보기':'중단된 출력 보기','<pre>'+e(fragment.excerpt)+'</pre>'):
           '<p>본문을 안전하게 분리할 수 없거나 민감한 내용이 감지되어 발췌를 생략했습니다.</p>'}`:''}
      </details>`
  }).join('')
}
function checkReferences(ctx,r,canContinue){
  const reports=ctx.toolReports??[]
  if(!reports.length)return ''
  const attach=canContinue&&!r.team&&ctx.memory?.head===r.id&&ctx.delivery==='completed'
  return '<h3>검사 근거와 실패 구간</h3>'+reports.slice().reverse().map(report=>{
    const {stage,role,ref,counts,sections}=report
    const label=(stage==='base'?'기준본':stage==='candidate'?'후보':stage.startsWith('final.')?'최종 검사':'중간 검사')+
      (report.instructionVersion==null?'':' · 지시 v'+report.instructionVersion+
        (r.supersededBy||report.instructionVersion<(r.team?.instructionVersion??0)?' · 이전 결과':''))
    return '<details><summary>'+e(role)+' · '+label+' · 실패 '+counts.failed+' · '+e(size(report.bytes))+' · '+e(ref.slice(0,12))+'</summary>'+
      kv('기록 시각',stamp(report.at))+kv('참조',ref,true)+kv('검사 입력 지문',report.suite,true)+
      kv('통과 / 실패 / 생략',[counts.passed,counts.failed,counts.skipped].join(' / '))+
      kv('처음과 끝',report.first+' → '+report.last)+
      (sections.length?'<p class="note">원문과 기댓값을 제외한 실패 위치와 분류입니다. 위치는 해당 검사 당시의 파일을 기준으로 합니다.</p>'+
      sections.map(f=>'<div class="card plain">'+kv('결과 '+f.row+'번',[f.category,f.operator,f.types,f.at].filter(Boolean).join(' · '))+
        kv('항목과 원인 지문',f.idHash+' / '+f.causeHash)+
        (attach?button('report-section','실패 요약을 지시에 추가','file','tiny','data-ref="'+e(ref)+'" data-row="'+f.row+'"'):'')+'</div>').join(''):'')+
      (counts.failed>sections.length?'<p>앞 '+sections.length+'개 실패를 표시합니다.</p>':'')+'</details>'
  }).join('')
}
function contextTab(s, r, x, data) {
  const ctx = data.context ?? {},
    mem = ctx.memory
  const ctxPlan = ctx.context
  const digest = ctxPlan?.history?.digest
  const failure = ctx.checkpoints?.find((p) => p.failure)
  const usage = x.attemptUsage??x.usage
  const session = !!(
    r.hostSessionId &&
    mem &&
    (!mem.status || mem.status==='open') &&
    !isPaid(r.route?.provider) &&
    r.route?.provider !== 'manual'
  )
  return `${nodeContext(r, s.role, ctx)}${sessionHistory(s, r, ctx)}
 <h3>전달 범위</h3>
 ${(r.hostPlans || []).map(p=>fold('호스트 기본 계획 v'+p.version+' · '+p.source+
   (x.hostPlanHash===p.fingerprint?' · 이 시도에 전달':''),json(p))).join('')}
 ${kv('역할', roleName(x.id || 'single'))}${kv('수신자', providerName(x))}
 ${localHistory(ctx,r.team?(x.id||s.role):'single')}
 ${checkReferences(ctx,r,session)}
 ${ctxPlan ? kv('남은 호스트 입력', size(Math.max(0, ctxPlan.limit - ctxPlan.bytes))) : ''}
 ${kv('세션', r.hostSessionId || x.sessionId || r.sessionId, true)}
 ${session ? kv('이어가기', mem.restriction?'이전 자료 재사용 제한':r.input.nativeCodex?'Codex에 저장한 스레드 재개 · 이전 전송 내용 포함':'DayDream에서 허용된 자료로 새 턴 구성') : ''}
 ${session && ctx.providerSessionId ? kv('CLI 실행 기록', ctx.providerSessionId, true) : ''}
 ${digest ? kv('이전 대화 ' + digest.refs.length + '건', size(digest.sourceBytes) + ' → ' + size(digest.bytes)) + fold('요약 출처와 용량', json(digest)) : ''}
 ${ctxPlan?.history?.omitted ? kv('입력 한도로 생략', ctxPlan.history.omitted + '건') : ''}
 ${failure ? kv('실패 위치', [failure.failure.phase, failure.failure.reason].filter(Boolean).join(' · ')) : ''}
 ${session && mem.queue?.length ? `<h3>다음 턴 대기열 · ${mem.queue.length} / 8</h3>${mem.queue.map((p) => `<div class="card plain"><p>${p.sequence} · ${e(p.preview)}</p>${mem.head === r.id ? button('withdraw-turn', '예약 취소', '', 'tiny', `data-id="${e(p.key)}"`) : ''}</div>`).join('')}` : ''}
 ${kv('부모', r.parentId, true)}
 ${kv('입력', count(usage?.input_tokens))}${kv('출력', count(usage?.output_tokens))}${kv('캐시', count(usage?.cached_input_tokens))}
 ${ctxPlan?.bytes && !mem ? kv('호스트 입력', size(ctxPlan.bytes) + ' / ' + size(ctxPlan.limit)) : ''}
 ${r.team ? kv('남은 호출', Math.max(0, r.team.maxCalls - r.team.calls)) : ''}
 ${fold('입력 파일', json(x.files || ctxPlan?.files || r.input.files), true)}
 ${!r.team ? fold('검사 전용', json(r.input.tests)) : ''}
 ${
   session && mem.head!==r.id
     ? '<h3>세션 기억</h3><p>기억 관리와 자료 제외는 최신 턴의 전달 범위를 기준으로 합니다.</p>'+button('open-context','최신 턴 열기','link','tiny',`data-id="${e(mem.head)}"`)
     : session
     ? `<h3>세션 기억</h3>${r.input.nativeCodex?'<p>기억을 비우면 이 대화의 재개가 차단됩니다. 기존 Codex 기록은 남습니다.</p>':''}${mem.pins.map((p) => `<div class="card plain"><p>${e(p.text)}</p>${p.expired ? '만료됨' : p.expiresAt ? '만료 ' + stamp(p.expiresAt) : ''}${button('forget', '잊기', '', 'tiny', `data-id="${e(p.id)}"`)}</div>`).join('')}
 <div class="actions">${r.input.nativeCodex?'':button('pin', '규칙 고정', 'plus', 'tiny')+button('exclude', '자료 제외', '', 'tiny')}${button('reset', '기억 비우기', '', 'tiny')}</div>
 ${mem.excluded?.length ? kv('제외', mem.excluded.join(', ')) : ''}`
     : ''
 }
 ${!mem?.status || mem.status==='open' ? pointPanel(r,ctx) : ''}
 ${(!mem?.status||mem.status==='open') && !mem?.restriction && !(mem?.sanitizedAt && r.turn<mem.sanitizedAt) && r.checkpointId && r.hostSessionId && r.delivery !== 'unknown' && (r.patchHash || r.state === 'failed') ? button('fork', r.patchHash ? '체크포인트에서 분기' : '실패 직전 자료로 분기', 'branch', 'tiny') : ''}
 ${fold('저장된 근거', json(ctx))}`
}
function skillEvidence(skill, delivery) {
  const state = skill?.delivery ?? delivery
  return (
    (skill
      ? kv('출처', skill.source) +
        kv('버전', skill.version ?? '미확인') +
        kv('호환성', skill.compatibility ?? '미확인')
      : '') +
    kv(
      '전달',
      {
        reused: '이전 결과 재사용 · 새 호출 없음',
        completed: '응답 수신',
        dispatching: '전송 중',
        queued: '대기',
        blocked: '차단',
        accepted: '접수됨',
        cancelled: '취소',
      }[state] ?? '미확인',
    )
  )
}
function skillTab(s, r, x, data) {
  const role = data.context?.team?.roles?.[s.role]
  const selected = role?.resources?.skills || data.context?.skills || []
  return `<h3>${e(roleName(s.role))} · 선택 스킬</h3>
 ${
   (x.skills || []).length
     ? x.skills
         .map(
           (id) =>
             `<div class="card"><b>${e(id)}</b>${skillEvidence(
               selected.find((o) => o.id === id || o.name === id),
               role?.delivery,
             )}${kv('호출', '미확인')}</div>`,
         )
         .join('')
     : empty('layers', '선택한 스킬이 없습니다.')
 }
 ${x.resourceHash ? kv('선택 지문', x.resourceHash, true) : ''}
 ${selected.length ? fold('전달 근거', json(selected)) : ''}
 ${button('scan', '설치 스킬과 호환성 확인', 'search', 'wide')}
 <p class="note muted">현재 파일 기준의 설치 정보는 실행 시도에 고정된 버전과 다를 수 있습니다.</p>`
}
function hookTab(s, r, x, data) {
  const h = data.hooks || {}
  const one=roleAttempts(r,s.role).length<=1
  const events = (h.events || r.hookEvents || []).filter((y) => !y.nodeId || (y.nodeId === s.role &&
    (y.attemptId?y.attemptId===x.attemptId:one)))
  return `<div class="row"><h3>호스트 훅</h3>${button('refresh-detail', '지문 새로고침', 'refresh', 'tiny')}</div>${r.team&&h.trust?.key ? kv('팀 승인 지문',h.trust.key,true)+kv('동일 조건 자동 허용',h.trust.trusted?'허용':'꺼짐') : ''}
 ${(h.selected || [])
   .filter((y) => !y.nodeId || y.nodeId === s.role)
   .map(
     (y) =>
        `<div class="card"><b>${e(y.name)}</b>${y.nodeId ? kv('노드', y.nodeId) : ''}${kv('출처', y.source)}${kv('지문', y.fingerprint, true)}${y.changed ? '<p class="bad">설정이 바뀌었습니다.</p>'+(y.original?fold('이전 명령과 스크립트',json(y.original),true):'') : ''}${fold('현재 정의와 권한', json(y.definition))}</div>`,
   )
   .join('')}
 ${events.length ? fold('실제 호출 기록', json(events), true) : empty('link', '확인된 호출이 없습니다.')}
 ${can(r, 'hook_decision') ? button('hooks', '승인 검토', 'shield', 'primary') : ''}
 ${h.trust?.trusted ? button('revoke', '저장한 승인 회수', '', 'danger') : ''}
 ${h.configured?.length ? fold('구성 감지 · 실제 호출 미확인', json(h.configured), true) : ''}
 ${h.warnings?.length ? fold('확인 필요', json(h.warnings)) : ''}
 ${button('scan', '현재 훅과 출처 확인', 'search', 'wide')}`
}
// Only show evidence bound to the selected attempt. A role name on its own
// cannot identify a patch, candidate check, prompt or tool call after a retry.
function linkedCandidates(r,x) {
  return [...(r.team.rounds??[]),...r.team.candidates].filter(c=>c.authors?.some(a=>
    a.id===x.id&&a.attemptId===x.attemptId&&a.patchHash===x.patchHash))
}
const unavailable=what=>'<p class="note">'+e(what)+' · 이 회차에 연결된 기록 미보관</p>'
function compareAttempts(r,x,open=false){
  const now=r.team.roles[x.id]
  const time=a=>a.elapsedMs==null?undefined:(a.elapsedMs/1000).toFixed(1)+'초'
  const paths=a=>a.files?.join(', ')
  const resources=(a,k)=>a[k]?.join(', ')||'선택 없음'
  const tokens=a=>a.attemptUsage??a.usage
  const rows=[
    ['상태',a=>a.verdict||a.state],['모델',providerName],['소요 시간',time],
    ['전송',a=>a.attemptUsage?.sent],['입력 토큰',a=>tokens(a)?.input_tokens],['출력 토큰',a=>tokens(a)?.output_tokens],
    ['작업본',a=>a.workspace],['입력 파일',paths],['스킬',a=>resources(a,'skills')],['훅',a=>resources(a,'hooks')],
    ['입력 지문',a=>a.inputHash],['변경 지문',a=>a.patchHash||a.targetHash],['설정 지문',a=>a.resourceHash],
  ]
  const cells=rows.map(([name,get])=>{
    const left=get(x),right=get(now)
    const changed=left!=null&&right!=null&&left!==right
    return '<tr><th scope="row">'+e(name)+(changed?'<small class="ask"> 변경</small>':'')+'</th><td>'+e(left??'—')+'</td><td>'+e(right??'—')+'</td></tr>'
  }).join('')
  return fold('현재 회차와 비교','<table class="attempt-comparison"><thead><tr><th>항목</th><th scope="col">이전 · '+compact(x.attemptId)+
    '</th><th scope="col">현재 · '+compact(now.attemptId)+'</th></tr></thead><tbody>'+cells+'</tbody></table>'+
    (now.patch?fold('현재 회차의 변경 · 읽기 전용',diff(now.patch)):'')+'<p class="note">— 표시는 미보관 또는 미보고 항목입니다.</p>',open)
}
export function historyFocus(s){
  const run=s.run
  const x=roleAttempts(run,s.role).find(a=>a.attemptId===s.historyAttempt)
  return '<header class="bar focus-bar"><div class="inline"><span class="small-menu">'+ib('list','실행 목록','list')+'</span>'+
    '<h1>이전 회차 · 읽기 전용</h1></div>'+ib('pane','상세 정보 열기 또는 닫기','panel')+'</header>'+
    '<div class="scroll thread" data-scroll="history/'+e(run.id)+'/'+e(s.historyAttempt)+'"><div class="page">'+
    '<div class="row wrap"><h2>'+e(roleName(s.role))+'</h2>'+button('present-attempt','현재 회차로 복귀','play','primary tiny')+'</div>'+
    '<p>현재 실행은 계속됩니다. 입력과 승인은 현재 회차에서 진행하세요.</p>'+
    '<div class="actions">'+button('studio',run.input.graph?'캔버스 · CLI 분할':'참여 CLI','terminal','tiny')+
    tabLabels.map((name,i)=>button('tab',name,'',s.tab===i?'tiny chosen':'tiny','data-tab="'+i+'"')).join('')+'</div>'+
    (x?kv('시도',x.attemptId,true)+kv('연결',providerName(x))+
      (x.summary?'<p class="dd-context-text">'+e(x.summary)+'</p>':'')+compareAttempts(run,x,true):unavailable('회차'))+'</div></div>'
}
function historyTab(s,r,x,data){
  const links=linkedCandidates(r,x)
  const ctx=data.context??{}
  const resources=ctx.team?.roles?.[x.id]?.resources
  const proof=x.resourceHash&&resources?.fingerprint===x.resourceHash?resources:undefined
  const matched=links.map(c=>kv('후보',c.id+' · '+c.attemptId,true)).join('')
  if(s.tab===0){
    const notes=(r.team.comments??[]).filter(n=>n.role===x.id&&n.attemptId===x.attemptId&&n.patchHash===x.patchHash)
    const id=[r.id,x.id,'history',x.attemptId,x.patchHash].join('/')
    return (x.patch?diff(x.patch,false,[],{id,path:s.diffFiles?.get(id)}):unavailable('담당 변경'))+
      (notes.length?fold('이전 줄 메모 · '+notes.length,notes.map(n=>'<p>'+e(n.path)+' #'+e(n.line)+' · '+e(n.text)+'</p>').join('')):'')+
      (x.findings?.length?fold('검토 의견',json(x.findings),true):'')+
      (links.length?links.map(c=>fold('연결된 후보 · '+c.id,kv('후보 시도',c.attemptId,true)+kv('지문',c.patchHash,true)+
        checkInfo(c.check)+(c.patch?fold('통합 변경',diff(c.patch)):''),true)).join(''):unavailable('후보와 검사'))
  }
  if(s.tab===1)return logsTab(s,r,x,data)
  if(s.tab===2)return '<p class="note">실행 당시의 경로입니다. 정리된 사본은 남아 있지 않을 수 있습니다.</p>'+
    pathInfo('원본',r.input.dir)+kv('기준',r.input.base+' · '+r.input.expectedHash,true)+
    (pathInfo('역할 작업본',x.workspace)||unavailable('역할 작업본'))+
    (pathInfo('제공자 폴더',x.cwd)||unavailable('제공자 폴더'))+
    links.map(c=>pathInfo('후보 · '+c.id,c.workspace)).join('')+
    fold('파일과 지정 범위',json({files:x.files,readPaths:x.readPaths,sendPaths:x.sendPaths,writePaths:x.writePaths}),true)
  if(s.tab===3){
    const localTurns=(ctx.localTurns??[]).filter(t=>t.role===x.id&&t.attempt===x.attemptId)
    const toolReports=(ctx.toolReports??[]).filter(t=>(t.role===x.id&&t.roleAttempt===x.attemptId)||
      links.some(c=>c.id===t.role&&c.attemptId===t.candidateAttempt))
    const plan=(r.hostPlans??[]).find(p=>p.fingerprint===x.hostPlanHash)
    const transfers=attemptRows(r,x,[],data.transfers).filter(t=>t.route)
    return kv('수신자',providerName(x))+kv('입력 지문',x.inputHash,true)+kv('세션',x.sessionId,true)+
      (plan?fold('이 회차의 기본 계획',json(plan)):'')+
      (x.context?fold('공유된 맥락','<p class="dd-context-text">'+e(x.context)+'</p>'):'')+
      (x.memories?.length?fold('연결한 기억',json(x.memories.map(m=>({id:m.id,source:m.source,expiresAt:m.expiresAt})))):'')+
      (x.referenceDelivery?.attempt===x.attemptId?fold('참조 자료',json(x.referenceDelivery.sources)):'')+
      fold('입력 파일',json(x.files),true)+
      (transfers.length?fold('연결된 전달 내역',json(transfers),true):unavailable('전달 내역'))+matched+
      (localTurns.length?localHistory({localTurns},x.id):'')+
      (toolReports.length?checkReferences({toolReports},r,false):unavailable('상세 검사 기록'))
  }
  if(s.tab===4){
    const delivery=x.sourceAttempt?'reused':['completed','question'].includes(x.state)?'completed':x.sessionId?'accepted':'unconfirmed'
    return kv('선택 지문',x.resourceHash,true)+(x.skills?.length?x.skills.map(id=>{
      const item=proof?.skills?.find(o=>o.id===id||o.name===id)
      return '<article class="card"><b>'+e(id)+'</b>'+skillEvidence(item,delivery)+
        (item?kv('지문',item.fingerprint,true):unavailable('스킬 버전'))+kv('호출','미확인')+'</article>'
    }).join(''):empty('layers','선택한 스킬이 없습니다.'))
  }
  const events=(r.hookEvents??[]).filter(item=>item.nodeId===x.id&&item.attemptId===x.attemptId)
  return kv('선택 지문',x.resourceHash,true)+kv('선택한 훅',x.hooks?.join(', ')||'없음')+
    (proof?.hooks?.length?fold('당시 훅 정의와 지문',json(proof.hooks),true):x.hooks?.length?unavailable('훅 버전'):'')+
    (events.length?fold('이 회차의 호출 순서와 결과',json(events),true):unavailable('훅 호출'))
}
export function inspector(s) {
  const r = s.tab===1&&s.freeze&&s.frozenRun?.id===s.run.id?s.frozenRun:s.run,
    roles = tasks(r),
    key = s.role,
    historical = s.historyAttempt,
    x = historical?roleAttempts(r,key).find(a=>a.attemptId===historical):roles[key],
    c = historical&&x?linkedCandidates(r,x).at(-1):activeCandidate({...s,run:r})
  if (!x) return '<p class="note">선택한 회차를 찾을 수 없습니다.</p>'+button('live-role','현재 역할 보기','terminal','tiny')
  const data = s.detail
  const source = !historical&&s.tab===0 ? diffSource(s,r,x,data,c).picked : null
  const patchId = source ? source[3] : x.patchHash ?? x.targetHash ?? (!r.team ? r.patchHash : undefined)
  const id = source ? source[4] : x.attemptId
  const tabs = tabLabels
    .map(
      (t, n) =>
        `<button type="button" data-act="tab" id="tab-${n}" data-tab="${n}" role="tab" aria-selected="${n === s.tab}" aria-controls="detail" tabindex="${n === s.tab ? 0 : -1}">${t}</button>`,
    )
    .join('')
  const render = [changeTab, logsTab, folderTab, contextTab, skillTab, hookTab][s.tab]
  return `<header class="bar"><div role="tablist" class="tabs" aria-label="실행 상세">${tabs}</div>${ib('hide-pane', '상세 닫기', 'close')}</header>
 <div class="pane-id">
 <div class="row"><select id="role" aria-label="담당자 선택">${Object.entries(roles)
   .map(([k, v]) => opt(k, roleName(k) + ' · ' + providerName(k===key?x:v), key))
   .join('')}</select>${badge(x.verdict || x.state)}</div>
 ${attemptPicker(s,r)}
 <div class="idline">${historical?'<b class="ask">읽기 전용</b> · ':''}실행 <code>${compact(r.id)}</code> · ${c ? e(roleName(c.id)) + ' · ' : ''}시도 <code>${compact(id)||'—'}</code> · ${patchId?'지문':'기준'} <code>${compact(patchId || r.input.expectedHash)}</code></div></div>
 <div class="scroll pane-scroll" id="detail" role="tabpanel" aria-labelledby="tab-${s.tab}" data-scroll="${r.id}/${e(key)}/${s.tab}/${s.diffMode}/${e(id)}" tabindex="0">
 ${data.loading ? '<p class="muted">불러오는 중…</p>' : ''}${data.error ? `<p class="bad">${e(data.error)}</p>` : ''}
 ${historical?compareAttempts(r,x)+historyTab(s,r,x,data):render(s, r, x, data, c)}</div>`
}

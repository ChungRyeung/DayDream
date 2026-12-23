import {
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

function parseDiff(text) {
  const files = []
  let file, old, next
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = { header: line, lines: [] }
      files.push(file)
      old = next = undefined
      continue
    }
    if (!file) continue
    if (old === undefined && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      const side = line[0] === '-' ? 'old' : 'new'
      const path = line.slice(4).split('\t')[0]
      if (path !== '/dev/null') file[side] = path.slice(2)
      continue
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
    if (hunk) {
      old = Number(hunk[1])
      next = Number(hunk[2])
      file.lines.push({ text: line })
      continue
    }
    if (old == null || !['+', '-', ' '].includes(line[0])) {
      if (line) file.lines.push({ text: line })
      continue
    }
    const mark = line[0]
    const row = { text: line.slice(1), mark }
    if (mark !== '+') row.old = old++
    if (mark !== '-') row.new = next++
    file.lines.push(row)
  }
  return files
}
export function diff(text, editable = false, comments = []) {
  if (!text) return empty('file', '표시할 변경 내용이 없습니다.')
  const files = parseDiff(text)
  if (!files.length) return `<pre>${e(text)}</pre>`
  const renderLine = (file, row) => {
    if (!row.mark) return `<div class="hunk">${e(row.text)}</div>`
    const side = row.mark === '-' ? 'old' : 'new'
    const path = file[side],
      line = row[side]
    const notes = comments.filter((c) => !c.stale && c.side === side && c.line === line && c.path === path)
    const content = `<span class="num">${row.old ?? ''}</span><span class="num">${row.new ?? ''}</span><span class="mark">${e(row.mark)}</span><code>${e(row.text)}</code>`
    const css = 'delta ' + (row.mark === '+' ? 'added' : row.mark === '-' ? 'removed' : 'same')
    const rendered =
      editable && path && line
        ? `<button type="button" class="${css}" data-act="comment" data-line="${line}" data-side="${side}" data-path="${e(path)}" title="${line}번 줄에 메모 추가">${content}<span class="sr">줄 메모 작성</span></button>`
        : `<div class="${css}">${content}</div>`
    return rendered + notes.map((c) => `<p class="line-note">${icon('chat', 14)} ${e(c.text)}</p>`).join('')
  }
  return `<div class="diff">${files.map((f) => `<details open><summary>${e(f.new || f.old || f.header)}</summary><div class="code">${f.lines.map((l) => renderLine(f, l)).join('')}</div></details>`).join('')}</div>`
}
function changeTab(s, r, x, data, c) {
  let body = ''
  const rolePatch = x.patch || (!r.team ? data.patch : undefined)
  const options = [
    ['role', '담당 변경', rolePatch],
    ['candidate', '통합 후보', c?.patch],
    ['collected', '선택 결과', r.team ? data.patch : null],
    ['final', '최종본', data.final?.patch],
  ].filter((v) => v[2])
  const picked = options.find((o) => o[0] === s.diffMode) ?? options[0]
  const comments = (r.team?.comments || []).filter((c) => c.role === s.role)
  const current = comments.filter(
    (c) => c.patchHash === x.patchHash && c.attemptId === x.attemptId && !c.stale,
  )
  const historic = comments.filter((c) => !current.includes(c))
  const editable = picked?.[0] === 'role' && can(r, 'comment')
  const cross = data.final
  if (options.length > 1)
    body += `<div class="segments wrap">${options.map(([k, t]) => button('diff-mode', t, '', k === picked[0] ? 'chosen' : '', `data-key="${k}" aria-pressed="${k === picked[0]}"`)).join('')}</div>`
  if (r.watchedChanges || cross?.oursDiffersFromBase)
    body += '<p class="ask">원본의 선행 변경이 있습니다. 최종본을 검토하세요.</p>'
  if (picked?.[0] === 'final' && cross)
    body += `<p>승인 세대 ${e(cross.generation)} · 만료 ${stamp(cross.expiresAt)}</p>${cross.staleReason ? badge(cross.staleReason) : ''}${checkInfo(cross.check)}`
  if (editable)
    body += `<div class="row wrap"><span class="note">줄을 선택해 ${e(roleName(s.role))}에 메모하세요.</span>${button('retry', '메모 ' + current.length + '개로 재실행', 'refresh', 'tiny', `data-role="${e(s.role)}"`)}</div>`
  if (picked)
    body += `<div class="actions">${button('unchanged', s.collapse ? '그대로인 줄 펼치기' : '그대로인 줄 접기', '', 'tiny')}${button('gray', s.gray ? '색상 차이' : '회색조', '', 'tiny')}</div><div class="${s.collapse ? 'collapse' : ''}">${diff(picked[2], editable, picked[0] === 'role' ? current : [])}</div>`
  else body += empty('code', '수집된 코드 변경이 없습니다.')
  if (historic.length)
    body += fold(
      '이전 버전 메모 ' + historic.length,
      historic.map((c) => `<p>${e(c.path)} #${e(c.line)} · ${e(c.text)}</p>`).join(''),
    )
  if (x.findings?.length) body += fold('검토 의견', json(x.findings), true)
  return body
}
function logsTab(s, r, x, data, c) {
  const events = data.events || []
  return `<div class="row">${badge(s.freeze ? 'paused' : x.state)}${button('freeze', s.freeze ? '새 로그 보기' : '표시 일시정지', s.freeze ? 'play' : 'pause', 'tiny')}</div>
 ${kv('현재 단계', x.state + ' · ' + r.phase)}${kv('연결', providerName(x))}
 ${kv('요청 키', r.requestKey, true)}
 ${x.elapsedMs !== undefined ? kv('역할 수행', ((x.elapsedMs - (x.queueMs || 0)) / 1000).toFixed(1) + '초') : ''}
 ${x.queueMs ? kv('호출 전 대기', (x.queueMs / 1000).toFixed(1) + '초') : ''}
 ${r.team ? kv('권한 결정 대기', (r.team.waitMs / 1000).toFixed(1) + '초') : ''}
 ${x.reason ? `<p class="bad">${e(x.reason)}</p>` : ''}
 ${checkInfo(c?.check ?? r.check)}
 <h3>실행 타임라인</h3>
 <ol class="logs">${events.map((ev) => `<li><time>${stamp(ev.at)}</time><span>${label(ev.phase)}</span></li>`).join('')}</ol>
 ${fold('기록된 이벤트 원문', json(events))}
 ${r.team?.attempts?.length ? fold('시도별 기록', json(r.team.attempts.filter((a) => a.id === s.role).map(({ id, attemptId, state, provider, model, usage, reason, elapsedMs }) => ({ id, attemptId, state, provider, model, usage, reason, elapsedMs })))) : ''}`
}
function folderTab(s, r, x, data, c) {
  const ws = data.context?.workspace || {}
  return `<h3>이 PC의 작업 위치</h3>
 ${pathInfo('원본', r.input.dir)}
 ${ws.handoff ? pathInfo('직접 편집 사본', ws.handoff) : ''}${ws.editLease ? kv('편집권 세대', ws.editLease.epoch + ' · ' + ws.editLease.status) : ''}
 ${pathInfo('시도', ws.attempt)}${pathInfo('역할 작업본', x.workspace)}${pathInfo('후보', c?.workspace || ws.candidate)}${pathInfo('제공자 폴더', x.cwd || ws.provider)}
 ${(Array.isArray(ws.slots) ? ws.slots : []).map((p, i) => pathInfo('검사 슬롯 ' + (i + 1), p)).join('')}
 ${kv('브랜치', r.workspace?.branch || ws.branch || '브랜치 없음')}${kv('기준', r.input.base + ' · ' + r.input.expectedHash, true)}
 ${kv('보호 사유', ws.protected || r.receiptState || r.state)}
 ${kv('소유자', r.receiptId || r.attemptId, true)}
 ${kv('선택 용량', size(r.workspace?.bytes ?? ws.bytes))}
 ${kv('캐시', r.workspace?.cache)}${kv('준비 소요', r.workspace?.prepareMs != null ? r.workspace.prepareMs + ' ms' : undefined)}
 ${fold('허용한 파일', json({ files: r.input.files, tests: r.input.tests, create: r.input.create, remove: r.input.remove, moves: r.input.moves }), true)}`
}
function contextTab(s, r, x, data) {
  const ctx = data.context ?? {},
    mem = ctx.memory
  const ctxPlan = ctx.context
  const usage = x.usage
  const session = !!(
    r.hostSessionId &&
    mem &&
    r.route?.provider !== 'openai-api' &&
    r.route?.provider !== 'manual'
  )
  return `<h3>전달 범위</h3>
 ${kv('역할', roleName(x.id || 'single'))}${kv('수신자', providerName(x))}
 ${ctxPlan ? kv('남은 호스트 입력', size(Math.max(0, ctxPlan.limit - ctxPlan.bytes))) : ''}
 ${kv('세션', r.hostSessionId || x.sessionId || r.sessionId, true)}
 ${kv('부모', r.parentId, true)}
 ${kv('입력', count(usage?.input_tokens))}${kv('출력', count(usage?.output_tokens))}${kv('캐시', count(usage?.cached_input_tokens))}
 ${ctxPlan?.bytes ? kv('호스트 입력', size(ctxPlan.bytes) + ' / ' + size(ctxPlan.limit)) : ''}
 ${r.team ? kv('남은 호출', Math.max(0, r.team.maxCalls - r.team.calls)) : ''}
 ${fold('입력 파일', json(x.files || ctxPlan?.files || r.input.files), true)}
 ${!r.team ? fold('검사 전용', json(r.input.tests)) : ''}
 ${
   session
     ? `<h3>세션 기억</h3>${mem.pins.map((p) => `<div class="card plain"><p>${e(p.text)}</p>${p.expired ? '만료됨' : p.expiresAt ? '만료 ' + stamp(p.expiresAt) : ''}${button('forget', '잊기', '', 'tiny', `data-id="${e(p.id)}"`)}</div>`).join('')}
 <div class="actions">${button('pin', '규칙 고정', 'plus', 'tiny')}${button('exclude', '자료 제외', '', 'tiny')}${button('reset', '기억 비우기', '', 'tiny')}</div>
 ${mem.excluded?.length ? kv('제외', mem.excluded.join(', ')) : ''}`
     : ''
 }
 ${r.checkpointId && r.hostSessionId && r.patchHash ? button('fork', '체크포인트에서 분기', 'branch', 'tiny') : ''}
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
  const events = (h.events || r.hookEvents || []).filter((y) => !y.nodeId || y.nodeId === s.role)
  return `<div class="row"><h3>호스트 훅</h3>${button('refresh-detail', '지문 새로고침', 'refresh', 'tiny')}</div>${r.team && !r.input.graph ? '<p class="note">팀 실행에는 추가 실행 훅을 배정하지 않습니다.</p>' : ''}
 ${(h.selected || [])
   .filter((y) => !y.nodeId || y.nodeId === s.role)
   .map(
     (y) =>
       `<div class="card"><b>${e(y.name)}</b>${y.nodeId ? kv('노드', y.nodeId) : ''}${kv('출처', y.source)}${kv('지문', y.fingerprint, true)}${y.changed ? '<p class="bad">설정이 바뀌었습니다.</p>' : ''}${fold('정의와 권한', json(y.definition))}</div>`,
   )
   .join('')}
 ${events.length ? fold('실제 호출 기록', json(events), true) : empty('link', '확인된 호출이 없습니다.')}
 ${can(r, 'hook_decision') ? button('hooks', '승인 검토', 'shield', 'primary') : ''}
 ${h.trust?.trusted ? button('revoke', '저장한 승인 회수', '', 'danger') : ''}
 ${h.configured?.length ? fold('구성 감지 · 실제 호출 미확인', json(h.configured), true) : ''}
 ${h.warnings?.length ? fold('확인 필요', json(h.warnings)) : ''}
 ${button('scan', '현재 훅과 출처 확인', 'search', 'wide')}`
}
export function inspector(s) {
  const r = s.run,
    roles = tasks(r),
    key = s.role,
    x = roles[key],
    c = activeCandidate(s)
  const data = s.detail
  const patchId =
    s.diffMode === 'candidate'
      ? c?.patchHash
      : s.diffMode === 'final'
        ? r.review?.finalHash
        : (x.patchHash ?? x.targetHash ?? r.patchHash)
  const id = s.diffMode === 'candidate' ? c?.attemptId : x.attemptId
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
   .map(([k, v]) => opt(k, roleName(k) + ' · ' + providerName(v), key))
   .join('')}</select>${badge(x.verdict || x.state)}</div>
 <div class="idline">실행 <code>${compact(r.id)}</code> · ${c ? e(roleName(c.id)) + ' · ' : ''}시도 <code>${compact(id)}</code> · 지문 <code>${compact(patchId || r.input.expectedHash)}</code></div></div>
 <div class="scroll pane-scroll" id="detail" role="tabpanel" aria-labelledby="tab-${s.tab}" data-scroll="${r.id}/${e(key)}/${s.tab}/${s.diffMode}" tabindex="0">
 ${data.loading ? '<p class="muted">불러오는 중…</p>' : ''}${data.error ? `<p class="bad">${e(data.error)}</p>` : ''}
 ${render(s, r, x, data, c)}</div>`
}

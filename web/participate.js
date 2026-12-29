import {conversationPicker} from './cli-history.js'
import { e, icon, label, providers, errorText, stamp } from './ui.js'
import { flowModel } from './orchestration.js'
import { attemptRows, roleAttempts } from './attempts.js'
import { createLiveLayout, floatingHandle, layoutTools } from './live-layout.js'
import { proposalPreview, visibleProposal } from './live-proposal.js'
const supported = (provider) => ['codex', 'claude', 'ollama'].includes(provider)
const reasons = {
  STEER_UNKNOWN: '현재 턴에 지시가 도착했는지 확인할 수 없습니다. 중복 전송을 피하고 실행 상태를 확인하세요.',
  NATIVE_SCOPE_DENIED: '현재 모델이나 설정에서는 Codex 실행 중 개입을 사용할 수 없습니다.',
  TTY_CALL_CHANGED: '이미 다른 호출로 넘어갔습니다. 새 상태를 확인하세요.',
  TTY_IN_USE: '다른 탭이나 네이티브 창에서 이 역할의 터미널을 사용 중입니다.',
  TERMINAL_GONE: '인계 코드가 만료되었거나 이 호출과 맞지 않습니다. 원래 창과 현재 회차를 확인하세요.',
  CLAUDE_RESUME_UNAVAILABLE: '이 역할이나 CLI 설정에서는 공식 대화를 재개할 수 없습니다.',
  CLAUDE_RESUME_CHANGED: '대화 참조가 만료되었거나 계정·시도·모델·입력이 변경되었습니다.',
  TTY_TASK_REQUIRED: '작업을 넣고 직접 Enter로 제출한 뒤 결과를 채택하세요.',
  TTY_ALREADY_STAGED: '작업을 이미 넣었습니다. 이중 전송을 막았습니다.',
  TTY_PROFILE_UNSUPPORTED: '이 제공자나 모델은 대화형 실행을 지원하지 않습니다.',
  TTY_NOTE_REQUIRED: '자동 검토에 전달할 의견을 입력하세요.',
  INTERACTIVE_INVALID_OUTPUT: '응답의 JSON 객체 한 개만 선택하세요. 설명과 코드 블록 표시는 제외하세요.',
  INTERACTIVE_INVALID_SCOPE: '이 노드에 허용한 경로와 형식을 확인하세요.',
  TERMINAL_LIMIT: '동시에 여는 터미널은 8개까지입니다. 사용하지 않는 창을 먼저 종료하세요.',
  BUDGET_EXHAUSTED: '후속 단계와 검토에 필요한 호출을 제외하면 재호출할 수 없습니다.',
}
import { usageBadge } from './usage-report.js'
const explain = (err) => (Object.hasOwn(reasons, err) ? reasons[err] : errorText(err))
const button = (key, name, glyph, primary = false, disabled = false) =>
  `<button type="button" data-part-action="${key}" class="${primary ? 'primary' : ''}" ${disabled ? 'disabled' : ''}>${icon(glyph, 14)}${e(name)}</button>`
const headerState = (model, slot) => {
  const t = model.turn
  if (!t && model.pendingNative) return '개입 예약'
  if (!t) return model.armed && model.queued ? '참여 예약' : label(model.role.state)
  if (t.changing) return '중단 중'
  if (t.live) return t.steering ? '지시 전송 중' : t.steerable ? '현재 턴 참여' : t.steerCount >= 8 ? '자동 진행' : 'Codex 연결 중'
  if (!t.interactive) return '자동 실행'
  if (slot?.state === 'running') return slot.submitted?'제출됨':slot.placed?'Enter 대기':'연결됨'
  if (slot?.state === 'starting') return '연결 중'
  if (slot?.state === 'failed') return '연결 오류'
  return t.attached ? '다른 창 또는 보관 중' : '연결 대기'
}

// The operator supplies the selection. No scrollback capture or automatic submission.
export function selectedProposal(selection) {
  const value=selection.trim()
  if(!value || value.length>1024*1024)return value
  const first=value.indexOf('{'),last=value.lastIndexOf('}')
  if(first<0||last<first)return value
  const object=value.slice(first,last+1)
  try{
    const parsed=JSON.parse(object)
    if(typeof parsed.summary==='string' && Array.isArray(parsed.edits))return object
  }catch{}
  return value
}
export function participationModel(run, live) {
  if (!run?.team) return []
  if(live?.runId!==run.id)live=null
  const console = live?.runId === run.id ? live.console : null
  return flowModel({ run, live })
    .roles.filter((r) => Object.hasOwn(run.team.roles, r.id))
    .map((role) => {
      const agent = run.team.roles[role.id]
      const turn = console?.turns.find((t) => t.role === role.id && (!agent.attemptId || agent.attemptId===t.attempt))
      return {
        role,
        agent,
        turn,
        armed: !!console?.armed.includes(role.id),
        pendingNative: !!console?.pendingNative?.includes(role.id),
        queued: !!(
          console &&
          live.controllable &&
          live.editable.includes(role.id) &&
          supported(role.provider) &&
          !agent.outputTokens &&
          !agent.localSteps &&
          !console.pendingNative?.includes(role.id) &&
          !turn
        ),
        events: (live?.events || []).filter((x) => x.role === role.id &&
          ((x.roleAttempt??x.attempt)===agent.attemptId||(!(x.roleAttempt??x.attempt)&&roleAttempts(run,role.id).length===1))).slice(-6),
        recent: console?.recent?.[role.id]?.filter(line=>line.attempt===agent.attemptId||
          !line.attempt&&roleAttempts(run,role.id).length===1),
      }
    })
}
export function activity(model) {
  const { turn: t, agent, events, armed, role } = model
  const entries = t?.lines || model.recent?.filter((e) => e.kind !== 'output') || []
  let out = entries
    .map((item) => `<div><time>${stamp(item.at)}</time><span>${e(item.text)}</span></div>`)
    .join('')
  if (t?.interactive) {
    if (!t.attached)
      out += `<p>이 역할은 워크플로우에 연결되어 있습니다. CLI를 열고 작업을 확인한 뒤 직접 제출하세요.</p>`
    else out += '<p>이 호출에 연결된 탭에서 계속하세요.</p>'
  } else if (!t) {
    if (model.pendingNative) out += '<p>첫 호출이 시작되면 이곳에서 추가 지시를 보낼 수 있습니다.</p>'
    out += events
      .map((item) => `<div><time>${stamp(item.at)}</time><span>${e(item.text)}</span></div>`)
      .join('')
    if (!out && agent.summary) out = '<p>' + e(agent.summary) + '</p>'
    if (agent.reason) out += '<p>' + e(explain(agent.reason)) + '</p>'
    if (!out)
      out = `<p>${role.state === 'held' ? '배정을 재개하면 이 단계가 시작됩니다.' : armed ? '배정되면 이곳에서 실제 CLI를 열 수 있습니다.' : model.queued ? '호출 전에 참여 CLI로 바꿀 수 있습니다.' : '이 역할의 실행 기록이 없습니다.'}</p>`
  } else if (!out) out = '<p>실제 제공자 응답 대기 중</p>'
  return out
}

// Finish already queued keystrokes before giving up the lease and disallow
// new ones until the handoff succeeds or the original console is restored.
export async function parkConsole(slot, request, save, close) {
  if (!slot?.id || slot.state!=='running' || slot.parking) throw Error('TERMINAL_CLOSED')
  const {id, epoch, term}=slot
  const current=()=>slot.epoch===epoch && slot.id===id
  slot.parking=true
  if(term)term.options.disableStdin=true
  try {
    await slot.tail
    if(!current()||slot.state!=='running')throw Error('TERMINAL_CLOSED')
    const receipt=await request(id)
    if(!current())return false
    try {save(receipt)} finally {
      // Park already transferred ownership. A stale close request would now
      // target the previous owner and must not invalidate the new session.
      slot.id=null
      slot.parking=false
      await close(slot)
    }
    return true
  } finally {
    if(current()){
      slot.parking=false
      if(term)term.options.disableStdin=slot.state!=='running'||slot.blocked||!!slot.readLost
    }
  }
}

export function createParticipants({
  root,
  owner,
  start,
  close,
  linked,
  write,
  post,
  toast,
  scheduleFit,
  pick,
  viewed,
  viewAttempt,
  canvas,
}) {
  let current,
    snapshot,
    expanded = '',selected='',
    dialogTarget,
    disposed = false
  const cards = new Map()
  const parked = new Map()
  root.innerHTML = `${layoutTools}<div class="part-grid"></div>
 <dialog class="part-dialog" aria-labelledby="part-heading"><h2 id="part-heading"></h2><p class="part-scope"></p>
 <textarea autocomplete="off" aria-label="작업 또는 응답" spellcheck="false" rows="9"></textarea>
 <section class="part-answer" hidden></section>
 <p class="part-hint"></p><p role="alert"></p>
 <footer>${button('cancel', '취소', 'close')}${button('confirm', '확인', 'check', true)}</footer></dialog>`
  const grid = root.querySelector('.part-grid'),
    dialog = root.querySelector('dialog'),
    textarea = dialog.querySelector('textarea'),
    confirm = dialog.querySelector('[data-part-action=confirm]')
  const tiles=createLiveLayout({root,cards,linked,pick,saved,zoomed:()=>!!expanded,relayout(reset){
    if(reset)expanded=''
    layout()
    for(const slot of linked.values())scheduleFit(slot)
  }})
  const answer=dialog.querySelector('.part-answer')
  function preview(){
    const next=dialogTarget?.proposal ? proposalPreview(textarea.value.trim(),dialogTarget.plan) : ''
    answer.hidden=!next
    answer.innerHTML=next
  }
  textarea.addEventListener('input',preview)
  function refresh(slot) {
    if (parked.has(slot.target.call) && ['failed', 'exited', 'idle'].includes(slot.state)) {
      parked.delete(slot.target.call)
      linked.delete(slot.target.call)
      if(slot.state!=='idle')void close(slot)
      return
    }
    const card = cards.get(slot.role)
    if (disposed || card?.node !== slot.node || card.model.turn?.call !== slot.target.call) return
    if (slot.state === 'running' && slot.term) slot.model = card.model.turn.model
    draw(card)
    tiles.update(current?.id,selected,snapshot)
  }
  function saved(call,history=false){
    try{
      const key=(history?'daydream.role-history.':'daydream.role.')+call
      const data=JSON.parse(sessionStorage.getItem(key)||'null')
      if(data?.expires>Date.now())return data
      if(data)sessionStorage.removeItem(key)
    }catch{}
  }
  function draw(card) {
    const { node, model } = card
    const { turn, role, queued, armed } = model
    const slot = linked.get(turn?.call)
    const history=viewed?.(current.id,role.id)
    const attempts=roleAttempts(current,role.id)
    const selector=node.querySelector('.part-attempt')
    selector.hidden=!history&&attempts.length<2
    const options=attempts.map((a,index)=>{
      const now=index===attempts.length-1
      return '<option value="'+(now?'':e(a.attemptId))+'">#'+(index+1)+' '+(now?'현재':'이전')+'</option>'
    }).join('')
    if(selector.dataset.options!==options){
      selector.innerHTML=options
      selector.dataset.options=options
    }
    selector.value=history?.actor?.attemptId===model.agent.attemptId?'':history?.actor?.attemptId||''
    card.readOnly=!!history
    if(slot&&!!slot.historyView!==!!history){
      slot.historyView=!!history
      if(slot.term)slot.term.options.disableStdin=!!history||slot.state!=='running'||!!slot.blocked||!!slot.readLost||!!slot.parking
      if(!history)scheduleFit(slot)
    }
    const running = slot?.state === 'running',
      mount = slot?.term && (running || slot.state === 'starting')
    const pending = slot?.state === 'starting' || slot?.state === 'closing'
    node.dataset.status = turn?.interactive ? 'pty' : turn ? 'auto' : role.state
    node.dataset.attempt=turn?.attempt||model.agent.attemptId||''
    node.dataset.call=turn?.call||''
    node.querySelector('header').title=role.id+' · 시도 '+node.dataset.attempt+(turn?' · 호출 '+turn.call:'')
    const head = node.querySelector('.part-heading')
    const meter=node.querySelector('.part-meter')
    if(meter)meter.hidden=!!history
    if(history){
      const actor=history.actor
      const title=history.frozen?'표시 정지':'이전 회차'
      const info=actor?[providers[actor.provider]||actor.provider,actor.actualModel||actor.model].filter(Boolean).join(' · '):''
      const heading='<b>'+e(role.name)+'</b><span>'+e(info)+'</span><small>'+title+'</small>'
      head.innerHTML=heading
      head.dataset.value=heading
      node.dataset.status='history'
      node.dataset.attempt=actor?.attemptId||''
      node.dataset.call=''
      node.querySelector('header').title=title+' · '+node.dataset.attempt
      node.setAttribute('aria-label',role.name+' · '+title+' · 읽기 전용')
      node.querySelector('.st-tty').hidden=true
      const log=node.querySelector('.part-log')
      log.hidden=false
      const rows=actor?attemptRows(history.run,actor,history.events,history.transfers??(history.frozen?[]:snapshot?.events)):[]
      const output='<p>'+e(actor?.summary||actor?.reason||actor?.state||'회차 기록 없음')+'</p>'+
        rows.map(row=>'<div><time>'+stamp(row.at)+' · '+e(row.kind)+'</time>'+
          e([row.route,row.text,row.files?.join(' · ')].filter(Boolean).join(' · '))+'</div>').join('')
      if(card.content!==output){
        log.innerHTML=output
        card.content=output
        log.scrollTop=0
      }
      node.querySelector('.part-detail').textContent='읽기 전용 · 현재 호출은 계속됩니다.'
      const controls=button('present','현재 회차로 복귀','play',true)
      if(card.actions!==controls){
        node.querySelector('.part-actions').innerHTML=controls
        card.actions=controls
      }
      if(dialog.open&&dialogTarget?.role===role.id)dialog.close()
      return
    }
    if(meter){
      const reading=usageBadge(current,role.id,snapshot)
      if(meter.dataset.value!==reading){
        meter.innerHTML=reading
        meter.dataset.value=reading
      }
    }
    const state = headerState(model, slot)
    const accessibleName = [role.name,role.id,providers[role.provider] || role.provider,state].join(' · ')
    if (node.getAttribute('aria-label') !== accessibleName) node.setAttribute('aria-label',accessibleName)
    const heading = `<b>${e(role.name)}</b><span>${e(providers[role.provider] || role.provider)} ${e(turn?.model || role.model || '')}</span><small>${state}</small>`
    if (head.dataset.value !== heading) {
      head.innerHTML = heading
      head.dataset.value = heading
    }
    const log = node.querySelector('.part-log')
    log.hidden = !!mount
    node.querySelector('.st-tty').hidden = !mount
    const detail = node.querySelector('.part-detail')
    detail.textContent = slot?.readLost
      ? '출력 연결 복구 중 · 입력 대기'
      : slot?.gap && running && slot.submitted
      ? '출력 일부가 누락됐습니다. 응답 전체를 직접 선택하거나 붙여 넣으세요.'
      : slot?.reason
      ? explain(slot.reason)
      : turn?.changing
        ? '기존 호출을 정리하고 있습니다.'
        : running
          ? 'PID ' +
            slot.pid +
            ' · ' +
            (slot.replayThrough ? '터미널 화면을 복원하고 있습니다.' : slot.submitted
              ? turn.review ? '검토 의견을 선택하세요.' : '결과 채택으로 화면의 응답을 미리 보세요.'
              : slot.placed
                ? '터미널에서 검토 후 Enter를 누르세요.'
                : '일반 입력창인지 확인한 뒤 작업을 넣으세요.')
          : turn?.interactive
            ? '참여 CLI · 직접 제출 · 최대 15분'
            : turn
              ? '자동 실행 · 제공자가 공개한 진행 기록'
              : armed
                ? '참여 CLI · 예약됨'
                : role.id
    if (turn?.live && !turn.changing)
      detail.textContent = 'Codex · 현재 턴 지시 ' + turn.steerCount + '/8 · 응답 후 자동 진행'
    if (!mount) {
      const output = activity(model)
      if (card.content !== output) {
        const follow = log.scrollTop + log.clientHeight + 16 >= log.scrollHeight
        log.innerHTML = output
        card.content = output
        if (follow) log.scrollTop = log.scrollHeight
      }
    }
    const controls = node.querySelector('.part-actions')
    const suspended = !!(snapshot?.paused || snapshot?.pausing)
    let html = ''
    if (!turn && queued)
      html += button(
        'schedule',
        armed ? '자동으로 변경' : '참여 CLI 예약',
        armed ? 'undo' : 'terminal',
        !armed,
      )
    if (turn && !turn.changing) {
      if(turn.excerpt){
        const p=turn.excerpt
        detail.textContent=({daydream_lookup:'문자열 검색',daydream_preview:'메모리에서 교체 위치 확인'})[p.tool] || '발췌 요청'
        detail.textContent+=' · '+p.path+' · '+new Date(p.expiresAt).toLocaleTimeString()+'까지'
        const preview=document.createElement('pre')
        preview.style.cssText='max-height:12rem;overflow:auto;white-space:pre-wrap'
        preview.textContent=p.preview
        detail.append(preview)
        html+=button('allowExcerpt','한 번 허용','check',true,suspended)+button('denyExcerpt','거절','stop')
      }
      if (turn.steerable)
        html += button('steer', '현재 턴에 전달', 'send', true, suspended)
      if (turn.interactive) {
        if(!running&&!pending&&turn.attached&&saved(turn.call)){
          const expires=saved(turn.call)?.expires
          if(expires)detail.textContent='CLI · '+new Date(expires).toLocaleTimeString()+'까지 다시 연결'
          html+=button('rejoin','보관한 CLI 다시 연결','history',true)
        }else if (!running && !pending && turn.attached) {
          detail.textContent='현재 입력권은 다른 창에 있거나 인계 대기 중입니다.'
          html+=button('fromNative','네이티브에서 받기','terminal')
        }else if (!running && !pending){
          html += button('attach', 'CLI 열기', 'terminal', true)
          if(turn.provider==='claude'&&!turn.review){
            html += button('roleNew','대화 기록 시작','chat')
            if(!Object.values(current?.team?.roles??{}).some(x=>x.memories?.length))
              html += button('roleCarry','이 역할의 이전 대화','history')
            if(saved(turn.call,true))html+=button('roleRestore','중단한 역할 대화 복원','history')
            else if(slot?.roleConversation)html+=button('roleResume','현재 역할 대화 재개','history')
          }
        }
        if (running) {
          if (!slot.placed) html += button('place', '작업 넣기', 'send', true,!!slot.readLost)
          else if (!slot.replayThrough)
            html += button('adopt', turn.review ? '의견 검토' : '결과 채택', 'check', true, !slot.submitted||!!slot.readLost)
          html += button('interrupt', 'Ctrl+C', 'pause') + button('detach', '연결 종료', 'stop')
          html += button('keepRole','CLI 유지 · 5분','history')
          html += button('toNative','네이티브로 인계','terminal',false,!!slot.parking||!!slot.readLost)
          if(turn.provider==='claude'&&slot.roleConversation&&slot.submitted&&!turn.review)
            html+=button('saveRole','CLI 종료 후 대화 보관 · 15분','history')+
              (Object.values(current?.team?.roles??{}).some(x=>x.memories?.length)?'':
                button('rememberRole','같은 역할에 연결 · 7일','history'))
        }
      } else if (supported(turn.provider) && turn.canSwitch)
        html += button('takeover', 'CLI 전환', 'terminal', !turn.steerable)
      if (turn.canEdit) html+=button('edit','직접 편집','file',false,suspended)
      if (turn.editPath) {
        detail.textContent='편집 사본 · '+turn.editPath
        if(/^[a-zA-Z0-9_.-]{1,64}$/.test(role.id)){
          const hint=document.createElement('pre')
          hint.textContent='PC 격리 셸 · daydream isolate '+current.id+' shell --role '+role.id
          detail.append(hint)
        }
        html+=button('desktop-code','VS Code','code')+button('desktop-shell','셸','terminal')
        html+=button('copyEdit','폴더 경로 복사','file')+button('submitEdit','저장한 변경 제출','check',true,suspended)
      }
      if (turn.canRepeat&&!turn.editing) html += button('revise', turn.interactive ? '자동 재호출' : '중단·수정', 'refresh')
    }
    if (card.actions !== html) {
      controls.innerHTML = html
      card.actions = html
    }
  }
  function remove(card) {
    const call = card.model.turn?.call
    const slot = linked.get(call)
    if (slot) {
      linked.delete(call)
      void close(slot)
    }
    card.node.remove()
    cards.delete(card.model.role.id)
    if (expanded === card.model.role.id) expanded = ''
  }
  function layout() {
    grid.classList.toggle('part-focus', !!expanded || cards.size === 1)
    for (const { node, model } of cards.values()) {
      const role = model.role.id
      node.classList.toggle('dd-current',role===selected)
      node.setAttribute('aria-current',String(role===selected))
      node.hidden = !!expanded && role !== expanded
      node.querySelector('.part-zoom').setAttribute('aria-pressed', String(expanded === role))
    }
    tiles.update(current?.id,selected,snapshot)
  }
  function sync(run, live) {
    if (disposed) return
    if (current?.id !== run?.id) {
      for (const c of [...cards.values()]) {
        const call = c.model.turn?.call
        const session=linked.get(call)
        if (call && session && ['running','starting'].includes(session.state)) {
          parked.set(call, c)
          cards.delete(c.model.role.id)
          c.node.remove()
        } else remove(c)
      }
      expanded = ''
      selected = ''
      if (dialog.open) dialog.close()
      grid.replaceChildren()
    }
    current = run
    snapshot = live
    if (run && live?.runId === run.id) {
      for (const [call, c] of parked) {
        const s = linked.get(call)
        if (s?.target.runId !== run.id) continue
        parked.delete(call)
        if (!live.console?.turns.some((t) => t.call === call)) {
          linked.delete(call)
          void close(s)
          continue
        }
        cards.get(s.role)?.node.remove()
        cards.set(s.role, c)
        grid.append(c.node)
        scheduleFit(s)
      }
    }
    const models = participationModel(run, live)
    if (!models.length) {
      for (const c of [...cards.values()]) remove(c)
      tiles.update(current?.id,'')
      if (!grid.querySelector('.part-empty'))
        grid.innerHTML = `<div class="part-empty">${icon('terminal', 36)}<h2>워크플로우에 참여하는 터미널</h2><p>캔버스 또는 팀 실행 검토에서 직접 조작할 역할을 선택하세요.</p>${button('canvas', '캔버스로 이동', 'flow', true)}</div>`
      return
    }
    grid.querySelector('.part-empty')?.remove()
    for (const c of [...cards.values()]) if (!models.some((x) => x.role.id === c.model.role.id)) remove(c)
    for (const model of models) {
      const key = model.role.id
      let card = cards.get(key)
      const old = card?.model.turn
      if (old && old.call !== model.turn?.call) {
        const s = linked.get(old.call)
        if (s) {
          linked.delete(old.call)
          void close(s)
        }
        if (dialogTarget?.call === old.call && dialog.open) {
          dialog.close()
          toast('이전 호출이 끝났습니다. 대상 역할을 다시 확인하세요.')
        }
      }
      if (!card) {
        const node = document.createElement('section')
        node.className = 'part-card'
        node.dataset.partRole = key
        node.setAttribute('aria-keyshortcuts','F6 [ ]')
        node.tabIndex=0
        const select=event=>{
          // The workbench picks this role on click. A focus change on pointerdown
          // can move the card's header before pointerup and swallow that click.
          if (event.target.closest?.('[data-desk]')) return
          if(selected!==key && run.id===current?.id && cards.get(key)?.node===node)pick?.(run.id,key)
        }
        node.addEventListener('focusin',select)
        node.addEventListener('click',select)
        node.innerHTML = `<header><div class="part-heading"></div><select class="part-attempt" aria-label="${e(model.role.name)} 실행 회차"></select><button type="button" class="part-meter tiny" title="이 역할의 사용량과 한도" data-desk="usage" data-desk-role="${e(model.role.id)}"></button><button class="part-zoom" type="button" data-part-action="zoom" aria-label="${e(model.role.name)} 창 확대 또는 복원">${icon('fit', 15)}</button></header>
       ${floatingHandle}<div class="st-tty" hidden></div><div class="part-log"></div>
       <footer><span class="part-detail"></span><div class="part-actions"></div></footer>`
        cards.set(key, (card = { node, model }))
        grid.append(node)
      }
      card.model = model
      draw(card)
    }
    layout()
  }
  function ask(action, model, slot, value = '', detected = false) {
    const { turn, role } = model
    const review = action === 'adopt' && turn.review
    const info = {
      steer: [
        '실행 중인 Codex에 추가 지시',
        '현재 턴에 전달',
        '지금 선택한 모델로 바로 전송합니다. 비밀 정보는 입력하지 마세요. 작업 범위와 승인 절차는 유지되며 응답이 끝나면 자동으로 이어집니다.',
      ],
      place: [
        '작업 내용 확인',
        '입력창에 넣기',
        '이 실행에서 허용한 파일과 지시입니다. 로그인·권한 확인 화면에서는 넣지 마세요. CLI에서 직접 Enter를 눌러야 제출됩니다.',
      ],
      takeover: [
        '현재 자동 호출 중단',
        '중단하고 CLI로 전환',
        '진행 중인 응답을 버리고 새 시도와 호출 1회를 추가합니다. 이미 사용한 호출은 환급되지 않습니다.',
      ],
      revise: [
        '현재 호출 중단 후 자동 재호출',
        '중단 후 재호출',
        '이전 응답을 버리고 수정 지시를 반영해 새로 호출합니다. 호출 1회가 추가되며 별도 사용량이 발생할 수 있습니다.',
      ],
      adopt: review
        ? [
            '독립 검토에 의견 전달',
            '자동 검토 요청',
            '선택한 의견을 참고 자료로 보냅니다. 새 공식 자동 검토 호출을 사용하며 직접 입력한 승인으로 통과할 수 없습니다.',
          ]
        : [
            '응답을 이 역할의 결과로 채택',
            '검증 후 계속',
            (detected ? '현재 터미널 화면에서 찾은 후보입니다. 실제 응답과 파일을 대조하세요. ' : '완전한 JSON 응답 하나를 선택하거나 붙여넣으세요. ') + '채택하면 후속 역할에 전달될 수 있습니다. 원본 적용은 별도 승인합니다.',
          ],
      detach: [
        '이 터미널 종료',
        '연결 종료',
        '터미널 대화는 복구되지 않습니다. 이 역할은 대기하고 새 창에서 다시 연결할 수 있습니다.',
      ],
    }[action]
    dialogTarget = { action, role: role.id, call: turn.call, slot, epoch:slot?.epoch, runId: current.id, attempt: turn.attempt }
    dialogTarget.proposal = action==='adopt'&&!review
    dialogTarget.plan = role.role==='plan'
    if (action === 'steer') dialogTarget.submission = crypto.randomUUID()
    dialog.querySelector('h2').textContent = info[0]
    dialog.querySelector('.part-scope').textContent =
      role.name + ' · ' + (providers[role.provider] || role.provider) + ' · ' + (turn.model || '기본 모델') +
      ' · 실행 ' + current.id.slice(0,8) + ' · 시도 '+turn.attempt.slice(0,8)+' · 호출 '+turn.call.slice(0,8)
    textarea.value = value
    preview()
    textarea.maxLength = (action === 'adopt' && !review) || action === 'place' ? 1024 * 1024 : 2048
    textarea.hidden = action === 'detach'
    textarea.readOnly = action === 'place'
    textarea.placeholder =
      action === 'adopt'
        ? review
          ? '검토할 의견을 입력하세요.'
          : 'CLI에서 선택한 JSON 응답을 붙여넣으세요.'
        : '이번 시도에 추가할 지시 (선택)'
    if (action === 'steer') textarea.placeholder = '현재 턴에 전달할 지시를 입력하세요.'
    dialog.querySelector('.part-hint').textContent = info[2]
    dialog.querySelector('[role=alert]').textContent = ''
    confirm.textContent = info[1]
    confirm.disabled = false
    dialog.showModal()
    if (!textarea.hidden) textarea.focus()
  }
  async function commit() {
    const target = dialogTarget
    if (!target || confirm.disabled) return
    const { role, call, runId, slot, action, attempt } = target
    const card = cards.get(role)
    const active=()=>dialog.open && !card?.readOnly && dialogTarget===target && current?.id===runId &&
      cards.get(role)===card && card?.model.turn?.call===call && card.model.turn.attempt===attempt &&
      linked.get(call)===slot && slot?.epoch===target.epoch && !slot?.parking
    confirm.disabled = true
    try {
      if(!active())throw Error('TTY_CALL_CHANGED')
      if (action === 'detach') await close(slot)
      else if (action === 'steer') {
        const text = textarea.value.trim()
        if (!text) throw Error('전달할 지시를 입력하세요.')
        await post('/runs/' + runId + '/console', {
          action, role, attempt, call, submission: target.submission, text,
        })
        toast('Codex가 현재 턴에서 추가 지시를 받았습니다.')
      }
      else if (action === 'place') {
        await slot.tail
        if(!active() || slot.blocked || slot.readLost || slot.state!=='running')throw Error('TTY_CALL_CHANGED')
        await post('/studio/place', { owner, id: slot.id })
        if(!active())return
        slot.placed = true
        refresh(slot)
      } else if (action === 'adopt') {
        await slot.tail
        if(!active() || slot.blocked || slot.readLost || !slot.submitted || slot.state!=='running')throw Error('TTY_CALL_CHANGED')
        if (!textarea.value.trim()) throw Error('선택한 응답을 확인하세요.')
        if(!card.model.turn.review && selectedProposal(textarea.value)!==textarea.value.trim()){
          textarea.value=selectedProposal(textarea.value)
          preview()
          throw Error('주변 설명을 제외한 JSON을 확인한 후 다시 눌러 채택하세요.')
        }
        await post('/studio/adopt', { owner, id: slot.id, text: textarea.value.trim() })
        toast(
          card.model.turn?.review
            ? '공식 자동 검토를 요청했습니다.'
            : '결과를 채택했습니다. 다음 단계를 확인하세요.',
        )
      } else {
        await post('/runs/' + runId + '/console', {
          action: 'restart',
          role,
          attempt,
          call,
          interactive: action === 'takeover',
          text: textarea.value.trim(),
        })
      }
      if (dialogTarget === target) dialog.close()
      if (action === 'place' && slot.epoch===target.epoch) slot.term?.focus()
    } catch (err) {
      if (dialogTarget === target) dialog.querySelector('[role=alert]').textContent = explain(err.message)
    } finally {
      if(dialogTarget===target)confirm.disabled = false
    }
  }
  async function click(event) {
    const button = event.target.closest('[data-part-action]')
    if (!button || button.disabled) return
    const action = button.dataset.partAction
    if (action === 'canvas') return canvas()
    if (action === 'cancel') return dialog.close()
    if (action === 'confirm') return commit()
    const card = cards.get(button.closest('[data-part-role]')?.dataset.partRole)
    if (!card) return
    const { model, node } = card
    const { turn, role, agent } = model
    if(action==='present')return viewAttempt?.(current.id,role.id)
    if(card.readOnly&&action!=='zoom')return
    if(action==='allowExcerpt'||action==='denyExcerpt'){
      const p=turn?.excerpt
      if(!p)return
      const allow=action==='allowExcerpt'
      if(allow&&!window.confirm('화면에 표시한 도구 결과를 Codex에 한 번 전송할까요? 파일은 변경되지 않습니다.\n'+p.tool+' · '+p.path+'\n시도 '+turn.attempt+'\n지문 '+p.fingerprint))return
      return post('/runs/'+current.id+'/console',{action:'excerpt',role:role.id,attempt:turn.attempt,call:turn.call,
        requestId:p.id,fingerprint:p.fingerprint,allow})
    }
    if(action==='desktop-code'||action==='desktop-shell'){
      if(!turn?.editPath||!window.confirm('이 편집 사본에서 PC 권한으로 엽니다. 저장한 뒤 변경 제출을 눌러 주세요.\n'+turn.editPath))return
      return post('/runs/'+current.id+'/desktop',{role:role.id,attempt:turn.attempt,call:turn.call,kind:action==='desktop-code'?'code':'shell'})
    }
    if (action === 'zoom') {
      expanded = expanded === role.id ? '' : role.id
      layout()
      for (const s of linked.values()) scheduleFit(s)
      return
    }
    if (action === 'schedule') {
      button.disabled = true
      try {
        await post('/runs/' + current.id + '/console', {
          action: 'schedule',
          role: role.id,
          attempt: agent.attemptId,
          interactive: !model.armed,
          revision: snapshot.console.revision,
        })
        toast(model.armed ? '자동으로 배정합니다.' : '배정 시 참여 CLI를 기다립니다.')
      } finally {
        button.disabled = false
      }
      return
    }
    if (!turn) return
    let slot = linked.get(turn.call)
    const target = { runId: current.id, role: role.id, attempt: turn.attempt, call: turn.call }
    switch (action) {
      case 'copyEdit':
        if(turn.editPath){await navigator.clipboard.writeText(turn.editPath);toast('편집 사본 경로를 복사했습니다.')}
        return
      case 'edit':
      case 'submitEdit':
        if(!window.confirm(action==='edit'?'현재 모델 호출을 중단하고 같은 역할의 새 시도를 직접 편집합니다. 기존 응답은 폐기되고 시도 한도 1회를 사용합니다. 계속할까요?':'저장한 파일을 현재 상태로 수집하고 편집권을 반환할까요? 이후 수정은 반영되지 않습니다.'))return
        await post('/runs/'+current.id+'/console',{action,role:role.id,attempt:turn.attempt,call:turn.call})
        toast(action==='edit'?'기존 호출이 종료되면 편집 폴더가 표시됩니다.':'직접 편집 결과를 제출했습니다.')
        return
      case 'rememberRole': {
        if(!slot?.id||!slot.submitted||!window.confirm('공식 Claude Code 대화에 대한 연결을 PC에 7일간 저장합니다. 같은 계정·역할·프로젝트와 같은 파일 범위에서 직접 선택할 수 있습니다. 대화 내용 전체에 다음 작업과 공유할 수 없는 내용이 없는지 확인하세요. 계속할까요?'))return
        const receipt=await post('/studio/remember-role',{owner,id:slot.id,consent:true})
        toast(new Date(receipt.expires).toLocaleString()+'까지 연결합니다. 직접 CLI 화면에서 연결을 해제할 수 있습니다.')
        return
      }
      case 'saveRole': {
        if(!slot?.id||!window.confirm('CLI를 종료합니다. 진행 중인 응답과 아직 저장되지 않은 내용이 유실될 수 있습니다. 같은 탭에서 15분 안에 이 호출의 공식 기록만 다시 열 수 있습니다. 실행 제한 시간은 계속 흐릅니다.'))return
        const key='daydream.role-history.'+turn.call
        sessionStorage.setItem(key,'{}')
        await parkConsole(slot,id=>post('/studio/pause-history',{owner,id,consent:true}),
          receipt=>sessionStorage.setItem(key,JSON.stringify(receipt)),close)
        if(cards.get(role.id)===card)draw(card)
        return
      }
      case 'toNative': {
        if(!slot?.id||!window.confirm('이 탭의 입력권을 해제하고 같은 CLI를 5분 동안 보관합니다. 네이티브 작업 창에서 같은 실행·역할을 선택한 뒤 다시 연결하세요. 지금 인계할까요?'))return
        const parked=await parkConsole(slot,id=>post('/studio/park',{owner,id,target,destination:'native'}),
          ()=>{},close)
        if(parked)toast('네이티브 작업 창에서 5분 안에 이 참여 CLI를 다시 연결하세요.')
        if(cards.get(role.id)===card)draw(card)
        return
      }
      case 'keepRole': {
        if(!slot?.id||!window.confirm('CLI를 계속 실행합니다. 이 탭에서 5분 안에 같은 호출에 다시 연결하세요. 작업 제한 시간은 계속 흐릅니다.'))return
        const key='daydream.role.'+turn.call
        sessionStorage.setItem(key,'{}')
        await parkConsole(slot,id=>post('/studio/park',{owner,id}),
          receipt=>sessionStorage.setItem(key,JSON.stringify({...receipt,expanded:expanded===role.id})),close)
        if(cards.get(role.id)===card)draw(card)
        return
      }
      case 'fromNative':
      case 'rejoin':
      case 'roleNew':
      case 'roleRestore':
      case 'roleResume':
      case 'roleCarry':
      case 'attach':
        let code
        if(action==='fromNative'){
          code=window.prompt('네이티브 작업 창에서 이 역할을 웹으로 인계한 뒤 표시된 일회용 코드를 입력하세요. 5분 뒤 만료됩니다.')?.trim().toLowerCase()
          if(!code)return
          if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(code))return toast('인계 코드 형식이 맞지 않습니다.')
          if(current?.id!==target.runId||card.model.turn?.call!==target.call)return
        }
        if(action==='rejoin'){
          const retained=saved(turn.call)
          if(!retained)return
          if(retained.expanded){expanded=role.id;layout()}
        }
        const carry=action==='roleCarry'?await conversationPicker({post,owner,target,toast}):undefined
        if(action==='roleCarry'&&(!carry||current?.id!==target.runId||card.model.turn?.call!==target.call))return
        if(action.startsWith('role')&&!carry&&!window.confirm('이 시도에서 Claude Code 공식 대화 기록을 사용합니다. PC와 제공사에 기록이 남을 수 있습니다. 현재 계정과 자료 범위를 확인하셨나요?'))return
        if(action==='roleResume'&&!slot?.roleConversation)return
        const history=action==='roleRestore'?saved(turn.call,true):undefined
        if(action==='roleRestore'&&!history)return
        if (!slot) {
          slot = {
            role: role.id,
            node,
            display: role.name,
            provider: role.provider,
            model: role.model,
            target,
            state: 'idle',
            epoch: 0,
          }
          linked.set(turn.call, slot)
        }
        slot.placed = slot.submitted = false
        return start(slot,action==='rejoin'?saved(turn.call)?.lease:code,action==='roleNew'?{mode:'new',consent:true}:
          carry?{mode:'carry',ref:carry,consent:true}:
          history?{mode:'resume',ref:history.ref,consent:true}:
          action==='roleResume'?{mode:'resume',ref:slot.roleConversation,consent:true}:undefined,history?.ticket)
      case 'interrupt':
        return write(slot, '\x03')
      case 'place': {
        const epoch=slot.epoch
        const preview = await post('/studio/preview', { owner, id: slot.id })
        if (slot.epoch!==epoch || slot.parking || dialog.open || root.inert || linked.get(turn.call) !== slot || !root.isConnected || current?.id!==target.runId || cards.get(role.id)?.model.turn?.call!==turn.call) return
        return ask(action, model, slot, preview.text)
      }
      case 'adopt': {
        if (!slot?.submitted || !slot.term || slot.blocked || slot.readLost || slot.replayThrough || slot.state!=='running') return
        const picked=slot.term.getSelection().trim()
        const detected=!picked&&!turn.review&&!slot.gap ? visibleProposal(slot.term,role.role==='plan') : ''
        return ask(action,model,slot,detected||(turn.review?picked:selectedProposal(picked)),!!detected)
      }
      case 'detach':
      case 'steer':
      case 'takeover':
      case 'revise':
        return ask(action, model, slot)
    }
  }
  dialog.addEventListener('close', () => {
    dialogTarget = undefined
    textarea.value = ''
    answer.replaceChildren()
  })
  root.addEventListener('click', (ev) => {
    void click(ev).catch((e) => toast(explain(e.message)))
  })
  root.addEventListener('change',ev=>{
    if(!ev.target.matches('.part-attempt'))return
    const role=ev.target.closest('[data-part-role]')?.dataset.partRole
    if(role&&cards.has(role))viewAttempt?.(current.id,role,ev.target.value)
  })
  return {
    sync,
    focusRole(id, observer=false){
      selected=cards.has(id)?id:''
      if(expanded && !observer)expanded=selected
      layout()
      const card=cards.get(selected)
      if(card && !root.hidden)card.node.scrollIntoView({block:'nearest',inline:'nearest'})
      if(!observer)for(const s of linked.values()) scheduleFit(s)
    },
    refresh,
    dispose() {
      disposed = true
      tiles.dispose()
      for (const c of [...cards.values()]) remove(c)
      for (const s of linked.values()) void close(s)
      linked.clear()
      parked.clear()
    },
  }
}

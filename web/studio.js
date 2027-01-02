import {conversationPicker} from './cli-history.js'
import { e, icon, logo, label, size, stamp, providers, errorText, filename } from './ui.js'
import { defaultOllamaModel, maybeSecret } from './graph.js'
import { createOrchestration, flowModel } from './orchestration.js'
import {swarmPanel} from './swarm-panel.js'
import { createParticipants, parkConsole } from './participate.js'

const profiles = [
  ['plan', '계획', 'ollama', 'Gemma 4 · 12B', 'list'],
  ['code', '코딩', 'codex', 'Codex', 'code'],
  ['test', '테스트', 'claude', 'Claude Code', 'check'],
  ['review', '리뷰', 'codex', 'Codex', 'shield'],
]
const titleOf = (id) => profiles.find((x) => x[0] === id)?.[1] || id
const names = {
  running: '연결됨',
  starting: '시작 중',
  exited: '종료',
  failed: '연결 오류',
  idle: '시작 전',
  closing: '종료 중',
}
const reasons = {
  STUDIO_PC_ONLY: '이 PC에서 직접 열어 주세요.',
  CLAUDE_LAUNCH_PERMISSION_REQUIRED: 'Claude Code의 제품 내 사용 권한을 확인한 뒤 다시 시작하세요.',
  NATIVE_VIEW_UNAVAILABLE: '이 PC에서 네이티브 실행 창을 사용할 수 없습니다. 기존 스튜디오를 계속 사용하세요.',
  NATIVE_VIEW_EXPIRED: '네이티브 창 연결이 만료되었습니다. 최신 실행 또는 저장 버전을 확인하고 다시 열어 주세요.',
  NATIVE_VIEW_DENIED: '현재 실행 또는 저장한 흐름은 이 PC의 네이티브 창에 연결할 수 없습니다.',
  NATIVE_VIEW_ACTIVE: '이미 연결된 네이티브 창이 있습니다. 먼저 그 창을 닫아 주세요.',
  NATIVE_NODE_CHANGED: '노드 구성이 달라졌습니다. 최신 흐름을 확인하고 다시 선택하세요.',
  NATIVE_VIEW_PROTOCOL: '네이티브 실행 창과 스튜디오의 연결 형식이 맞지 않습니다. 버전을 확인하세요.',
  NATIVE_VIEW_TIMEOUT: '네이티브 실행 창이 응답하지 않아 동기화를 중지했습니다.',
  TERMINAL_GONE: '세션이 만료되었거나 인계 코드가 현재 호출과 맞지 않습니다.',
  TTY_IN_USE: '다른 창에서 이 CLI를 사용 중입니다. 원래 창에서 먼저 입력권을 인계하세요.',
  TERMINAL_LIMIT: '다른 탭의 터미널을 먼저 닫으세요.',
  PTY_PROCESS_EXIT: 'CLI가 종료되었습니다.',
  PTY_START_FAILED: 'Windows 터미널을 시작하지 못했습니다.',
  TERMINAL_STALE: '입력 순서를 확인하지 못했습니다. 다시 시작하세요.',
}
const message = (reason) => (Object.hasOwn(reasons, reason) ? reasons[reason] : errorText(reason))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const btn = (key, text, glyph, tip = text, css = '') =>
  `<button type="button" data-studio="${key}" class="${css}" aria-label="${e(tip)}" title="${e(tip)}">${glyph ? icon(glyph, 15) : ''}${e(text)}</button>`
const limit = 2048
export function transferLine(text) {
  const line = text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .trim()
  if (!line || line.length > limit) throw Error('전달할 내용을 1~2,048자로 편집하세요.')
  if (
    maybeSecret.test(line) ||
    /(?:token|passwd|cookie|authorization|비밀번호|시크릿)["'\s]*[:=]|(?:[A-Za-z\d_-]{12,128}\.){2}[A-Za-z\d_-]{8,}|(?:^|\s)Bearer\s+\S+|<\/?(?:think|thinking|analysis|reasoning)(?:\s|>)/i.test(
      line,
    )
  )
    throw Error('인증 정보나 비공개 내용으로 보이는 부분을 지우고 다시 확인하세요.')
  if (/^[!/@\\]/.test(line)) throw Error('CLI 단축 명령은 전달할 수 없습니다. 일반 문장으로 시작하세요.')
  return line
}
export function canExport(run) {
  return (
    !!run?.input &&
    !run.input.localOnly &&
    !run.input.localInference &&
    !run.input.automation &&
    !run.input.botId &&
    !run.input.graph?.localOnly
  )
}
function card([id, name, provider, title, glyph], i) {
  return `<section class="st-card" data-slot="${id}" data-state="idle">
 <div class="st-head"><span>${icon(glyph, 15)} ${name}</span><strong>${title}</strong>
 <small class="st-signal">시작 전</small>
 <div class="st-actions">
 ${btn('park', '', 'history', name + ' 현재 CLI 유지 · 새로고침 후 30분 안에 다시 연결')}
 ${btn('interrupt', '', 'pause', name + ' 중단 신호 보내기 (Ctrl+C)')}
 ${btn('close', '', 'stop', name + ' CLI 종료')}
 ${btn('zoom', '', 'fit', name + ' 창 확대 또는 복원')}
 </div></div>
 <div class="st-tty"></div>
 <div class="st-blank"><p>${provider === 'ollama' ? 'Ollama · ' + e(defaultOllamaModel) : provider === 'claude' ? 'Claude Code · 도구 끔' : 'Codex · 읽기 전용'}</p>
 ${btn('start', '시작', 'play', name + ' CLI 시작')}${btn('reconnect','다시 연결','history',name+' 유지한 세션 이어가기')}
 ${provider==='claude'?`<div>${btn('claude-new','대화 기록 시작','chat','Claude Code 전용 대화 기록 시작')}${btn('claude-resume','이전 대화','history','가장 최근에 기록한 Claude Code 대화 열기')}${btn('claude-forget','연결 해제','close','이 브라우저의 대화 참조 지우기')}${btn('claude-list','기록 목록','history','직접 CLI 대화 선택')}${btn('claude-links','역할 기록 관리','history','워크플로우에 저장한 연결 관리')}</div>`:''}</div>
 <footer><small>0${i + 1} · ${e(provider)}</small> <span class="st-info"></span>
 ${btn('transfer', '전달', 'send', name + ' 선택 영역 또는 직접 작성한 내용 전달')}</footer>
 </section>`
}
function layout() {
  return `<header class="st-top">
 <div>${btn('back', '', 'left', '이전 화면으로 돌아가기')}<h1>${logo}라이브 스튜디오</h1><span class="st-pc">이 PC</span></div>
 <div class="st-pick"><select aria-label="워크플로우 실행 선택"></select>${btn('focus', '실행 상세', 'inbox', '질문·변경 검토·승인 열기')}${btn('split','분할 보기','grid')}${btn('canvas', '캔버스', 'flow')}</div>
 </header>
 <div class="dd-grip" role="separator" aria-label="캔버스와 참여 CLI 경계" aria-orientation="vertical" tabindex="0" aria-valuemin="30" aria-valuemax="70"></div>
 <div class="st-work">
 <section class="st-left"><div class="st-tabs">
 <div>${btn('participate', '참여 CLI', 'terminal')}${btn('workflow', '실행 입출력', 'layers')}${btn('cli', '독립 CLI', 'grid')}</div>
 <button type="button" data-studio="native" hidden></button>
 <span class="st-count"></span>
 <button type="button" data-daydream-menu class="tiny" title="명령 팔레트 · Ctrl+K" aria-label="명령 팔레트">⌘</button>
 <button type="button" class="tiny" data-usage-dashboard title="사용량 대시보드">${icon('usage',15)} 사용량</button>
 <button type="button" class="tiny" data-desk="board">결정·업무</button>
 <button type="button" class="tiny" data-desk="history">흐름·복구</button>
 ${btn('all', '모두 시작', 'play', '모두 시작', 'primary')}${btn('end', '모두 종료', 'stop')}
 ${btn('side', '', 'panel', '협업 흐름 열기 또는 접기')}</div>
 <div id="studio-swarm" hidden></div>
 <div class="st-terminal">${profiles.map(card).join('')}</div>
 <div class="st-participants" hidden></div>
  <div class="st-reconnecting ask" role="status" hidden>참여 상태를 다시 확인하고 있습니다. 연결되면 제어가 재개됩니다.</div>
 <div class="st-managed" hidden></div>
 <div class="st-hint"></div>
 </section>
 <div class="st-divider" role="separator" tabindex="0" aria-orientation="vertical" aria-label="협업 흐름 너비"></div>
 <aside class="st-panel" aria-label="실시간 협업"></aside>
 </div>
 <dialog class="st-dialog" aria-labelledby="st-d-title"><h2 id="st-d-title">내용 전달</h2>
 <label>대상<select></select></label>
 <label>보낼 내용<textarea rows="6" autocomplete="off" spellcheck="false" placeholder="선택한 내용이나 추가 지시를 검토하세요."></textarea></label>
 <p></p><div role="alert"></div><footer>${btn('cancel', '취소')}${btn('paste', '초안 놓기', 'send', '초안 놓기', 'primary')}</footer>
 </dialog>`
}
const statusKey = (s) => [s.id, s.state, s.pid, s.reason, s.exit,s.placed,s.submitted].join()
const active = (s) => s.state === 'running' || s.state === 'starting'
// Session leases only return control of an existing process. New conversations,
// including restored histories, always require a fresh launch decision.
export function studioLaunchPermission(provider, lease, ask = text => window.confirm(text)) {
  if (provider !== 'claude' || lease) return {}
  const question = globalThis.document?.documentElement?.lang === 'en'
    ? 'Use your own account. Confirm your right to run Claude Code in this environment under the applicable Anthropic terms. Typed content can be sent to the provider. Continue?'
    : '본인 계정과 이 환경에서 Claude Code를 실행할 권한이 있습니까? 제품 내 실행에 필요한 Anthropic 약관을 확인한 경우에만 시작하세요. 직접 입력한 내용이 전송될 수 있습니다.'
  return ask(question) ? { claudePermission: true } : null
}

export function savedLease(store,key,consumed) {
  let item
  try { item=JSON.parse(store.getItem(key) || 'null') } catch { return }
  if(typeof item?.lease!=='string' || !Number.isFinite(item.expires))return
  if(item.expires>Date.now() && item.lease!==consumed)return item
  try { store.removeItem(key) } catch { /* Browser storage is optional after transfer. */ }
}

// Never hold back one active terminal behind another batch's idle long poll.
// Bound concurrency and use the oldest read first when panes are added.
export function terminalReader({targets,read,receive,expired,interrupted,delay=sleep}) {
  const pending = new Set()
  const order = new WeakMap()
  let seq = 0
  function valid({slot,id,epoch,after}) {
    return slot.id===id && slot.epoch===epoch && slot.cursor===after && slot.state!=='closing'
  }
  async function fetchBatch(ticket, batch) {
    let frames
    try {
      frames=await read(batch.map(({id,after})=>({id,after})))
    } catch(err) {
      if(!pending.has(ticket)) return
      if(err.message!=='TERMINAL_GONE') {
        for(const match of batch) if(valid(match)) interrupted?.(match.slot)
        throw err
      }
      // A combined read fails if even one lease expires. Isolate the stale
      // entry and process successful probes instead of discarding their data.
      if(batch.length>1) {
        const probes=await Promise.allSettled(batch.filter(valid).map(x=>fetchBatch(ticket,[x])))
        const failure=probes.find(x=>x.status==='rejected')
        if(failure) throw failure.reason
      } else if(valid(batch[0])) expired(batch[0].slot)
      return
    }
    if(!pending.has(ticket))return
    for(const frame of frames){
      const match=batch.find(x=>x.id===frame.id && x.after===frame.after)
      if(match && valid(match)) {
        if(frame.expired)expired(match.slot)
        else receive(match.slot,frame)
      }
    }
  }
  function pump(){
    const waiting = new Set([...pending].flat().filter(valid).map(x=>x.slot))
    const queue=targets().filter(s=>s.id && !s.parsing && (active(s)||s.drain) && !waiting.has(s))
      .sort((a,b)=>(order.get(a)||0)-(order.get(b)||0))
    while(queue.length && pending.size<2){
      const batch=queue.splice(0,4).map(slot=>{
        order.set(slot,++seq)
        return {slot,id:slot.id,epoch:slot.epoch,after:slot.cursor}
      })
      pending.add(batch)
      void fetchBatch(batch,batch).then(()=>delay(18),()=>delay(1400)).finally(()=>{
        if(pending.delete(batch))pump()
      })
    }
  }
  return {pump,reset:()=>pending.clear()}
}
// xterm writes asynchronously. Do not offer the previous response until its
// visible lines have been parsed, even if the server already reports Enter.
export function writeTerminalFrame(slot,frame,ready,parsed) {
  const {term,epoch,replayThrough}=slot
  const replayed=replayThrough && frame.cursor>=replayThrough
  const finish=parsed || replayed ? ()=>{
    if(slot.term!==term || slot.epoch!==epoch)return
    if(replayed && slot.replayThrough===replayThrough){
      slot.replayThrough=0
      ready(slot)
    }
    parsed?.()
  } : undefined
  if(frame.data)term.write(Uint8Array.from(atob(frame.data),c=>c.charCodeAt(0)),finish)
}
// Mirror the public conditions in daemon/native-view.ts. The daemon also
// checks its live controller and owner on every request.
export function nativeLiveEligible(run) {
  return !!run?.team?.roles && !!run.attemptId && !run.collected && !run.supersededBy &&
    !run.input?.automation && !run.input?.localInference &&
    (!run.sessionState || run.sessionState === 'open') &&
    (!run.editLease || run.editLease.status === 'collected') &&
    ['queued','running','paused','waiting_hook_approval','waiting_handoff',
      'waiting_tool_approval','preparing'].includes(run.state)
}

// A passive companion for the current tab. Only identifiers cross this
// boundary. The daemon reads the chosen execution or persisted flow version.
export function nativeViewBridge({ post, scope, select, render, toast, later = setTimeout, clear = clearTimeout }) {
  let session
  const valid = (ctx, id) => typeof id === 'string' && (!id ||
    Object.hasOwn(ctx.run?.team?.roles ?? {}, id) ||
    !!(ctx.run ? ctx.run.input?.graph : ctx.graph)?.nodes?.some(node => node.id === id))
  function context() {
    const s = scope()
    if (!s?.owner) return
    if (s.run) {
      if (!s.run.team?.roles || !s.run.id || s.flowId !== undefined || s.version !== undefined) return
    } else if (!s.flowId || !Number.isSafeInteger(s.version) || s.version < 1 || !s.graph?.nodes?.length) return
    return { ...s, selected: valid(s, s.selected) ? s.selected : '' }
  }
  function matches(s, ctx) {
    return session === s && !!ctx && !ctx.history && s.owner === ctx.owner &&
      s.source.runId === ctx.run?.id && s.source.flowId === ctx.flowId && s.source.version === ctx.version
  }
  async function release(s, notify = false) {
    if (!s.view) return
    try {
      await post('/studio/native/close', { owner: s.owner, view: s.view })
    } catch (error) {
      if (notify && !session && error.message !== 'NATIVE_VIEW_EXPIRED')
        toast('네이티브 실행 창의 종료를 확인하지 못했습니다. 창에서 직접 닫아 주세요.')
    }
  }
  function stop(notify = false) {
    const s = session
    if (!s) return
    session = undefined
    clear(s.timer)
    void release(s, notify)
  }
  function refresh() {
    const ctx = context()
    if (session && !matches(session, ctx)) stop()
    if (session && ctx.selected !== session.observed) {
      session.observed = ctx.selected
      session.sequence++
    }
    render(!ctx ? 'hidden' : ctx.history ? 'history' :
      !session ? 'idle' : session.view ? 'active' : 'opening')
    return ctx
  }
  function fail(s, reason) {
    if (session !== s) return
    stop()
    refresh()
    toast(message(Object.hasOwn(reasons, reason) ? reason : 'NATIVE_VIEW_UNAVAILABLE'))
  }
  async function poll(s) {
    if (session !== s) return
    const ctx = refresh()
    if (!matches(s, ctx)) return
    const { owner, source, view, sequence } = s
    const { selected } = ctx
    const body = { owner, ...source, selected, protocol: 2 }
    const change = selected !== s.ack
    s.timer = later(() => fail(s, 'NATIVE_VIEW_TIMEOUT'), 8000)
    try {
      const reply = view
        ? await post('/studio/native/sync', { ...body, view, change })
        : await post('/studio/native/open', body)
      clear(s.timer)
      if (!view && typeof reply?.view === 'string' && reply.view) s.view = reply.view
      if (session !== s) {
        // A cancelled launch can finish after the user changes runs or closes Studio.
        if (!view) void release(s)
        return
      }
      const now = refresh()
      if (!matches(s, now)) return
      if (!view) {
        if (!s.view || reply.protocol !== 2) return fail(s, 'NATIVE_VIEW_PROTOCOL')
        s.ack = selected
      } else {
        if (!Number.isSafeInteger(reply?.revision) || reply.revision < 0 || !valid(now, reply.selected))
          return fail(s, 'NATIVE_VIEW_PROTOCOL')
        if (reply.revision >= s.revision) {
          s.revision = reply.revision
          // Account for the value already sent, even if another click arrived
          // during the request. Never apply a late reply over that newer choice.
          s.ack = selected
          if (sequence === s.sequence && reply.selected && reply.selected !== selected) {
            if (select(source.runId ?? source.flowId, reply.selected) !== false) s.ack = reply.selected
          }
        }
      }
      if (session === s) s.timer = later(() => void poll(s), 350)
    } catch (error) {
      fail(s, error.message)
    }
  }
  function toggle() {
    if (session) {
      stop(true)
      refresh()
      return
    }
    const ctx = refresh()
    if (ctx && !ctx.history) {
      const source = ctx.run ? { runId: ctx.run.id } : { flowId: ctx.flowId, version: ctx.version }
      session = { owner: ctx.owner, source, observed: ctx.selected, sequence: 0, revision: -1 }
      void poll(session)
    }
  }
  return { refresh, toggle, stop }
}

export function createStudio({ root, get, post, toast, current, runs, focus, canvas, pick, selection, viewed, viewAttempt, drafting, dock, events:onEvents }) {
  let docked=false, selectedRole='', releaseGrip
  const $ = (q) => root.querySelector(q),
    button = (k) => $(`[data-studio="${k}"]`)
  let owner = crypto.randomUUID(),
    orch,
    run,
    live,
    returnTo,
    dialogFrom,
    seq = 0,
    mode = 'cli',
    paneKey = '',
    optionsKey = '',
    zoom = '',
    events = []
  let participants
  const native = nativeViewBridge({
    post, toast,
    select(id, role) {
      if (root.querySelector('dialog[open]')) return false
      // Highlight only. Never redirect a PC keyboard to another PTY or leave
      // it attached to an old role when the user returns from the viewer.
      const active = root.ownerDocument.activeElement
      const card = active?.closest('[data-part-role]')
      if (card && root.contains(card) && card.dataset.partRole !== role && active.closest('.st-tty'))
        active.blur()
      pickRole(id, role, true)
    },
    scope() {
      if (!nativeLiveEligible(run) || root.hidden || mode === 'cli' || drafting() || current()?.id !== run.id) return
      const history = Object.keys(run.team.roles).some(role => !!viewed?.(run.id, role))
      return { owner, run, selected: selectedRole, history }
    },
    render(state) {
      const el = button('native')
      if (!el || el.dataset.phase === state) return
      el.dataset.phase = state
      el.hidden = state === 'hidden'
      el.disabled = state === 'history'
      el.setAttribute('aria-pressed', String(state === 'active'))
      const label = state === 'active' ? '네이티브 창 닫기' :
        state === 'opening' ? '창 열기 취소' : '네이티브 창 · 읽기 전용'
      el.title = state === 'history' ? '과거 회차와 고정 화면에서는 열 수 없습니다. 현재 회차로 돌아오세요.' :
        label + ' · 이 PC에서 선택한 역할을 동기화합니다. CLI 입력이나 실행 제어는 제공하지 않습니다.'
      el.setAttribute('aria-label', el.title)
      el.textContent = label
    },
  })
  const linked = new Map()
  const owns = (s) => (s.target ? linked.get(s.target.call) : slots.get(s.role)) === s
  const slots = new Map(),
    transfers = []
  function update() {
    orch?.update({
      run,
      transfers: [...transfers],
      sessions: [...slots.values()]
        .filter((s) => s.id || s.state !== 'idle')
        .map(({ id, provider, role, state, model }) => ({ id, provider, role, state, model })),
    })
  }
  const paintSwarm=swarmPanel(id=>{
    if(!run?.team)return
    if(mode!=='participate')showMode('participate')
    pickRole(run.id,id)
  })
  function syncSwarm(){
    const host=$('#studio-swarm')
    if(!host)return
    host.hidden=docked||mode==='cli'||!run?.team
    if(!host.hidden)paintSwarm(host,{run,live,selected:selectedRole,compact:true})
  }
  function sync() {
    if (root.hidden || !orch) return
    const rows = runs()
    const key = JSON.stringify(rows.map((r) => [r.id, r.state]))
    const selected = drafting() ? null : rows.find(r=>r.id===current()?.id)||null
    if (key !== optionsKey) {
      optionsKey = key
      $('.st-pick select').innerHTML = rows.length
        ? '<option value="" disabled>실행 선택</option>'+rows
            .map(
              (r) =>
                `<option value="${e(r.id)}">${e(r.id.slice(0,8))} · ${label(r.state)} · ${e(filename(r.input.dir))} · ${e(r.input.goal?.slice(0, 50))}</option>`,
            )
            .join('')
        : '<option>워크플로우 실행 없음</option>'
      button('focus').disabled = $('.st-pick select').disabled = !rows.length
    }
    const changed=selected?.id !== run?.id
    if (changed) {
      live = null
      setWaiting(!!selected?.team)
      selectedRole=''
      if($('.st-dialog').open) $('.st-dialog').close()
    }
    run = selected
    $('.st-pick select').value = run?.id||''
    button('focus').disabled=!run
    button('split').hidden=!run?.input?.graph
    if(changed && docked) setDock(!!run?.input?.graph)
    const review =
      run?.questionId || Object.values(run?.team?.roles || {}).some((x) => x.questionId)
        ? '질문에 답하기'
        : {
            waiting_tool_approval: '검사 허용 검토',
            waiting_hook_approval: '훅 검토',
            waiting_approval: '변경 검토·승인',
            waiting_selection: '후보 선택',
            waiting_question: '질문에 답하기',
            recovery_required: '복구 검토',
          }[run?.state]
    const action = review || (run?.state === 'applied' ? '변경·Undo' : '실행 상세')
    if (button('focus').dataset.studioLabel !== action) {
      button('focus').dataset.studioLabel = action
      button('focus').innerHTML = icon('inbox', 15) + action
      button('focus').classList.toggle('primary', !!review)
    }
    button('focus').setAttribute('aria-label', action)
    update()
    if (mode === 'workflow') paintIO()
    participants?.sync(run, live)
    if(changed && run)follow(run.id,selection())
    native.refresh()
    syncSwarm()
  }
  function follow(id,role,observer=false){
    if(root.hidden||!run||id!==run.id)return
    selectedRole=role||''
    native.refresh()
    syncSwarm()
    if(mode==='cli' && docked)showMode('participate')
    const agent=Object.hasOwn(run.team?.roles||{},selectedRole)?selectedRole:''
    participants?.focusRole(agent, observer)
    orch?.focusRole(selectedRole)
    highlightIO()
  }
  function setWaiting(waiting){
    const area=$('.st-participants')
    area.inert=waiting
    $('.st-reconnecting').hidden=!waiting||mode!=='participate'
    if(waiting && area.querySelector('dialog[open]'))area.querySelector('dialog').close()
  }
  function pickRole(id,role,observer=false){
    if(!run||id!==run.id||(!Object.hasOwn(run.team?.roles||{},role)&&!run.input.graph?.nodes.some(n=>n.id===role)))return
    pick(id,role)
    follow(id,role,observer)
  }
  function highlightIO(){
    for(const row of root.querySelectorAll('.st-managed article')){
      row.parentElement.classList.toggle('dd-current',row.dataset.key===selectedRole)
    }
  }
  function paintIO() {
    const key = [
      run?.id,
      run?.latestCursor,
      run?.stateVersion,
      live?.revision,
      live?.events?.at(-1)?.seq,
    ].join('|')
    if (key === paneKey) return
    paneKey = key
    const grid = $('.st-managed'),
      m = flowModel({ run, live, allNodes:true })
    const prev = new Map(
      [...grid.querySelectorAll('article')].map((a) => [
        a.dataset.key,
        a.scrollHeight - a.scrollTop - a.clientHeight < 12 ? -1 : a.scrollTop,
      ]),
    )
    events = m.events
    grid.innerHTML = run
      ? m.roles
          .map((r) => {
            const entries = events
              .map((x, i) =>
                x.role === r.id
                  ? `<div>
      <header><b>${e({ send: '받은 지시', reply: '응답', step: '진행', check: '검사', error: '오류', instruct: '지시 예약', waiting: '배정 대기', clear: '예약 취소' }[x.kind] || x.kind)}</b>
      ${x.attempt?'시도 '+e(x.attempt.slice(0,8)):''}
      ${stamp(x.at)} ${x.bytes ? size(x.bytes) : ''}
      ${canExport(run) && x.text ? btn('copy-' + i, '', 'send', '이 내용을 CLI로 전달') : ''}</header>
      <p>${e(x.text) || label(x.state)}</p>
      ${x.files?.length ? `<code>${x.files.map(e).join(' · ')}</code>` : ''}</div>`
                  : '',
              )
              .join('')
            return `<section data-status="${e(r.state)}"><div class="st-head"><span>${e(r.name)}</span><strong>${e(providers[r.provider] || r.provider)} ${e(r.model)}</strong><small>${label(r.state)}</small></div>
      <article data-key="${e(r.id)}">${entries || `<p>${e((run.team ? run.team.roles[r.id]?.summary : run.summary) || '기록된 입출력이 없습니다.')}</p>`}</article></section>`
          })
          .join('')
      : `<section class="st-none">${icon('flow', 32)}<h2>캔버스에서 워크플로우를 시작하세요</h2><p>실행을 선택하면 에이전트별 지시, 응답, 검사와 전달 파일이 여기에 표시됩니다.</p>${btn('canvas', '캔버스로 이동', 'flow')}</section>`
    highlightIO()
    for (const a of grid.querySelectorAll('article')) {
      const top = prev.get(a.dataset.key)
      a.scrollTop = top >= 0 ? top : a.scrollHeight
    }
  }
  function showMode(value) {
    mode = value
    native.refresh()
    syncSwarm()
    const cli = mode === 'cli'
    $('.st-terminal').hidden = !cli
    $('.st-managed').hidden = mode !== 'workflow'
    $('.st-participants').hidden = mode !== 'participate'
    $('.st-reconnecting').hidden=mode!=='participate'||!$('.st-participants').inert
    for (const name of ['all', 'end']) button(name).hidden = !cli
    for (const name of ['cli', 'workflow', 'participate'])
      button(name).setAttribute('aria-pressed', String(mode === name))
    $('.st-count').hidden = !cli
    $('.st-hint').textContent = cli
      ? '별도 임시 폴더의 직접 세션입니다. 로그인·권한 변경·비밀 입력은 피하세요. 선택 후 전달하면 초안만 놓입니다.'
      : '워크플로우의 실제 지시·응답 요약과 파일 목록입니다. 일시정지는 다음 모델 호출부터 적용됩니다.'
    if(cli && docked)setDock(false)
    $(cli ? '[data-orch-channel="cli"]' : '[data-orch-channel="run"]')?.click()
    if(!cli && run?.input?.graph && sessionStorage.ddDock===run.id && !docked)setDock(true)
    if(!cli)orch?.focusRole(selectedRole)
    if (mode === 'participate') {
      $('.st-hint').textContent =
        '참여 CLI는 해당 노드의 실제 터미널입니다. 전송과 결과 채택은 직접 합니다. 자동 실행은 공개 진행 기록과 중단 후 재호출을 지원합니다.'
      participants?.sync(run, live)
      for (const s of linked.values()) scheduleFit(s)
    } else if (!cli) paintIO()
    else for (const s of slots.values()) scheduleFit(s)
  }
  function refreshCard(s) {
    if (s.target) {
      participants?.refresh(s)
      return
    }
    const { node, state } = s
    if(state==='running' && s.pendingHistory && s.role==='test') {
      try{localStorage.setItem('daydream.owner.claude',s.pendingHistory)}
      catch{toast('브라우저에 대화 연결을 보관할 수 없습니다.')}
      delete s.pendingHistory
    } else if(['failed','closing','exited'].includes(state)) delete s.pendingHistory
    node.dataset.state = state
    node.querySelector('.st-signal').textContent = names[state]
    node.querySelector('.st-info').textContent = s.readLost
      ? '출력 연결 복구 중 · 입력 대기'
      : s.reason
      ? message(s.reason)
      : state === 'running'
        ? `PID ${s.pid}  ·  ${s.term.cols}×${s.term.rows}`
        : s.exit !== undefined
          ? 'exit ' + s.exit
          : ''
    node.querySelector('.st-blank').hidden = !!s.term
    const foot = node.querySelector('footer')
    foot.querySelector('[data-studio="start"]')?.remove()
    if (s.term && !active(s) && state !== 'closing')
      foot.insertAdjacentHTML('beforeend', btn('start', '재시작', 'play', titleOf(s.role) + ' 재시작'))
    node.querySelector('[data-studio="start"]')?.toggleAttribute('disabled', active(s) || state === 'closing')
    node.querySelector('[data-studio="close"]').disabled = !(s.id || active(s)) || state === 'closing'
    node.querySelector('[data-studio="interrupt"]').disabled = state !== 'running' || !!s.readLost
    node.querySelector('[data-studio="transfer"]').disabled = !s.term
    const all = [...slots.values()]
    const running = all.filter((x) => x.state === 'running').length
    document.body.classList.toggle('studio-connected', all.some(active))
    $('.st-count').textContent = running + ' / 4 연결'
    button('all').disabled = all.every(active) || all.some((x) => x.state === 'closing')
    button('end').disabled = !all.some((x) => x.term || active(x))
  }
  function scheduleFit(s) {
    clearTimeout(s.fitTimer)
    s.fitTimer = setTimeout(async () => {
      if (!s.term || !s.node.offsetWidth || !s.node.querySelector('.st-tty').offsetWidth) return
      const d = s.fit.proposeDimensions()
      if (!d || !Number.isFinite(d.cols) || !Number.isFinite(d.rows)) return
      const cols = Math.min(420, Math.max(20, d.cols)),
        rows = Math.min(190, Math.max(6, d.rows))
      if (cols !== s.term.cols || rows !== s.term.rows) s.term.resize(cols, rows)
      if (s.id && s.state === 'running' && (s.cols !== cols || s.rows !== rows) && !s.resizing) {
        const id = s.id, epoch = s.epoch
        s.resizing = true
        try {
          await post('/studio/resize', { owner, id, cols, rows })
          if (s.id === id && s.epoch === epoch) {
            s.cols = cols
            s.rows = rows
            refreshCard(s)
          }
        } catch (err) {
          if (s.id === id && s.epoch === epoch) toast(message(err.message))
        } finally {
          if (s.id === id && s.epoch === epoch && s.term) {
            s.resizing = false
            if (cols !== s.term.cols || rows !== s.term.rows) scheduleFit(s)
          }
        }
      }
    }, 70)
  }
  function record(kind, from, to, text, bytes) {
    transfers.push({
      seq: ++seq,
      at: new Date().toISOString(),
      kind,
      from: [from],
      to,
      text,
      role: to,
      files: [],
      bytes,
    })
    if (transfers.length > 120) transfers.shift()
    update()
  }
  function write(s, data) {
    if (s.historyView) return Promise.reject(Error('현재 회차로 복귀한 뒤 입력하세요.'))
    if (s.readLost) return Promise.reject(Error('출력 연결 복구 중 · 입력 대기'))
    if (!data || s.state !== 'running' || s.blocked || s.parking) return Promise.reject(Error('TERMINAL_CLOSED'))
    if (data.length > 8192) return Promise.reject(Error('한 번에 8,192자 이내로 입력하세요.'))
    const id = s.id,
      epoch = s.epoch,
      sequence = ++s.sequence
    const send = async () => {
      if (s.epoch !== epoch || s.id !== id || s.state !== 'running' || s.blocked) throw Error('TERMINAL_CLOSED')
      try {
        await post('/studio/input', { id, owner, sequence, data })
      } catch (err) {
        if (s.id === id && s.epoch === epoch) {
          s.blocked = true
          s.reason = 'TERMINAL_STALE'
          s.term.options.disableStdin = true
          refreshCard(s)
        }
        throw err
      }
    }
    const sending = s.tail.then(send)
    s.tail = sending.catch(() => {})
    return sending
  }
  function reconnecting(s,value) {
    if (!s.term || s.parking || !!s.readLost===value) return
    s.readLost=value
    s.term.options.disableStdin=value || s.state!=='running' || !!s.blocked || !!s.historyView
    refreshCard(s)
    if (!value) scheduleFit(s)
  }
  const reader = terminalReader({
    targets:()=>[...linked.values(), ...slots.values()],
    read:cursors=>post('/studio/read',{owner,cursors,partial:true}),
    interrupted:s=>reconnecting(s,true),
    expired(s){
      if(s.parking)return
      s.state='failed'
      s.readLost=false
      s.id=null
      s.drain=false
      s.reason='TERMINAL_GONE'
      if(s.term)s.term.options.disableStdin=true
      refreshCard(s)
      update()
    },
    receive(s,frame){
      if(!s.term || !owns(s))return
      const before=statusKey(s)
      for(const key of ['pid','state','exit','reason'])s[key]=frame[key]
      if(s.target){
        s.placed ||= !!frame.placed
        s.submitted ||= !!frame.submitted
      }
      if(s.blocked)s.reason='TERMINAL_STALE'
      s.cursor=frame.cursor
      s.drain=!active(s) && !!frame.data
      if(frame.skipped){
        s.gap=true
        s.term.reset()
        refreshCard(s)
        toast('출력 버퍼를 초과해 최근 화면부터 표시합니다.')
      }
      // Allow one unparsed batch per terminal. A slow, backgrounded xterm
      // cannot fill the browser's heap or stall the other terminals.
      if (frame.data) {
        s.parsing=true
        writeTerminalFrame(s,frame,refreshCard,()=>{
          s.parsing=false
          if(!frame.more) reconnecting(s,false)
          reader.pump()
        })
      } else if (!frame.more) reconnecting(s,false)
      if(statusKey(s)!==before){
        s.term.options.disableStdin=s.state!=='running' || s.blocked || !!s.parking || !!s.readLost || !!s.historyView
        refreshCard(s)
        scheduleFit(s)
        update()
      }
    },
  })

  async function close(s) {
    if (s.state === 'closing') return
    const id = s.id
    s.epoch++
    s.state = 'closing'
    s.parking = false
    s.id = null
    s.drain = false
    clearTimeout(s.fitTimer)
    s.observer?.disconnect()
    s.term?.dispose()
    s.term = null
    s.node.querySelector('.st-tty').replaceChildren()
    refreshCard(s)
    if (id)
      await post('/studio/close', { owner, id }).catch((err) => {
        if (err.message !== 'TERMINAL_GONE') toast(message(err.message))
      })
    if (!owns(s)) return
    Object.assign(s, { state: 'idle', pid: undefined, reason: undefined, exit: undefined })
    refreshCard(s)
    update()
  }
  const leaseName=s=>'daydream.parked.'+s.role
  async function start(s,lease,conversation,ticket,confirmed) {
    if(typeof lease!=='string')lease=undefined
    if (active(s) || s.state === 'closing' || s.launching) return
    const permission = confirmed ?? studioLaunchPermission(s.provider, lease)
    if (!permission) return
    if (s.id || s.term) await close(s)
    if (!owns(s) || active(s)) return
    const epoch = ++s.epoch,
      who = owner
    Object.assign(s, {
      state: 'starting',
      placed:false,
      submitted:false,
      replayThrough:0,
      readLost:false,
      parsing:false,
      gap:false,
      cursor: 0,
      tail: Promise.resolve(),
      sequence: 0,
      blocked: false,
      resizing: false,
      reason: undefined,
    })
    refreshCard(s)
    update()
    try {
      const {
        default: { Terminal, FitAddon },
      } = await import('./xterm-vendor.js')
      if (s.epoch !== epoch) return
      const tty = s.node.querySelector('.st-tty')
      const t = (s.term = new Terminal({
        cols: 70,
        rows: 18,
        fontFamily: 'Consolas, "Cascadia Mono", monospace',
        fontSize: 13,
        lineHeight: 1.14,
        cursorBlink: true,
        scrollback: 1500,
        allowProposedApi: false,
        disableStdin: true,
        theme: {
          background: '#101317',
          foreground: '#e0e4eb',
          cursor: '#a5e4cf',
          selectionBackground: '#41556e',
          black: '#1d232e',
          brightBlack: '#939fb1',
          blue: '#89b4fa',
          cyan: '#77dbcd',
          green: '#a7e3af',
          yellow: '#eaca8d',
          red: '#ffa29c',
          magenta: '#caa5fa',
        },
      }))
      s.fit = new FitAddon()
      t.loadAddon(s.fit)
      for (const n of [0, 1, 2, 8, 52]) t.parser.registerOscHandler(n, () => true)
      t.onData((data) => {
        if (s.epoch !== epoch || s.state !== 'running') return
        write(s, data)
          .then(() => {
            if (data === '\r' && s.epoch === epoch) {
              if (s.target) {
                if (s.placed) {
                  s.submitted = true
                  refreshCard(s)
                }
              } else record('input', 'user', s.role, 'Enter 키 입력 · 내용 비공개')
            }
          })
          .catch((err) => {
            if (s.epoch === epoch) toast(message(err.message))
          })
      })
      t.open(tty)
      t.textarea?.setAttribute(
        'aria-label',
        (s.target ? s.display + ' 참여 CLI' : titleOf(s.role) + ' CLI') + ' 직접 입력',
      )
      const d = s.fit.proposeDimensions()
      const cols = Math.min(420, Math.max(20, d?.cols || 70)),
        rows = Math.min(190, Math.max(6, d?.rows || 18))
      t.resize(cols, rows)
      s.observer = new ResizeObserver(() => scheduleFit(s))
      s.observer.observe(tty)
      refreshCard(s)
      // The server returns the existing console for repeated starts. Keep the
      // launch serialized until cancelled starts have released that process.
      s.launching=true
      let launched
      try{
        const options = { owner: who, cols, rows, ...permission, ...(lease?{lease}:{}), ...(conversation?{conversation}:{}) }
        launched=s.target
          ? await post(lease?'/studio/reattach':'/studio/attach', { ...options, target: s.target, ...(ticket?{ticket}:{}) })
          : await post(lease?'/studio/reconnect':'/studio/start', { ...options, role: s.role })
        if (s.epoch !== epoch || !owns(s)) {
          await post('/studio/close', { owner: who, id: launched.id }).catch(() => {})
          return
        }
      }finally{s.launching=false}
      Object.assign(s, launched, { sequence: launched.input })
      try{
        if(s.target&&ticket)sessionStorage.removeItem('daydream.role-history.'+s.target.call)
        if(lease)savedLease(sessionStorage,s.target?'daydream.role.'+s.target.call:leaseName(s),lease)
      }catch{ /* An unavailable browser store must not orphan a live PTY. */ }
      if((conversation||(s.target&&lease))&&launched.conversationRef){
        if(s.target)s.roleConversation=launched.conversationRef
        else s.pendingHistory=launched.conversationRef
      }
      else if(s.target)delete s.roleConversation
      t.options.disableStdin = s.state !== 'running'||!!s.historyView
      refreshCard(s)
      update()
      scheduleFit(s)
      reader.pump()
    } catch (err) {
      if (s.epoch !== epoch) return
      // An exited CLI can invalidate a lease before its nominal expiry. Clear
      // only that receipt so the next session is not barred from parking.
      if(lease && err.message==='TERMINAL_GONE'){
        try {savedLease(sessionStorage,s.target?'daydream.role.'+s.target.call:leaseName(s),lease)}catch{}
      }
      if(s.id){
        await close(s)
        if(s.epoch!==epoch+1||s.state!=='idle')return
      }else{
        clearTimeout(s.fitTimer)
        s.observer?.disconnect()
        s.term?.dispose()
        s.term=null
        s.node.querySelector('.st-tty').replaceChildren()
      }
      if(!owns(s))return
      s.state = 'failed'
      s.reason = err.message
      refreshCard(s)
      update()
      toast(message(err.message))
    }
  }
  function draft(role, text, fromRun = false) {
    const dialog = $('.st-dialog')
    dialogFrom = {
      role,
      runId: fromRun ? run.id : null,
      selected: run?.id,
      targets: new Map([...slots].map(([id, s]) => [id, {id:s.id,epoch:s.epoch}])),
    }
    const choices = profiles
      .filter(([id]) => id !== role || fromRun)
      .map(
        ([id, name, , title]) =>
          `<option value="${id}" ${slots.get(id).state !== 'running' ? 'disabled' : ''}>${name} · ${title}${slots.get(id).state !== 'running' ? ' (연결 안 됨)' : ''}</option>`,
      )
    if (!fromRun && live?.controllable && live?.editable?.length)
      choices.push('<option value="workflow">워크플로우 · 대기 중인 역할</option>')
    dialog.querySelector('select').innerHTML = choices.join('')
    dialog.querySelector('h2').textContent = (fromRun ? '실행 기록' : titleOf(role)) + '에서 전달'
    dialog.querySelector('textarea').value = text || ''
    dialog.querySelector('[role="alert"]').textContent = ''
    dialog.showModal()
    dialog.querySelector('textarea').focus()
    explain()
  }
  function explain() {
    const target = $('.st-dialog select').value
    button('paste').disabled = !target
    $('.st-dialog p').textContent = !target
      ? '받을 CLI를 먼저 시작하거나 대기 중인 실행을 선택하세요.'
      : target === 'workflow'
        ? '오른쪽에서 받을 노드와 지시를 확인한 후 직접 등록하세요.'
        : '받을 CLI에 일반 입력창이 열려 있는지 확인하세요. 한 줄로 붙여넣고 Enter는 직접 누릅니다. 인증·권한 화면에서는 사용하지 마세요.'
  }
  async function paste() {
    const dest = $('.st-dialog select').value,
      dialog = $('.st-dialog'),source=dialogFrom
    button('paste').disabled = true
    try {
      const text = transferLine(dialog.querySelector('textarea').value)
      const { role, runId, selected, targets } = source
      if (runId && (runId !== run?.id || !canExport(run))) throw Error('현재 기록은 옮길 수 없습니다.')
      if (dest === 'workflow') {
        if (selected !== run?.id) throw Error('선택한 실행이 바뀌었습니다. 전달 대상을 다시 확인하세요.')
        if (!orch.draft(role, text)) throw Error('대기 중인 역할이나 기존 초안을 확인하세요.')
        panel(true)
        dialog.close()
        $('.orch-editor textarea')?.focus()
        return
      }
      const target = slots.get(dest)
      if (target?.state !== 'running' || target.blocked || targets.get(dest)?.id !== target.id || targets.get(dest)?.epoch!==target.epoch)
        throw Error('대상 연결이 바뀌었습니다. 다시 확인하세요.')
      // Never forward Enter, terminal escapes, OSC links or multi-line paste sequences.
      await write(target, text)
      if(!dialog.open||source!==dialogFrom||!owns(target)||target.epoch!==targets.get(dest).epoch)return
      record(
        'transfer',
        runId ? 'host' : role,
        dest,
        '입력 초안 · ' + text,
        new TextEncoder().encode(text).length,
      )
      dialog.close()
      showMode('cli')
      if (zoom && zoom !== dest) expand(dest)
      target.node.scrollIntoView({ block: 'nearest' })
      target.term.focus()
      toast('입력 초안을 놓았습니다. 대상 CLI에서 검토 후 Enter를 누르세요.')
    } catch (err) {
      if(dialog.open&&source===dialogFrom)dialog.querySelector('[role="alert"]').textContent = message(err.message)
    } finally {
      if(dialog.open&&source===dialogFrom)button('paste').disabled = false
    }
  }
  function panel(on) {
    $('.st-work').classList.toggle('st-wide', !on)
    button('side').setAttribute('aria-pressed', String(on))
  }
  function expand(role) {
    zoom = role === zoom ? '' : role
    $('.st-terminal').classList.toggle('st-max', !!zoom)
    for (const s of slots.values()) {
      s.node.hidden = !!zoom && zoom !== s.role
      s.node.querySelector('[data-studio="zoom"]').setAttribute('aria-pressed', String(s.role === zoom))
      scheduleFit(s)
    }
  }
  function setDock(on){
    docked=!!(on && run?.input?.graph)
    if(docked){
      canvas()
      sessionStorage.ddDock=run.id
    }else if(mode!=='cli')sessionStorage.removeItem('ddDock')
    document.body.classList.toggle('dd-split',docked)
    document.querySelector('#canvas').inert=!docked
    button('split').setAttribute('aria-pressed',String(docked))
    button('split').innerHTML=icon('grid',15)+(docked?'CLI 전체':'분할 보기')
    dock(docked)
    syncSwarm()
    panel(!docked)
    if(docked && live)onEvents(live)
  }
  function hide() {
    if(root.hidden)return
    native.stop()
    if(docked)setDock(false)
    sessionStorage.removeItem('ddDock')
    document.body.classList.remove('studio-open')
    for (const el of document.querySelectorAll('#shell,#canvas')) el.inert = false
    root.hidden = true
    orch?.destroy()
    orch = null
    returnTo?.focus()
  }
  function reset() {
    if (!orch && !slots.size) return
    releaseGrip?.()
    releaseGrip = undefined
    reader.reset()
    for (const s of slots.values()) void close(s)
    participants?.dispose()
    participants = undefined
    slots.clear()
    document.body.classList.remove('studio-connected')
    transfers.length = 0
    hide()
    zoom = ''
    seq = 0
    run = null
    live = null
    owner = crypto.randomUUID()
    events = []
    root.replaceChildren()
  }
  function open(preferLive = false,focusRole) {
    if(!root.hidden)return hide()
    if(!current()&&!drafting()&&runs().length)pick(runs()[0].id)
    returnTo = document.activeElement
    document.body.classList.add('studio-open')
    for (const el of document.querySelectorAll('#shell,#canvas')) el.inert = true
    root.hidden = false
    if (!slots.size) {
      root.innerHTML = layout()
      button('side').setAttribute('aria-keyshortcuts', 'F10')
      participants = createParticipants({
        root: $('.st-participants'),
        pick:pickRole,
        viewed,
        viewAttempt,
        linked,
        owner,
        start,
        close,
        write,
        post,
        toast,
        scheduleFit,
        canvas: () => {
          hide()
          return canvas()
        },
      })
      for (const [role, , provider] of profiles) {
        const node = $(`[data-slot="${role}"]`)
        const s = {
          role,
          provider,
          node,
          model: role === 'plan' ? defaultOllamaModel : undefined,
          state: 'idle',
          epoch: 0,
        }
        slots.set(role, s)
        refreshCard(s)
      }
      $('.st-dialog').addEventListener('close', () => {
        if ($('.st-dialog')) $('.st-dialog textarea').value = ''
        dialogFrom = null
      })
      setupDivider()
      releaseGrip = setupGrip($('.dd-grip'))
      $('.st-managed').addEventListener('click',event=>{
        const row=event.target.closest('section')?.querySelector('article')
        if(row)pickRole(run?.id,row.dataset.key)
      })
      panel(true)
    }
    orch = createOrchestration({
      root: $('.st-panel'),
      readOnly:()=>!!viewed?.(run?.id,selectedRole),
      viewAttempt:(id,key,attempt)=>{
        if(run?.id!==id)return
        showMode('participate')
        viewAttempt?.(id,key,attempt)
      },
      get,
      post,
      toast,
      onEvents: (data) => {
        if(data?.runId!==run?.id)return
        setWaiting(false)
        live = data
        onEvents(data)
        participants?.sync(run, live)
        syncSwarm()
        if (mode === 'workflow') paintIO()
      },
      pick:pickRole,
      onUnavailable:id=>{if(id===run?.id)setWaiting(true)},
    })
    optionsKey = ''
    paneKey = ''
    run = drafting()?null:current()
    setWaiting(!!run?.team)
    if (live?.runId !== run?.id) live = null
    sync()
    showMode(run?.team ? 'participate' : preferLive && run ? 'workflow' : 'cli')
    setDock(!!run?.input?.graph)
    if(run) pickRole(run.id,focusRole||selection())
    if(run && !selectedRole)follow(run.id,selection())
    button('back').focus()
  }
  function setupDivider() {
    const divider = $('.st-divider')
    const resize = (value) => {
      const n = Math.round(Math.max(350, Math.min(value, window.innerWidth * 0.58)))
      $('.st-work').style.setProperty('--st-side', n + 'px')
      divider.setAttribute('aria-valuenow', n)
    }
    divider.onpointerdown = (ev) => divider.setPointerCapture(ev.pointerId)
    divider.onpointermove = (ev) => {
      if (divider.hasPointerCapture(ev.pointerId)) resize(window.innerWidth - ev.clientX)
    }
    divider.onkeydown = (ev) => {
      if (['ArrowLeft', 'ArrowRight'].includes(ev.key))
        resize($('.st-panel').offsetWidth + (ev.key === 'ArrowLeft' ? 25 : -25))
    }
  }
  async function act(key, s) {
    switch (key) {
      case 'native':
        return native.toggle()
      case 'split': {
        const on=!docked
        if(mode==='cli')showMode('participate')
        setDock(on)
        return
      }
      case 'back':
        return hide()
      case 'focus':
        hide()
        return focus(run.id)
      case 'canvas':
        hide()
        return canvas()
      case 'side':
        return panel($('.st-work').classList.contains('st-wide'))
      case 'all': {
        const pending = [...slots.values()].filter(s => !active(s) && s.state !== 'closing' && !s.launching)
        const permissions = pending.map(s => studioLaunchPermission(s.provider))
        if (permissions.includes(null)) return
        return Promise.all(pending.map((s, i) => start(s, undefined, undefined, undefined, permissions[i])))
      }
      case 'end':
        return Promise.all([...slots.values()].map(close))
      case 'start':
        return start(s)
      case 'park': {
        if(!s?.id||s.target||s.state!=='running')return toast('실행 중인 직접 CLI를 선택하세요.')
        const key=leaseName(s)
        const prior=savedLease(sessionStorage,key)
        if(prior?.expires>Date.now())return toast('이 역할에 유지 중인 세션이 있습니다. 먼저 다시 연결하세요.')
        if(!confirm('CLI는 계속 실행됩니다. 이 탭에서 새로고침한 뒤 30분 안에 다시 연결할 수 있습니다. 탭을 닫거나 PC 데몬을 종료하면 이어갈 수 없습니다. 유지할까요?'))return
        sessionStorage.setItem(key,'{}')
        if(!await parkConsole(s,id=>post('/studio/park',{owner,id}),lease=>sessionStorage.setItem(key,JSON.stringify(lease)),close))return
        toast('세션을 유지합니다. 다시 연결을 누르면 이어집니다.')
        return
      }
      case 'claude-list':
      case 'claude-links': {
        const ref=await conversationPicker({post,owner,manage:key==='claude-links',toast})
        if(ref&&!active(s)&&slots.get(s.role)===s)return start(s,undefined,{mode:'resume',ref,consent:true})
        return
      }
      case 'claude-forget':
        localStorage.removeItem('daydream.owner.claude')
        if(s)delete s.pendingHistory
        return toast('브라우저의 대화 연결을 지웠습니다. Claude Code의 기록은 별도로 관리하세요.')
      case 'claude-new':
      case 'claude-resume': {
        const resume=key==='claude-resume', ref=localStorage.getItem('daydream.owner.claude')
        if(resume&&!ref)return toast('이 브라우저에서 기록을 시작한 대화가 없습니다.')
        if(!confirm((resume?'최근에 기록한 대화를 다시 엽니다.':'새 대화를 시작하고 기존 연결을 교체합니다.')+
          '\nClaude Code가 보관하는 대화입니다. 직접 CLI 전용이며 자동 작업에는 사용되지 않습니다. 같은 계정과 CLI에서 7일 동안 재개를 요청할 수 있습니다. 계속할까요?'))return
        return start(s,undefined,resume?{mode:'resume',consent:true,ref}:{mode:'new',consent:true})
      }
      case 'reconnect': {
        const item=savedLease(sessionStorage,leaseName(s))
        if(!item||item.expires<=Date.now())return toast('이 탭에 유지 중인 세션이 없습니다.')
        if(active(s))return toast('현재 터미널을 먼저 종료하세요.')
        return start(s,item.lease)
      }
      case 'close':
        return close(s)
      case 'interrupt':
        return write(s, '\x03')
      case 'transfer':
        return draft(s.role, s.term.getSelection())
      case 'paste':
        return paste()
      case 'cancel':
        return $('.st-dialog').close()
      case 'cli':
      case 'participate':
      case 'workflow':
        return showMode(key)
      case 'zoom':
        return expand(s.role)
      default:
        if (key.startsWith('copy-')) {
          const x = events[Number(key.slice(5))]
          if (x && canExport(run)) draft(x.role, x.text, true)
        }
    }
  }
  root.addEventListener('click', (ev) => {
    ev.stopPropagation()
    const target = ev.target.closest('[data-studio]')
    if (target && !target.disabled)
      void act(target.dataset.studio, slots.get(target.closest('[data-slot]')?.dataset.slot)).catch((err) =>
        toast(message(err.message)),
      )
  })
  root.addEventListener('change', (ev) => {
    ev.stopPropagation()
    if (ev.target.matches('.st-dialog select')) explain()
    if (ev.target.matches('.st-pick select')) {
      const next=runs().find(r=>r.id===ev.target.value)
      if(!next)return
      pick(next.id)
      sync()
      showMode(run?.team?'participate':'workflow')
      setDock(!!run?.input?.graph)
      if(run)follow(run.id,selection())
    }
  })
  root.addEventListener('input', (ev) => ev.stopPropagation())
  window.addEventListener('pagehide', () => {
    const restore=docked && run?.id
    reset()
    if(restore)sessionStorage.ddDock=restore
  })
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden || !orch)return
    for(const slot of [...slots.values(), ...linked.values()]) {
      if(slot.term && active(slot) && slot.node.isConnected) scheduleFit(slot)
    }
    reader.pump()
  })
  return { open, sync, reset, follow, hide,
    isOpen:()=>!root.hidden,
    showIndependent(){
      if(root.hidden)open()
      if(mode!=='cli')showMode('cli')
    },
    live:()=>!root.hidden&&live?.runId===run?.id?live:null,
    showRole(id){
      if(root.hidden)open(true,id)
      if(!run)return
      showMode(run.team?'participate':'workflow')
      if(run.input.graph&&!docked)setDock(true)
      pickRole(run.id,id)
    },
    showExchange(){
      if(root.hidden)open(true)
      if(!run?.team)return
      showMode('participate')
      panel(true)
      $('.orch-consult')?.scrollIntoView({block:'nearest'})
    },
  }
}

function setupGrip(el){
  const narrow=matchMedia('(width < 680px), (max-width: 840px) and (height > 600px)')
  const orient=()=>el.setAttribute('aria-orientation',narrow.matches?'horizontal':'vertical')
  orient()
  narrow.addEventListener('change',orient)
  let value=Number(localStorage.ddCanvasWidth)||48
  function size(next){
    value=Math.max(30,Math.min(70,Math.round(next)))
    document.body.style.setProperty('--dd-canvas',value+'%')
    document.body.style.setProperty('--desk-split',value/100)
    el.setAttribute('aria-valuenow',value)
    localStorage.ddCanvasWidth=value
  }
  size(value)
  el.addEventListener('layout-ratio',event=>{
    const ratio=event.detail
    if(Number.isFinite(ratio)&&ratio>=30&&ratio<=70)size(ratio)
  })
  el.addEventListener('pointerdown',e=>el.setPointerCapture(e.pointerId))
  el.addEventListener('pointermove',e=>{
    const width=document.body.classList.contains('dd-pinned')?document.querySelector('#workbench').getBoundingClientRect().left:innerWidth
    if(el.hasPointerCapture(e.pointerId)){
      const fraction=narrow.matches?e.clientY/innerHeight:e.clientX/width
      size(100*(document.body.classList.contains('dd-reversed')?1-fraction:fraction))
    }
  })
  el.addEventListener('dblclick',()=>size(48))
  el.addEventListener('keydown',e=>{
    const step={ArrowLeft:-2,ArrowUp:-2,ArrowRight:2,ArrowDown:2}[e.key]
    if(step){e.preventDefault();size(value+(document.body.classList.contains('dd-reversed')?-step:step))}
  })
  return ()=>narrow.removeEventListener('change',orient)
}
if(typeof window!=='undefined')window.addEventListener('daydream:live-layout',event=>{
  document.querySelector('#studio .dd-grip')?.dispatchEvent(new CustomEvent('layout-ratio',{detail:event.detail?.ratio}))
})

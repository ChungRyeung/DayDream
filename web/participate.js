import { e, icon, label, providers, errorText, stamp } from './ui.js'
import { flowModel } from './orchestration.js'
const supported = (provider) => ['codex', 'claude', 'ollama'].includes(provider)
const reasons = {
  TTY_CALL_CHANGED: '이미 다른 호출로 넘어갔습니다. 새 상태를 확인하세요.',
  TTY_IN_USE: '다른 탭에서 이 역할의 터미널을 사용 중입니다.',
  TTY_TASK_REQUIRED: '작업을 넣고 직접 Enter로 제출한 뒤 결과를 채택하세요.',
  TTY_ALREADY_STAGED: '작업을 이미 넣었습니다. 이중 전송을 막았습니다.',
  TTY_PROFILE_UNSUPPORTED: '이 제공자나 모델은 대화형 실행을 지원하지 않습니다.',
  TTY_NOTE_REQUIRED: '자동 검토에 전달할 의견을 입력하세요.',
  INTERACTIVE_INVALID_OUTPUT: '응답의 JSON 객체 한 개만 선택하세요. 설명과 코드 블록 표시는 제외하세요.',
  INTERACTIVE_INVALID_SCOPE: '이 노드에 허용한 경로와 형식을 확인하세요.',
  TERMINAL_LIMIT: '동시에 여는 터미널은 8개까지입니다. 사용하지 않는 창을 먼저 종료하세요.',
  BUDGET_EXHAUSTED: '후속 단계와 검토에 필요한 호출을 제외하면 재호출할 수 없습니다.',
}
const explain = (err) => (Object.hasOwn(reasons, err) ? reasons[err] : errorText(err))
const button = (key, name, glyph, primary = false, disabled = false) =>
  `<button type="button" data-part-action="${key}" class="${primary ? 'primary' : ''}" ${disabled ? 'disabled' : ''}>${icon(glyph, 14)}${e(name)}</button>`
const headerState = (model, slot) => {
  const t = model.turn
  if (!t) return model.armed && model.queued ? '참여 예약' : label(model.role.state)
  if (t.changing) return '중단 중'
  if (!t.interactive) return '자동 실행'
  if (slot?.state === 'running') return '연결됨'
  if (slot?.state === 'starting') return '연결 중'
  if (slot?.state === 'failed') return '연결 오류'
  return t.attached ? '다른 탭' : '연결 대기'
}

export function participationModel(run, live) {
  if (!run?.team) return []
  const console = live?.runId === run.id ? live.console : null
  return flowModel({ run, live })
    .roles.filter((r) => Object.hasOwn(run.team.roles, r.id))
    .map((role) => {
      const turn = console?.turns.find((t) => t.role === role.id)
      const agent = run.team.roles[role.id]
      return {
        role,
        agent,
        turn,
        armed: !!console?.armed.includes(role.id),
        queued: !!(
          console &&
          live.controllable &&
          live.editable.includes(role.id) &&
          supported(role.provider) &&
          !turn
        ),
        events: (live?.events || []).filter((x) => x.role === role.id).slice(-6),
        recent: console?.recent?.[role.id],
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
  canvas,
}) {
  let current,
    snapshot,
    expanded = '',
    dialogTarget,
    disposed = false
  const cards = new Map()
  const parked = new Map()
  root.innerHTML = `<div class="part-grid"></div>
 <dialog class="part-dialog" aria-labelledby="part-heading"><h2 id="part-heading"></h2><p class="part-scope"></p>
 <textarea autocomplete="off" aria-label="작업 또는 응답" spellcheck="false" rows="9"></textarea>
 <p class="part-hint"></p><p role="alert"></p>
 <footer>${button('cancel', '취소', 'close')}${button('confirm', '확인', 'check', true)}</footer></dialog>`
  const grid = root.firstElementChild,
    dialog = root.querySelector('dialog'),
    textarea = dialog.querySelector('textarea'),
    confirm = dialog.querySelector('[data-part-action=confirm]')
  function refresh(slot) {
    if (parked.has(slot.target.call) && ['failed', 'exited'].includes(slot.state)) {
      parked.delete(slot.target.call)
      linked.delete(slot.target.call)
      void close(slot)
      return
    }
    const card = cards.get(slot.role)
    if (disposed || card?.node !== slot.node || card.model.turn?.call !== slot.target.call) return
    if (slot.state === 'running' && slot.term) slot.model = card.model.turn.model
    draw(card)
  }
  function draw(card) {
    const { node, model } = card
    const { turn, role, queued, armed } = model
    const slot = linked.get(turn?.call)
    const running = slot?.state === 'running',
      mount = slot?.term && (running || slot.state === 'starting')
    const pending = slot?.state === 'starting' || slot?.state === 'closing'
    node.dataset.status = turn?.interactive ? 'pty' : turn ? 'auto' : role.state
    const head = node.querySelector('.part-heading')
    const state = headerState(model, slot)
    const heading = `<b>${e(role.name)}</b><span>${e(providers[role.provider] || role.provider)} ${e(turn?.model || role.model || '')}</span><small>${state}</small>`
    if (head.dataset.value !== heading) {
      head.innerHTML = heading
      head.dataset.value = heading
    }
    const log = node.querySelector('.part-log')
    log.hidden = !!mount
    node.querySelector('.st-tty').hidden = !mount
    const detail = node.querySelector('.part-detail')
    detail.textContent = slot?.reason
      ? explain(slot.reason)
      : turn?.changing
        ? '기존 호출을 정리하고 있습니다.'
        : running
          ? 'PID ' +
            slot.pid +
            ' · ' +
            (slot.submitted
              ? '응답에서 JSON을 선택하거나 직접 붙여넣으세요.'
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
    let html = ''
    if (!turn && queued)
      html += button(
        'schedule',
        armed ? '자동으로 변경' : '참여 CLI 예약',
        armed ? 'undo' : 'terminal',
        !armed,
      )
    if (turn && !turn.changing) {
      if (turn.interactive) {
        if (!running && !pending && (!turn.attached || slot))
          html += button('attach', 'CLI 열기', 'terminal', true)
        if (running) {
          if (!slot.placed) html += button('place', '작업 넣기', 'send', true)
          else
            html += button('adopt', turn.review ? '의견 검토' : '결과 채택', 'check', true, !slot.submitted)
          html += button('interrupt', 'Ctrl+C', 'pause') + button('detach', '연결 종료', 'stop')
        }
      } else if (supported(turn.provider) && turn.canSwitch)
        html += button('takeover', 'CLI 전환', 'terminal', true)
      if (turn.canRepeat) html += button('revise', turn.interactive ? '자동 재호출' : '중단·수정', 'refresh')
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
      node.hidden = !!expanded && role !== expanded
      node.querySelector('.part-zoom').setAttribute('aria-pressed', String(expanded === role))
    }
  }
  function sync(run, live) {
    if (disposed) return
    if (current?.id !== run?.id) {
      for (const c of [...cards.values()]) {
        const call = c.model.turn?.call
        if (call && linked.has(call)) {
          parked.set(call, c)
          cards.delete(c.model.role.id)
          c.node.remove()
        } else remove(c)
      }
      expanded = ''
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
        node.innerHTML = `<header><div class="part-heading"></div><button class="part-zoom" type="button" data-part-action="zoom" aria-label="${e(model.role.name)} 창 확대 또는 복원">${icon('fit', 15)}</button></header>
       <div class="st-tty" hidden></div><div class="part-log"></div>
       <footer><span class="part-detail"></span><div class="part-actions"></div></footer>`
        cards.set(key, (card = { node, model }))
        grid.append(node)
      }
      card.model = model
      draw(card)
    }
    layout()
  }
  function ask(action, model, slot, value = '') {
    const { turn, role } = model
    const review = action === 'adopt' && turn.review
    const info = {
      place: [
        '작업 내용 확인',
        '입력창에 넣기',
        '이 실행에서 허용한 파일과 지시입니다. 로그인·권한 확인 화면에서는 넣지 마세요. CLI에서 직접 Enter를 눌러야 제출됩니다.',
      ],
      takeover: [
        '현재 자동 호출 중단',
        '중단하고 CLI로 전환',
        '진행 중인 응답을 버리고 이 역할을 새 대화형 시도로 시작합니다. 이미 사용한 호출은 환급되지 않습니다.',
      ],
      revise: [
        '현재 호출 중단 후 자동 재호출',
        '중단 후 재호출',
        '수정 지시를 반영해 같은 역할을 새로 실행합니다. 기존 호출과 별도로 사용량이 발생할 수 있습니다.',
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
            'JSON 객체 하나를 확인하세요. 직접 채택한 결과로 기록되고 후속 역할로 전달될 수 있습니다. 파일 범위와 승인 절차는 유지됩니다.',
          ],
      detach: [
        '이 터미널 종료',
        '연결 종료',
        '터미널 대화는 복구되지 않습니다. 이 역할은 대기하고 새 창에서 다시 연결할 수 있습니다.',
      ],
    }[action]
    dialogTarget = { action, role: role.id, call: turn.call, slot, runId: current.id, attempt: turn.attempt }
    dialog.querySelector('h2').textContent = info[0]
    dialog.querySelector('.part-scope').textContent =
      role.name + ' · ' + (providers[role.provider] || role.provider) + ' · ' + (turn.model || '기본 모델')
    textarea.value = value
    textarea.maxLength = (action === 'adopt' && !review) || action === 'place' ? 1024 * 1024 : 2048
    textarea.hidden = action === 'detach'
    textarea.readOnly = action === 'place'
    textarea.placeholder =
      action === 'adopt'
        ? review
          ? '검토할 의견을 입력하세요.'
          : 'CLI에서 선택한 JSON 응답을 붙여넣으세요.'
        : '이번 시도에 추가할 지시 (선택)'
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
    confirm.disabled = true
    try {
      if (current?.id !== runId || card?.model.turn?.call !== call || linked.get(call) !== slot)
        throw Error('TTY_CALL_CHANGED')
      if (action === 'detach') await close(slot)
      else if (action === 'place') {
        await slot.tail
        await post('/studio/place', { owner, id: slot.id })
        slot.placed = true
        refresh(slot)
      } else if (action === 'adopt') {
        await slot.tail
        if (!textarea.value.trim()) throw Error('선택한 응답을 확인하세요.')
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
      if (action === 'place') slot.term?.focus()
    } catch (err) {
      if (dialogTarget === target) dialog.querySelector('[role=alert]').textContent = explain(err.message)
    } finally {
      confirm.disabled = false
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
      case 'attach':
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
        return start(slot)
      case 'interrupt':
        return write(slot, '\x03')
      case 'place': {
        const preview = await post('/studio/preview', { owner, id: slot.id })
        if (linked.get(turn.call) !== slot || !root.isConnected) return
        return ask(action, model, slot, preview.text)
      }
      case 'adopt':
        return ask(action, model, slot, slot.term.getSelection().trim())
      case 'detach':
      case 'takeover':
      case 'revise':
        return ask(action, model, slot)
    }
  }
  dialog.addEventListener('close', () => {
    dialogTarget = undefined
    textarea.value = ''
  })
  root.addEventListener('click', (ev) => {
    void click(ev).catch((e) => toast(explain(e.message)))
  })
  return {
    sync,
    refresh,
    dispose() {
      disposed = true
      for (const c of [...cards.values()]) remove(c)
      for (const s of linked.values()) void close(s)
      linked.clear()
      parked.clear()
    },
  }
}

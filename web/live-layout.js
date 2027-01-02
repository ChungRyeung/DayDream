import { e, icon } from './ui.js'
import { maybeSecret } from './graph.js'

const modes = ['grid', 'rows', 'columns']
const available = new Set(modes)
const limit = (x, max) => Math.max(0, Math.min(x, max))
const action = (key, title, content) => `<button type="button" data-live-tile="${key}" class="tiny"${key === 'float' ? ' aria-keyshortcuts="F11"' : ''}
  title="${title}" aria-label="${title}">${content}</button>`
export const layoutTools = `<div class="part-layout" hidden>
  <button type="button" class="tiny part-attention" data-live-tile="attention"></button>
  <select aria-label="참여 CLI 배치" title="창 배치">
    <option value="grid">격자</option><option value="rows">세로</option><option value="columns">가로</option>
  </select>
  <span class="part-active"></span>
  <button type="button" class="tiny" data-live-tile="continue" hidden></button>
  ${action('pin', '선택 역할을 맨 앞에 고정', '고정')}
  ${action('float', '선택 역할을 이동 가능한 창으로 분리', '분리')}
  ${action('smaller', '선택 역할의 글자 축소', 'A−')}
  ${action('larger', '선택 역할의 글자 확대', 'A+')}
  ${action('reset', '창 배치와 글자 크기 초기화', icon('undo', 14))}
</div><details class="part-handoff" hidden><summary></summary><div></div></details>`

export function handoffs(live, runId, selected, roles) {
  if (!selected || !live || live.runId !== runId) return []
  const safe = (x) =>
    typeof x === 'string' &&
    !maybeSecret.test(x) &&
    !/[a-z]:[\\/]|[\\/]{2}|^[\\/]|[\x00-\x1f\u202a-\u202e\u2066-\u2069]/i.test(x)
  const focus = roles.get(selected)
  const relevant = (live.events || []).filter((x) => {
    if (!['send', 'check', 'reply', 'instruct', 'advice'].includes(x.kind)) return false
    const attempt=x.roleAttempt||x.attempt
    if (x.role === selected && attempt && focus?.attempt && attempt !== focus.attempt) return false
    const sender=x.fromAttempts?.find(item=>item.role===selected)
    if (sender&&focus?.attempt&&sender.attempt!==focus.attempt) return false
    return x.to === selected || x.role === selected || x.from?.includes(selected)
  })
  return relevant
    .slice(-6)
    .reverse()
    .map((x) => {
      const titles = { host: '호스트', user: '나', check: '검사' }
      const label = (id) => {
        if (roles.has(id)) return roles.get(id).name
        return Object.hasOwn(titles, id) ? titles[id] : '연결 단계'
      }
      const source = (x.from ?? []).map(label).join(' + ')
      const files = (x.files ?? []).filter(safe)
      const title = source ? source + ' → ' + label(x.to) : label(x.to)
      const jumps = [...new Set([...(x.from ?? []), x.to])].filter((id) => id !== selected && roles.has(id))
      return { title, files, jumps, seq: x.seq }
    })
}

export function intervention(model, slot) {
  const { turn: t, agent: a } = model
  if (a.questionId && a.state === 'question') return '질문'
  if (t?.excerpt) return '허용 검토'
  if (t?.changing) return ''
  if (t?.editPath) return '편집 제출'
  if (t?.interactive && !t.attached && (!slot || ['failed', 'idle', 'exited'].includes(slot.state)))
    return '연결'
  if (t?.interactive && slot?.state === 'running')
    return slot.submitted ? '응답 확인' : slot.placed ? 'Enter 대기' : '작업 넣기'
  if (a.state === 'failed' || a.state === 'blocked') return '실패 확인'
  return ''
}

// Keep the current call when the provider or a still-live PTY supports it.
// Never silently fall back to takeover, which would cancel the active turn.
export function continuation(turn, slot, lease) {
  if (!turn || turn.changing || turn.steering || turn.excerpt) return
  if (turn.steerable) return 'steer'
  if (!turn.interactive) return
  if (slot?.state === 'running') return 'focus'
  if (!slot?.id && turn.attached && lease?.expires > Date.now()) return 'rejoin'
}

// Keep terminal elements mounted and move them using CSS only. Reparenting
// xterm elements during a resize would interrupt IME and keyboard focus.
export function createLiveLayout({ root, cards, linked, pick, relayout, zoomed, saved }) {
  const bar = root.querySelector('.part-layout')
  const grid = root.querySelector('.part-grid')
  const path = root.querySelector('.part-handoff')
  const mode = bar.querySelector('select')
  const key = (name) => bar.querySelector('[data-live-tile="' + name + '"]')
  let floating = '',
    pinned = '',
    selected = '',
    runId,
    drag,
    queue = [],
    dimensions
  const sizes = new Map()
  try {
    mode.value = localStorage.ddLiveLayout || 'grid'
  } catch {}
  function changeMode(name) {
    if (!available.has(name)) name = 'grid'
    grid.dataset.direction = document.body.dataset.liveLayout = mode.value = name
    try {
      localStorage.ddLiveLayout = name
    } catch {}
  }
  changeMode(mode.value)
  function restore(id) {
    runId = id
    floating = pinned = ''
    drag = dimensions = null
    sizes.clear()
    if (id)
      try {
        const saved = JSON.parse(sessionStorage.getItem('dd.tile.' + id))
        if (saved && typeof saved.pin === 'string') pinned = saved.pin
        if (Array.isArray(saved?.sizes))
          for (const [role, size] of saved.sizes)
            if (typeof role === 'string' && Number.isInteger(size) && size >= 10 && size <= 24)
              sizes.set(role, size)
      } catch {}
  }
  function save() {
    if (runId)
      try {
        sessionStorage.setItem('dd.tile.' + runId, JSON.stringify({ pin: pinned, sizes: [...sizes] }))
      } catch {}
  }
  function locate() {
    const el = cards.get(floating)?.node
    if (!el || !root.clientHeight || !root.clientWidth) return
    const x = root.clientWidth - el.offsetWidth
    const top = bar.offsetHeight
    const y = root.clientHeight - el.offsetHeight - top
    el.style.left = limit(dimensions?.x ?? x, x) + 'px'
    el.style.top = top + limit(dimensions?.y ?? 0, y) + 'px'
  }
  const observer = new ResizeObserver(locate)
  observer.observe(root)
  function update(id, role, live) {
    if (runId !== id) restore(id)
    bar.hidden = !cards.size
    const prev = selected
    queue = []
    for (const [key, { model, node }] of cards) {
      const slot = linked.get(model.turn?.call)
      const note = cards.get(key).readOnly?'':intervention(model, slot)
      if (note) queue.push(key)
      node.classList.toggle('part-alert', !!note)
      node.classList.toggle('part-float', key === floating && !zoomed())
      node.classList.toggle('part-pinned', key === pinned)
      node.querySelector('.part-handle').hidden = key !== floating || zoomed()
      const size = sizes.get(key) ?? 13
      node.querySelector('.part-log').style.fontSize = size + 'px'
      if (slot?.term && slot.term.options.fontSize !== size) slot.term.options.fontSize = size
    }
    if (!cards.size) {
      path.hidden = true
      return
    }
    selected = cards.has(role) ? role : queue[0] || cards.keys().next().value
    for (const [key, { node }] of cards) {
      const zoom = node.querySelector('.part-zoom')
      if (key === selected) zoom.setAttribute('aria-keyshortcuts', 'F7')
      else zoom.removeAttribute('aria-keyshortcuts')
    }
    const agents = new Map(
      [...cards].map(([id, c]) => [id, { name: c.model.role.name, attempt: c.model.agent.attemptId }]),
    )
    const items = cards.get(selected)?.readOnly?[]:handoffs(live, id, selected, agents)
    path.hidden = !items.length
    if (selected !== prev) path.open = false
    if (items.length) {
      const title =
        '최근 전달 · ' +
        items[0].title +
        (items[0].files.length ? ' · 파일 ' + items[0].files.length + '개' : '')
      const summary = path.querySelector('summary')
      if (summary.textContent !== title) summary.textContent = title
      const html = items
        .map(
          (item) => `<article><b>${e(item.title)}</b>
        ${item.jumps.map((id) => `<button type="button" class="tiny" data-live-tile="jump" data-target="${e(id)}">${e(agents.get(id).name)} ↗</button>`).join('')}
        ${item.files.length ? `<code>${e(item.files.join(' · '))}</code>` : ''}</article>`,
        )
        .join('')
      if (path._handoffs !== html) path.querySelector('div').innerHTML = path._handoffs = html
    } else {
      path.querySelector('div').replaceChildren()
      path._handoffs = null
    }
    const card = cards.get(selected)
    const currentTurn = card.model.turn
    const slot = linked.get(currentTurn?.call)
    const lease =
      currentTurn?.interactive && currentTurn.attached && !slot?.id ? saved?.(currentTurn.call) : null
    const method = card.readOnly?undefined:continuation(currentTurn, slot, lease)
    const resume = key('continue')
    resume.hidden = !method
    if (method) {
      resume.dataset.call = currentTurn.call
      resume.dataset.method = method
      resume.disabled =
        method !== 'focus' && !card.node.querySelector('[data-part-action="' + method + '"]:enabled')
      const label =
        method === 'steer' ? '현재 턴에 전달' : method === 'focus' ? 'CLI 입력' : '보관한 CLI 다시 연결'
      if (resume.dataset.label !== label) {
        resume.textContent = label
        resume.dataset.label = label
      }
      resume.title =
        card.model.role.name +
        ' · ' +
        (method === 'rejoin' ? new Date(lease.expires).toLocaleTimeString() : label)
    }
    const attention = key('attention')
    const target = queue[(queue.indexOf(selected) + 1) % queue.length]
    attention.textContent = queue.length ? '확인 ' + queue.length : '대기 없음'
    attention.disabled = !queue.length
    attention.title = queue.length
      ? queue
          .map((k) => {
            const m = cards.get(k).model
            return m.role.name + ' · ' + intervention(m, linked.get(m.turn?.call))
          })
          .join('\n')
      : '참여 입력을 기다리는 역할 없음'
    attention.dataset.target = target || ''
    const active = bar.querySelector('.part-active')
    active.textContent = card.model.role.name
    active.title = '#' + selected + ' · ' + (sizes.get(selected) ?? 13) + 'px'
    key('pin').setAttribute('aria-pressed', String(pinned === selected))
    key('float').setAttribute('aria-pressed', String(floating === selected))
    key('float').textContent = floating === selected ? '복귀' : '분리'
    if (selected !== prev || floating) locate()
  }
  function act(event) {
    const btn = event.target.closest('[data-live-tile]')
    if (!btn || !cards.size || btn.disabled) return
    switch (btn.dataset.liveTile) {
      case 'continue': {
        const target = cards.get(selected)
        if(target?.readOnly)return
        const turn = target?.model.turn
        if (!turn || turn.call !== btn.dataset.call) return
        const slot = linked.get(turn.call)
        const method = continuation(turn, slot, turn.interactive && saved?.(turn.call))
        if (!method || method !== btn.dataset.method) return
        if (method === 'focus') {
          target.node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          slot.term?.focus()
        } else target.node.querySelector('[data-part-action="' + method + '"]:enabled')?.click()
        return
      }
      case 'jump':
      case 'attention': {
        const id = btn.dataset.target
        if (cards.has(id)) pick?.(runId, id)
        return
      }
      case 'pin':
        pinned = pinned === selected ? '' : selected
        break
      case 'dock':
        floating = ''
        break
      case 'float':
        floating = floating === selected ? '' : selected
        dimensions = null
        break
      case 'larger':
      case 'smaller':
        sizes.set(
          selected,
          Math.max(
            10,
            Math.min(24, (sizes.get(selected) ?? 13) + (btn.dataset.liveTile === 'larger' ? 1 : -1)),
          ),
        )
        break
      case 'reset':
        changeMode('grid')
        pinned = floating = ''
        sizes.clear()
        break
      default:
        return
    }
    save()
    relayout(['float', 'reset', 'dock'].includes(btn.dataset.liveTile))
    if (pinned === selected) grid.scrollTo(0, 0)
  }
  function apply(event) {
    const name = event.detail?.mode
    if (name === 'reset') return key('reset').click()
    if (available.has(name)) {
      changeMode(name)
      relayout(true)
    }
  }
  mode.addEventListener('change', () => {
    changeMode(mode.value)
    relayout(true)
  })
  root.addEventListener('click', act)
  root.addEventListener('pointerdown', (event) => {
    const handle = event.target.closest('[data-live-drag]')
    if (!handle || !floating || event.button !== 0) return
    handle.setPointerCapture(event.pointerId)
    const rect = cards.get(floating).node.getBoundingClientRect(),
      area = root.getBoundingClientRect()
    drag = {
      id: event.pointerId,
      x: rect.left - area.left - event.clientX,
      y: rect.top - area.top - bar.offsetHeight - event.clientY,
    }
  })
  root.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return
    dimensions = { x: event.clientX + drag.x, y: event.clientY + drag.y }
    locate()
  })
  root.addEventListener('lostpointercapture', () => {
    drag = null
  })
  window.addEventListener('daydream:live-layout', apply)
  return {
    update,
    dispose() {
      observer.disconnect()
      window.removeEventListener('daydream:live-layout', apply)
    },
  }
}

export const floatingHandle = `<div class="part-handle" hidden>
  <span data-live-drag>⠿　드래그해서 이동</span>${action('dock', '격자에 복귀', '복귀')}
</div>`

import { fragmentLabel } from './fragments.js'
import { roleAttempts } from './attempts.js'
import { compatible, ports } from './graph.js'
import { e, icon, label, tone } from './ui.js'
import {
  W,
  size,
  title,
  subtitle,
  rolesKO,
  kindsKO,
  wireKO,
  symbols,
  endpoint,
  wirePath,
  bounds,
  fit,
  clamp,
  zoomAt,
} from './canvas-model.js'

export function nodeState(run, n) {
  if (!run) return
  const role = run.team?.roles[n.id],
    step = run.trace?.findLast((x) => x.id === n.id)
  if (n.kind === 'Apply' && run.receiptId) return run.state
  if (
    n.kind === 'Approval' &&
    ['waiting_approval', 'reject_pending', 'rejected', 'review_blocked'].includes(run.state)
  )
    return run.state
  if (role?.sourceAttempt && role.state === 'completed') return 'reused'
  return role?.verdict || role?.state || step?.state || 'queued'
}
function portButton(s, n, p, side) {
  const ref = n.id + '.' + p.name
  const connected = s.graph.edges.some((l) => (side === 'inputs' ? l.to : l.from) === ref)
  const wire = s.pending
  const usable =
    wire && side !== wire.side && (side === 'inputs' ? compatible(wire.p, p) : compatible(p, wire.p))
  const hint =
    (side === 'inputs' ? '입력' : '출력') +
    (connected ? ' · 연결됨' : ' · 미연결') +
    ' · ' +
    wireKO[p.line] +
    ' · ' +
    p.type +
    (p.many ? ' · 여러 개 허용' : '') +
    (p.required ? ' · 필수' : '')
  return `<button type="button" class="cv-pin ${side} ${e(p.line)} ${connected ? 'connected' : ''} ${usable ? 'compatible' : ''}" data-cv="port" data-ref="${e(ref)}" data-side="${side}" aria-label="${e(title(n))} ${e(p.label)} ${e(hint)}" title="${e(ref)} · ${e(hint)}" aria-pressed="${wire?.ref === ref && wire?.side === side}" ${s.run ? 'disabled' : ''}><i></i><span>${e(p.label)}${p.many ? ' +' : ''}</span></button>`
}
export function nodeMarkup(s, n) {
  const issue = s.analysis.errors.find((x) => x.node === n.id)
  const attempts=roleAttempts(s.run,n.id)
  const past=s.selected===n.id&&s.historyAttempt?attempts.findIndex(a=>a.attemptId===s.historyAttempt):-1
  const round=past>=0?past+1:attempts.length
  const role = n.kind === 'Agent' ? n.config.role : undefined,
    name = role ? rolesKO[role] : kindsKO[n.kind],
    sub = [past>=0?'이전 #'+round:round>1?'#'+round:'',fragmentLabel(s.graph, n.id), subtitle(n)].filter(Boolean).join(' · ')
  const tag = role
    ? { code: 'Code', plan: 'Plan', review: 'Review', test: 'Test' }[role]
    : n.kind === 'Workspace'
      ? 'Folder'
      : n.kind
  const turn = past>=0?undefined:activeTurn(s,n.id)
  const state = past>=0?attempts[past].state:nodeState(s.run, n),
    glyph = { code: 'code', test: 'check', review: 'shield', plan: 'list' }[role] || symbols[n.kind]
  const ps = ports(n)
  const progress = issue ? issue.message : turn ? (
    turn.changing ? '전환 중' : turn.interactive ? (turn.submitted ? '제출됨' :
      turn.placed ? 'Enter 대기' : turn.attached ? 'CLI 연결' : 'CLI 대기') :
      turn.live ? '현재 턴' : '자동 실행'
  ) : state ? label(state) : tag
  const grouped = s.group?.includes(n.id)
  const rerun = s.rerun?.from.includes(n.id)
  const selected = s.selected === n.id || grouped
  return `<article class="cv-node cv-${e(role || n.kind)} ${issue ? 'invalid' : ''} ${selected ? 'selected' : ''} ${grouped ? 'cv-grouped' : ''} ${rerun ? 'cv-rerun-node' : ''}" data-node="${e(n.id)}">
 <button class="cv-node-head" type="button" data-cv="node" data-id="${e(n.id)}" aria-pressed="${!!selected}" aria-label="${e([name,title(n),n.id,role && sub,progress].filter(Boolean).join(' · '))}" title="${e(issue?.message || title(n) + ' · ' + sub)}">
   <span>${icon(glyph, 17)}<b>${e(title(n))}</b>${issue ? icon('warn', 16) : `<small class="${turn?'live':state?tone(state):''}">${e(progress)}</small>`}</span>
   <span>${rerun ? icon('refresh', 13) : grouped ? icon('layers', 13) : ''}${e(sub)}</span>
 </button>
 <div class="cv-ports">${['inputs', 'outputs'].map((side) => `<div>${ps[side].map((p) => portButton(s, n, p, side)).join('')}</div>`).join('')}</div>
 </article>`
}

// An animated wire marks a previously produced input used by a running step.
// A reused source can supply a running node. A reused target is already done.
export function wireProcessing(run, from, to) {
  if (!run || !['running', 'preparing', 'applying'].includes(run.state) || run.paused) return false
  const source = nodeState(run, from)
  if (!['completed', 'passed', 'approved', 'reused'].includes(source)) return false
  const target = nodeState(run, to)
  return target === 'running' || (to.kind === 'Apply' && run.state === 'applying')
}
function activeTurn(s,id) {
  if(!s.run || s.live?.runId!==s.run.id)return
  return s.live.console?.turns?.find(t=>t.role===id && t.attempt===s.run.team?.roles[id]?.attemptId)
}
export function edgeMarkup(s) {
  const g = s.graph
  return (
    `<defs><marker id="cv-arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L8 4 0 8z"/></marker></defs>` +
    g.edges
      .map(({ from, to }, i) => {
        const a = endpoint(g, from, 'outputs'),
          b = endpoint(g, to, 'inputs')
        if (!a || !b) return ''
        const valid = compatible(a.p, b.p),
          line = valid ? a.p.line : 'bad'
        const active = i === s.edge
        const near = active || [a.node.id, b.node.id].includes(s.selected)
        const path = wirePath(a, b, g.nodes)
        const turn=activeTurn(s,b.node.id)
        const received=turn && s.live.events?.findLast(evt=>evt.kind==='send' &&
          evt.to===b.node.id && (evt.roleAttempt||evt.attempt)===turn.attempt && evt.from?.includes(a.node.id)&&
          !evt.fromAttempts?.some(src=>src.role===a.node.id&&src.attempt!==s.run.team?.roles[a.node.id]?.attemptId))
        const moving = valid && (turn ? received && !turn.changing && !s.live.paused : wireProcessing(s.run, a.node, b.node))
        const note=received?' · 역할에 전달된 파일 '+(received.files?.length||0)+'개':''
        return `<g class="cv-wire ${e(line)}${near ? ' near' : ''}${active ? ' picked' : ''}${moving ? ' processing' : ''}" data-edge="${i}"><title>${e((wireKO[line] || '연결 오류') + ' · ' + from + ' → ' + to + (moving ? ' · 입력 처리 중' : '')+note)}</title><path d="${path}" class="cv-stroke"${line === 'control' ? ' marker-end="url(#cv-arrow)"' : ''}></path>${moving ? `<path d="${path}" class="cv-pulse"></path>` : ''}<path d="${path}" class="cv-hit"></path></g>`
      })
      .join('')
  )
}
export function setupStage(root, s, ui) {
  const surface = root.querySelector('#cv-surface'),
    world = root.querySelector('#cv-world')
  const wires = root.querySelector('#cv-wires'),
    nodes = root.querySelector('#cv-nodes')
  const mini = root.querySelector('#cv-mini'),
    dragLine = root.querySelector('#cv-preview')
  let drag,
    skipClick = false,
    map,
    frame
  const renderEdges = () => (wires.innerHTML = edgeMarkup(s))
  const point = (ev) => {
    const b = surface.getBoundingClientRect()
    return { x: ev.clientX - b.left, y: ev.clientY - b.top }
  }
  const graphPoint = ({ x, y }) => ({ x: (x - s.view.x) / s.view.z, y: (y - s.view.y) / s.view.z })
  const center = () => ({ x: surface.clientWidth / 2, y: surface.clientHeight / 2 })
  const renderMap = () => {
    const { x, y, z } = s.view
    const b = bounds(s.graph)
    const w = Math.max(b.w + 120, 300),
      h = Math.max(b.h + 120, 250)
    const k = Math.max(w / 165, h / 92)
    const left = b.x + (b.w - 165 * k) / 2,
      top = b.y + (b.h - 92 * k) / 2
    map = { left, top, k }
    mini.setAttribute('viewBox', [left, top, 165 * k, 92 * k].join(' '))
    mini.innerHTML =
      s.graph.nodes
        .map(
          (n) =>
            `<rect class="cv-${e(n.kind === 'Agent' ? n.config.role : n.kind)}" x="${n.x}" y="${n.y}" width="${W}" height="${size(n).h}" rx="14"/>`,
        )
        .join('') +
      `<rect class="cv-viewport" x="${-x / z}" y="${-y / z}" width="${surface.clientWidth / z}" height="${surface.clientHeight / z}"/>`
    root.querySelector('#cv-zoom').textContent = Math.round(z * 100) + '%'
  }
  function transform() {
    const { x, y, z } = s.view
    world.style.setProperty('--cv-type', String(clamp(1 / z, 0.99, 1.22)))
    world.style.transform = `translate(${x}px, ${y}px) scale(${z})`
    const pitch = z < 0.6 ? 40 * z : 22 * z
    surface.style.backgroundSize = pitch + 'px ' + pitch + 'px'
    surface.style.backgroundPosition = x + 'px ' + y + 'px'
    renderMap()
  }
  function position(el, n) {
    el.style.left = n.x + 'px'
    el.style.top = n.y + 'px'
    el.style.width = W + 'px'
    el.style.height = size(n).h + 'px'
  }
  function paint() {
    nodes.innerHTML = s.graph.nodes.map((n) => nodeMarkup(s, n)).join('')
    for (let i = 0; i < s.graph.nodes.length; i++) position(nodes.children[i], s.graph.nodes[i])
    renderEdges()
    transform()
  }
  function fitAll(initial = false) {
    s.view = fit(s.graph, surface.clientWidth, surface.clientHeight)
    if (initial && surface.clientWidth < 630 && s.view.z < 0.64) {
      // Start at the input end on phones. Full fit remains available explicitly.
      const b = bounds(s.graph),
        z = 0.74
      s.view = { z, x: 25 - b.x * z, y: Math.max(16, (surface.clientHeight - b.h * z) / 2) - b.y * z }
    }
    transform()
  }
  function zoom(factor, at = center()) {
    s.view = zoomAt(s.view, at, s.view.z * factor)
    transform()
  }
  function reveal(n, exact = false) {
    if (!n) return
    const { w, h } = size(n),
      v = s.view,
      c = center()
    if (
      !exact &&
      v.x + n.x * v.z >= 12 &&
      v.y + n.y * v.z >= 8 &&
      v.x + (n.x + w) * v.z < 2 * c.x - 12 &&
      v.y + (n.y + h) * v.z < 2 * c.y - 12
    )
      return
    s.view = { ...v, x: c.x - (n.x + w / 2) * v.z, y: c.y - (n.y + h / 2) * v.z }
    transform()
  }
  function capture(ev, d) {
    drag = { ...d, at: point(ev), pointer: ev.pointerId }
    surface.setPointerCapture(ev.pointerId)
  }
  function mapTo(ev) {
    if (!map) return
    const r = mini.getBoundingClientRect(),
      v = s.view,
      c = center()
    const x = map.left + (map.k * (ev.clientX - r.left) * 165) / r.width
    const y = map.top + (map.k * (ev.clientY - r.top) * 92) / r.height
    s.view = { ...v, x: c.x - x * v.z, y: c.y - y * v.z }
    transform()
  }
  surface.addEventListener(
    'wheel',
    (ev) => {
      ev.preventDefault()
      if (ev.shiftKey) {
        s.view.x -= ev.deltaY
        transform()
        return
      }
      zoom(Math.exp(-clamp(ev.deltaY, -160, 160) * 0.0018), point(ev))
    },
    { passive: false },
  )
  surface.addEventListener('pointerdown', (ev) => {
    if (drag || ev.button > 1 || document.body.hasAttribute('aria-busy')) return
    const pin = ev.target.closest('[data-ref]'),
      edge = ev.target.closest('[data-edge]'),
      card = ev.target.closest('[data-node]')
    if (ev.target.closest('#cv-mini')) {
      capture(ev, { kind: 'map' })
      mapTo(ev)
      return
    }
    if (ev.button === 1 || (!pin && !card && !edge)) {
      ev.preventDefault()
      if (ev.button === 0 && ev.shiftKey && !s.run) {
        const rect = document.createElement('div')
        rect.className = 'cv-marquee'
        surface.append(rect)
        capture(ev,{kind:'select',rect})
        return
      }
      capture(ev, { kind: 'pan', view: { ...s.view } })
      surface.classList.add('grabbing')
    } else if (pin && !s.run) {
      ev.preventDefault()
      capture(ev, {
        kind: 'wire',
        from: { ...pin.dataset },
        origin: endpoint(s.graph, pin.dataset.ref, pin.dataset.side),
      })
    } else if (card && !s.run) {
      ev.preventDefault()
      const n = s.graph.nodes.find((x) => x.id === card.dataset.node)
      const ids = s.group?.includes(n.id) ? s.group : [n.id]
      const items = s.graph.nodes.flatMap((node,i)=>ids.includes(node.id)
        ? [{node,card:nodes.children[i],x:node.x,y:node.y}] : [])
      capture(ev, { kind: 'move', n, items, group: ev.shiftKey })
    }
  })
  surface.addEventListener('pointermove', (ev) => {
    if (!drag || ev.pointerId !== drag.pointer) return
    const q = point(ev),
      dx = q.x - drag.at.x,
      dy = q.y - drag.at.y
    if (!drag.moved && Math.hypot(dx, dy) < 4) return
    drag.moved = true
    if (drag.kind === 'select') {
      const x = Math.min(q.x,drag.at.x), y = Math.min(q.y,drag.at.y)
      Object.assign(drag.rect.style,{left:x+'px',top:y+'px',width:Math.abs(dx)+'px',height:Math.abs(dy)+'px'})
      const a = graphPoint({x,y}), b = graphPoint({x:x+Math.abs(dx),y:y+Math.abs(dy)})
      drag.ids = s.graph.nodes.filter(n=>n.x<=b.x && n.x+W>=a.x && n.y<=b.y && n.y+size(n).h>=a.y).map(n=>n.id)
    } else if (drag.kind === 'pan') {
      s.view = { ...drag.view, x: drag.view.x + dx, y: drag.view.y + dy }
      transform()
    } else if (drag.kind === 'move') {
      for (const item of drag.items) {
        item.node.x = item.x + Math.round(dx / s.view.z)
        item.node.y = item.y + Math.round(dy / s.view.z)
        position(item.card, item.node)
      }
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0
          renderEdges()
          renderMap()
        })
    } else if (drag.kind === 'wire') {
      const p = graphPoint(q)
      dragLine.setAttribute(
        'd',
        drag.from.side === 'outputs' ? wirePath(drag.origin, p) : wirePath(p, drag.origin),
      )
      const hover = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-ref]')
      nodes.querySelector('.cv-pin.hover')?.classList.remove('hover')
      hover?.classList.add('hover')
    } else mapTo(ev)
  })
  function finish(ev, cancel) {
    if (!drag || ev.pointerId !== drag.pointer) return
    const d = drag
    drag = null
    surface.classList.remove('grabbing')
    if (surface.hasPointerCapture(ev.pointerId)) surface.releasePointerCapture(ev.pointerId)
    dragLine.removeAttribute('d')
    nodes.querySelector('.cv-pin.hover')?.classList.remove('hover')
    skipClick = true
    setTimeout(() => (skipClick = false), 0)
    if (d.kind === 'select') {
      d.rect.remove()
      if (!cancel && d.moved) ui.selectMany(d.ids)
    } else if (d.kind === 'move') {
      const { x, y } = d.n
      for (const item of d.items) Object.assign(item.node,{x:item.x,y:item.y})
      if (cancel) paint()
      else if (d.moved) ui.move(d.n.id, { x, y })
      else if (d.group) ui.group(d.n.id)
      else ui.select(d.n.id)
    } else if (!cancel && d.kind === 'wire') {
      const dest = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-ref]')
      if (d.moved && dest && dest.dataset.side !== d.from.side) ui.connectPins(d.from, dest.dataset)
      else ui.pin(d.from)
    } else if (!cancel && d.kind === 'pan' && !d.moved) ui.clear()
  }
  surface.addEventListener('pointerup', (ev) => finish(ev, false))
  surface.addEventListener('pointercancel', (ev) => finish(ev, true))
  surface.addEventListener('lostpointercapture', (ev) => finish(ev, true))
  surface.addEventListener(
    'click',
    (ev) => {
      if (skipClick && ev.detail !== 0) {
        ev.stopPropagation()
        return
      }
      const key = ev.target.closest('[data-edge]')?.dataset.edge
      if (key != null) ui.chooseEdge(Number(key))
    },
    true,
  )
  surface.addEventListener('dblclick', (ev) => {
    if (!s.run && ev.target === surface) ui.palette(graphPoint(point(ev)))
  })
  surface.addEventListener('dragover', (ev) => {
    if (ev.dataTransfer.types.includes('application/x-agent-canvas')) ev.preventDefault()
  })
  surface.addEventListener('drop', (ev) => {
    const kind = ev.dataTransfer.getData('application/x-agent-canvas')
    if (!kind || s.run) return
    ev.preventDefault()
    ui.add(kind, graphPoint(point(ev)))
  })
  // The viewport is panned by transform, never by a browser focus scroll.
  surface.addEventListener('scroll', () => {
    surface.scrollTo(0, 0)
  })
  surface.addEventListener('focusin', (ev) => {
    if (!ev.target.matches(':focus-visible')) return
    const id = ev.target.closest('[data-node]')?.dataset.node
    if (id) reveal(s.graph.nodes.find((n) => n.id === id))
  })
  return {
    paint,
    fitAll,
    zoom,
    reveal,
    transform,
    atCenter: () => graphPoint(center()),
    dragging: () => !!drag,
  }
}

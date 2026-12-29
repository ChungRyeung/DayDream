// PC-only projection of one active execution or one immutable saved workflow.
// It never receives the PC owner, a lease, the store or a write-capable object.
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { active, clean, id, looksSecret, Problem, type Run } from '../shared/contracts.ts'
import { z } from '../shared/flow.ts'
import { ports, type Node } from '../web/graph.js'
import { features } from './edition.ts'
import { getFlow, type FlowRecord } from './flow-library.ts'
import type { Engine } from './engine.ts'
import { launchNative, type NativeWindow, type NativeGraph, type NativeLink } from './native-pipe.ts'
import { requiresLocalInference } from './provider-policy.ts'

const request = z.strictObject({
  owner: id, protocol: z.literal(2),
  selected: z.string().max(64).regex(/^[a-zA-Z0-9_.-]*$/),
})
const running = request.extend({ runId: id })
const saved = request.extend({ flowId: id, version: z.number().int().positive() })
const open = z.union([running, saved])
const changes = { view: id, change: z.boolean() }
const sync = z.union([running.extend(changes), saved.extend(changes)])
const close = z.strictObject({ owner: id, view: id })
const timeout = 10_000
const limit = 4

export type NativeSession = Omit<NativeLink, 'node'> & {
  role: string
  attempt: string
  lease: number
  state: string
  read: (after: number) => Parameters<NativeWindow['page']>[1]
}

// Retain metadata and cursors only, never output buffers, read closures or run objects.
type Slot = { key: string; after: number; state: string }
type Target = { runId: string } | { flowId: string; version: number }
type View = {
  owner: string
  id: string
  target: Target
  attempt?: string
  host?: string
  nodes: string[]
  selected: number
  sent?: number
  revision: number
  expires: number
  child?: NativeWindow
  version?: number
  graph?: string
  nextCheck?: number
  slots: (Slot | undefined)[]
  next: number
}

function caption(value: string | undefined, fallback = '') {
  const text = clean(value ?? '').replace(/\s+/g, ' ').trim()
  return !text || looksSecret(text) || /:\/\/|[a-z]:[\\/]|^[/\\]|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(text)
    ? fallback : [...text].slice(0, 96).join('')
}

export function nodes(source: Run | FlowRecord): Node[] {
  if ('graph' in source) return source.graph.nodes
  return source.input.graph?.nodes ?? Object.keys(source.team!.roles).map((id, i) => ({
    id, kind: 'Agent', label: id, x: (i % 4) * 240, y: Math.floor(i / 4) * 150, config: {},
  }))
}

export function graph(source: Run | FlowRecord, list: Node[]): NativeGraph {
  const run = 'input' in source ? source : undefined
  const canvas = 'graph' in source ? source.graph : source.input.graph
  const index = new Map(list.map((node, i) => [node.id, i]))
  const roles = run?.team?.roles ?? {}
  const nodes = list.map((node) => {
    const r = node.kind === 'Agent' && Object.hasOwn(roles, node.id) ? roles[node.id] : undefined
    const step = run?.trace?.findLast(t => t.id === node.id)
    const state = !run ? 'saved' : r?.sourceAttempt && r.state === 'completed' ? 'reused' :
      r?.verdict || r?.state || step?.state || 'queued'
    return {
      id: node.id, name: caption(node.label, node.kind), state,
      provider: r?.provider ?? node.config.provider ?? (node.kind === 'Agent' ? 'agent' : 'host'),
      model: caption(r?.actualModel ?? r?.model ?? node.config.model),
      x: node.x, y: node.y, attempt: r?.attemptId ?? '', parent: '',
    }
  })
  const edges: NativeGraph['edges'] = []
  const incoming = list.map(() => [] as number[])
  const plans = list.map(() => new Set<number>())
  const endpoints = list.map(ports)
  for (const edge of canvas?.edges ?? []) {
    const [src, out] = edge.from.split('.'), [dst, input] = edge.to.split('.')
    const from = index.get(src), to = index.get(dst)
    if (from === undefined || to === undefined) continue
    incoming[to].push(from)
    if (out === 'plan' && input === 'plan' && list[from].kind === 'Agent') plans[to].add(from)
    const output = endpoints[from].outputs.find(p => p.name === out)?.label ?? out
    const target = endpoints[to].inputs.find(p => p.name === input)?.label ?? input
    edges.push({ from, to, label: caption(output) + ' → ' + caption(target) })
  }
  // Match swarm-strip's nearest upstream agents, including host-only fan-in.
  for (const [i, n] of list.entries()) {
    if (n.kind !== 'Agent') continue
    const parents = new Set<number>(), seen = new Set<number>([i])
    const visit = (to: number) => {
      for (const from of incoming[to]) {
        if (seen.has(from)) continue
        seen.add(from)
        if (list[from].kind === 'Agent') parents.add(from)
        else if (['Merge', 'Condition', 'Retry', 'Check'].includes(list[from].kind)) visit(from)
      }
    }
    visit(i)
    const sources = plans[i].size === 1 ? plans[i] : parents
    if (sources.size === 1) nodes[i].parent = nodes[[...sources][0]].id
  }
  return {
    runId: source.id, title: caption(canvas?.name, run?.input.recipe ?? '워크플로우'),
    nodes, edges, ...(!run ? { saved: true } : {}),
  }
}

function gone(): never { throw new Problem(404, 'NATIVE_VIEW_EXPIRED') }

function current(engine: Engine, target: Target): Run | FlowRecord {
  if (!features.pc || !features.teams || engine.stopped || engine.store.recoveryOnly || requiresLocalInference())
    throw new Problem(403, 'NATIVE_VIEW_DENIED')
  if ('flowId' in target) {
    if (!features.canvas) throw new Problem(403, 'NATIVE_VIEW_DENIED')
    try {
      // Read the current canonical head. Never ask for a historical revision
      // or run a planning operation to reconstruct a graph.
      const record = getFlow(engine.store, target.flowId)
      if (record.version === target.version) return record
    } catch (e) {
      if (!(e instanceof Problem && e.status === 404)) throw e
    }
    gone()
  }
  const { runId } = target
  const run = engine.store.get(runId)
  if (!run.team || run.collected || run.id !== runId || !run.attemptId || run.supersededBy ||
      (run.sessionState && run.sessionState !== 'open') || requiresLocalInference(run.input) ||
      (run.editLease && run.editLease.status !== 'collected') ||
      ((run.input.recipe === 'canvas' || run.input.graph) && !features.canvas) ||
      !active.includes(run.state) || run.state === 'cancelling' ||
      engine.slots.get(runId)?.controller.signal.aborted ||
      !engine.slots.get(runId)?.team?.live?.controllable(run)) {
    throw new Problem(403, 'NATIVE_VIEW_DENIED')
  }
  return run
}

export function registerNativeViews(
  app: FastifyInstance,
  engine: Engine,
  pc: (req: FastifyRequest) => void,
  sessions: (owner: string, run: Run) => NativeSession[],
  launch = launchNative,
) {
  const views = new Map<string, View>()
  let timer: NodeJS.Timeout | undefined

  function drop(v: View) {
    if (views.get(v.owner) !== v) return
    views.delete(v.owner)
    if (!views.size) { clearInterval(timer); timer = undefined }
    v.child?.close()
  }
  function lookup(b: { owner: string; view: string }) {
    const v = views.get(b.owner)
    if (!v || v.id !== b.view) gone()
    return v
  }
  function refresh(v: View) {
    try {
      if (views.get(v.owner) !== v || v.expires <= Date.now() || v.child?.closed) gone()
      const source = current(engine, v.target)
      const list = nodes(source)
      if (('input' in source && (v.attempt !== source.attemptId || v.host !== source.hostSessionId)) ||
          v.nodes.length !== list.length || list.some((n,i) => n.id !== v.nodes[i])) gone()
      if ('graph' in source) v.nextCheck = Date.now() + 500
      return { source, list }
    } catch (error) {
      drop(v)
      throw error
    }
  }
  function pick(v: View, selected: number) {
    if (v.selected !== selected) { v.selected = selected; v.revision++ }
  }
  function select(v: View, child: NativeWindow) {
    if (!child.busy && v.sent !== v.selected) {
      child.select(v.selected)
      v.sent = v.selected
    }
  }

  function update(v: View) {
    // Saved views have no terminal to poll. Recheck the head on each heartbeat
    // and while idle, without retaining the workflow configuration in memory.
    if (v.nextCheck && Date.now() < Math.min(v.nextCheck, v.expires) && v.sent === v.selected) return
    const { source, list } = refresh(v)
    const child = v.child
    if (!child) return
    if ('graph' in source) {
      if (child.busy) return
      if (v.version === undefined) {
        child.graph(graph(source, list))
        v.version = source.version
      }
      select(v, child)
      return
    }
    const run = source
    const available = new Map<string, { session: NativeSession; node: number }>()
    for (const s of sessions(v.owner, run)) {
      const node = v.nodes.indexOf(s.role)
      if (node < 0 || list[node].kind !== 'Agent' || !s.attempt ||
          run.team!.roles[s.role]?.attemptId !== s.attempt) continue
      const key = JSON.stringify([node, s.attempt, s.call, s.session, s.lease, s.cols, s.rows])
      available.set(key, { session: s, node })
    }
    // Revoke before a slot is reused. If the pipe cannot accept revocation,
    // close it rather than leaving stale terminal content on screen.
    for (const [i, slot] of v.slots.entries()) {
      if (slot && !available.has(slot.key)) {
        if (child.busy) return drop(v)
        child.bind(i, null)
        v.slots[i] = undefined
      }
    }
    if (child.busy) return
    if (v.version !== run.stateVersion) {
      const data = graph(run, list)
      const fingerprint = JSON.stringify(data)
      if (v.graph !== fingerprint) {
        child.graph(data)
        v.graph = fingerprint
      }
      v.version = run.stateVersion
    }
    select(v, child)
    for (const [key, { node, session: s }] of available) {
      if (child.busy) return
      if (v.slots.some(slot => slot?.key === key)) continue
      const i = v.slots.findIndex(slot => !slot)
      if (i < 0) break
      const { session, call, cols, rows, through } = s
      child.bind(i, { node, session, call, cols, rows, through })
      v.slots[i] = { key, after: 0, state: '' }
    }
    let budget = 4
    for (let n = 0; n < v.slots.length && budget && !child.busy; n++) {
      const i = v.next
      v.next = (i + 1) % v.slots.length
      const slot = v.slots[i]
      if (!slot) continue
      const { session: s } = available.get(slot.key)!
      if (slot.after === s.through && s.state === slot.state) continue
      const page = s.read(slot.after)
      child.page(i, page)
      slot.after = page.cursor
      slot.state = page.state
      budget--
    }
  }

  app.post('/api/studio/native/open', async req => {
    pc(req)
    const b = open.parse(req.body)
    const target = 'runId' in b ? { runId: b.runId } : { flowId: b.flowId, version: b.version }
    const source = current(engine, target), list = nodes(source)
    if (views.has(b.owner)) throw new Problem(409, 'NATIVE_VIEW_ACTIVE')
    if (views.size >= limit) throw new Problem(429, 'NATIVE_VIEW_LIMIT')
    const ids = list.map(n => n.id)
    const selected = b.selected ? ids.indexOf(b.selected) : Math.max(0, list.findIndex(n => n.kind === 'Agent'))
    if (!ids.length || selected < 0 || ids.length > 64 || new Set(ids).size !== ids.length)
      throw new Problem(409, 'NATIVE_NODE_CHANGED')
    const v: View = {
      owner: b.owner, id: randomUUID(), target,
      ...('input' in source ? { attempt: source.attemptId, host: source.hostSessionId } : {}),
      nodes: ids, selected, revision: 1, expires: Date.now() + timeout, slots: Array(8).fill(undefined), next: 0,
    }
    views.set(v.owner, v)
    timer ??= setInterval(() => {
      for (const item of views.values()) {
        try { update(item) } catch { drop(item) }
      }
    }, 100).unref()
    try {
      const child = await launch(index => {
        if (!Number.isInteger(index) || index < 0 || index >= v.nodes.length) return
        try { refresh(v) } catch { return }
        pick(v, index)
        // A previous PC selection may still be queued ahead of this pick.
        // Confirm the last accepted value in pipe order. S never produces PICK.
        v.sent = undefined
      }, () => drop(v))
      if (views.get(v.owner) !== v) { child.close(); gone() }
      v.child = child
      update(v)
      if (child.closed || views.get(v.owner) !== v) gone()
      return { view: v.id, protocol: 2 }
    } catch (error) {
      drop(v)
      throw error
    }
  })
  app.post('/api/studio/native/sync', async req => {
    pc(req)
    const b = sync.parse(req.body), v = lookup(b)
    const matches = 'runId' in b
      ? 'runId' in v.target && b.runId === v.target.runId
      : 'flowId' in v.target && b.flowId === v.target.flowId && b.version === v.target.version
    if (!matches) { drop(v); gone() }
    refresh(v)
    if (b.change && b.selected) {
      const selected = v.nodes.indexOf(b.selected)
      if (selected < 0) throw new Problem(409, 'NATIVE_NODE_CHANGED')
      pick(v, selected)
      try { select(v, v.child!) } catch (error) { drop(v); throw error }
    }
    v.expires = Date.now() + timeout
    return { selected: v.nodes[v.selected], revision: v.revision }
  })
  app.post('/api/studio/native/close', async req => {
    pc(req)
    drop(lookup(close.parse(req.body)))
    return { ok: true }
  })
  app.addHook('onClose', async () => {
    for (const v of views.values()) drop(v)
  })
}

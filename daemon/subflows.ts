import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { id, Problem, looksSecret } from '../shared/contracts.ts'
import { graphSchema, z } from '../shared/flow.ts'
import { hashBody } from '../shared/local.ts'
import {
  analyze,
  compatible,
  makeNode,
  ports,
  validateShape,
  type Graph,
  type Node,
  type Edge,
} from '../web/graph.js'
import { fragmentIssues, isMember, validFragments, type Fragment } from '../web/fragments.js'
import type { Engine } from './engine.ts'
import type { Store } from './store.ts'

type Reader = (req: FastifyRequest) => string
const history = 'subflow-version',
  head = 'subflow-head'
const maxDepth = 3,
  maxAgents = 12
const revision = z.number().int().positive()
const member = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/)
const title = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((s) => !looksSecret(s) && !/\p{Cc}/u.test(s))
const assignment = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[\p{L}\p{N}_.-]+$/u)
  .refine((s) => !looksSecret(s))
const selection = z
  .strictObject({
    graph: graphSchema,
    nodes: z.array(member).min(1).max(32),
    name: title,
    taskIds: z.record(member, assignment).optional(),
    id: id.optional(),
    expectedVersion: revision.optional(),
  })
  .refine((p) => !!p.id === !!p.expectedVersion)
const pointer = z.strictObject({ id, version: revision })
const insertInput = pointer.extend({ graph: graphSchema, replaceVersion: revision.optional() })
type Input = z.infer<typeof selection>
type Pin = z.infer<typeof pointer>
type Boundary = {
  side: 'in' | 'out'
  ref: string
  type: string
  external: string
  kind: Node['kind']
  settingsHash?: string
}
type Task = { node: string; id: string; role: string; writes: string[] }
type Definition = {
  id: string
  version: number
  name: string
  digest: string
  createdAt: string
  nodes: Node[]
  edges: Edge[]
  ports: Boundary[]
  tasks: Task[]
  dependencies: Fragment[]
  depth: number
  limits: Pick<Graph, 'localOnly' | 'scope' | 'maxParallel' | 'timeoutSec' | 'maxCalls'>
  files: string[]
  tests: string[]
}
function requireThat(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Problem(409, code)
}
const owner = (ref: string) => ref.split('.')[0]
const mapped = (ref: string, rename: Record<string, string>) => rename[owner(ref)] + '.' + ref.split('.')[1]
const normalized = (paths: string[] = []) => paths.map((p) => p.replaceAll('\\', '/')).sort()
const keyOf = (pin: Pin) => pin.id + '/' + pin.version
const compact = (d: Definition) => ({
  id: d.id,
  version: d.version,
  name: d.name,
  digest: d.digest,
  depth: d.depth,
  createdAt: d.createdAt,
  tasks: d.tasks.length,
})
const stamp = ({ digest, ...body }: Definition) => hashBody(body)
const find = (g: Graph, id: string) => g.nodes.find((n) => n.id === id)
const wireKeys = (edges: Edge[]) => edges.map((e) => e.from + '>' + e.to).sort()

function resolveVersion(store: Store, pin: Pin) {
  const row = store.find<Definition>(history, keyOf(pin))
  requireThat(row && row.id === pin.id && row.version === pin.version, 'SUBFLOW_VERSION_MISSING')
  requireThat(row.digest === stamp(row) && validFragments(row.dependencies), 'DAMAGED_SUBFLOW')
  return row
}
function resolvePin(store: Store, pin: Fragment) {
  const row = resolveVersion(store, pin)
  requireThat(row.digest === pin.digest && row.name === pin.name, 'SUBFLOW_VERSION_CHANGED')
  return row
}
function checkTree(
  store: Store,
  row: Definition,
  seen = new Set<string>(),
  ancestors: string[] = [],
): number {
  requireThat(!ancestors.includes(row.id), 'RECURSIVE_SUBFLOW')
  requireThat(ancestors.length < maxDepth, 'SUBFLOW_DEPTH')
  requireThat(!seen.has(row.id), 'DUPLICATE_SUBFLOW')
  seen.add(row.id)
  const depth =
    1 +
    Math.max(
      0,
      ...row.dependencies.map((d) => checkTree(store, resolvePin(store, d), seen, [...ancestors, row.id])),
    )
  requireThat(row.depth === depth, 'SUBFLOW_DEPTH')
  return depth
}
function boundary(graph: Graph, wire: Edge, incoming: boolean): Boundary {
  const a = find(graph, owner(wire.from)),
    b = find(graph, owner(wire.to))
  const out = a && ports(a).outputs.find((p) => p.name === wire.from.split('.')[1])
  const input = b && ports(b).inputs.find((p) => p.name === wire.to.split('.')[1])
  requireThat(a && b && out && input && compatible(out, input), 'PORT_TYPE_MISMATCH')
  return {
    ref: incoming ? wire.to : wire.from,
    side: incoming ? 'in' : 'out',
    external: incoming ? wire.from : wire.to,
    kind: (incoming ? a : b).kind,
    type: out.type,
    ...(incoming && a.kind === 'Settings' ? { settingsHash: hashBody(a.config) } : {}),
  }
}
function inspect(graph: Graph, ids: Set<string>) {
  const edges: Edge[] = [],
    outside: Boundary[] = []
  for (const wire of graph.edges) {
    const from = ids.has(owner(wire.from)),
      to = ids.has(owner(wire.to))
    if (from && to) edges.push(wire)
    else if (from || to) outside.push(boundary(graph, wire, to))
  }
  return { edges, outside }
}
function grants(graph: Graph) {
  const ws = graph.nodes.find((n) => n.kind === 'Workspace')?.config
  return { files: normalized(ws?.files), tests: normalized(ws?.tests) }
}
function samePort(a: Boundary, b: Boundary) {
  return a.side === b.side && a.ref === b.ref && a.type === b.type && a.settingsHash === b.settingsHash
}
function checkInstance(store: Store, graph: Graph, pin: Fragment, row: Definition, strict: boolean) {
  const ids = Object.values(pin.members)
  requireThat(ids.length === row.nodes.length, 'SUBFLOW_MEMBER_CHANGED')
  for (const n of row.nodes) {
    const actual = find(graph, pin.members[n.id])
    requireThat(
      actual && n.kind === actual.kind && hashBody(n.config) === hashBody(actual.config),
      'SUBFLOW_MEMBER_CHANGED',
    )
  }
  const { edges, outside } = inspect(graph, new Set(ids))
  const projected = row.edges.map((e) => ({
    from: mapped(e.from, pin.members),
    to: mapped(e.to, pin.members),
  }))
  requireThat(hashBody(wireKeys(edges)) === hashBody(wireKeys(projected)), 'SUBFLOW_WIRING_CHANGED')
  const expected = row.ports.map((p) => ({ ...p, ref: mapped(p.ref, pin.members) }))
  for (const port of outside) {
    const index = expected.findIndex((e) => samePort(e, port))
    requireThat(index !== -1, 'SUBFLOW_PORT_CHANGED')
    expected.splice(index, 1)
  }
  if (strict) requireThat(!expected.some((p) => p.side === 'in'), 'SUBFLOW_INPUT_MISSING')
  const cap = row.limits
  const selected = grants(graph)
  requireThat(!cap.localOnly || graph.localOnly, 'SUBFLOW_LOCAL_ONLY')
  requireThat(
    !graph.localOnly ||
      !row.nodes.some((n) => n.kind === 'Agent' && !['ollama', 'lmstudio'].includes(n.config.provider ?? '')),
    'LOCAL_ONLY_REQUIRED',
  )
  requireThat(
    graph.timeoutSec <= cap.timeoutSec &&
      graph.maxCalls <= cap.maxCalls &&
      row.tasks.length <= graph.maxCalls &&
      Math.min(graph.maxParallel, row.tasks.length) <= cap.maxParallel,
    'SUBFLOW_BUDGET',
  )
  requireThat(
    !row.tasks.some((t) => t.writes.length) ||
      (cap.scope !== 'read_only' &&
        graph.scope !== 'read_only' &&
        (cap.scope === 'applicable' || graph.scope !== 'applicable')),
    'SUBFLOW_SCOPE',
  )
  requireThat(
    selected.files.every((p) => row.files.includes(p)) && selected.tests.every((p) => row.tests.includes(p)),
    'SUBFLOW_SCOPE',
  )
  if (strict)
    requireThat(
      row.tasks.every((t) =>
        t.writes.every((p) => (t.role === 'test' ? selected.tests : selected.files).includes(p)),
      ),
      'SUBFLOW_SCOPE',
    )
  for (const dep of row.dependencies) {
    const nested = {
      ...dep,
      members: Object.fromEntries(Object.entries(dep.members).map(([id, outer]) => [id, pin.members[outer]])),
    }
    checkInstance(store, graph, nested, resolvePin(store, dep), strict)
  }
}
// Resolve only pinned metadata. Never put fragment prompts or paths on the control channel.
export function executionFragments(store:Store,graph:Graph){
  type Tree={id:string;version:number;depth:number;digest:string;children:Tree[]}
  const seen=new Set<string>()
  function project(row:Definition):Tree {
    return {id:row.id,version:row.version,depth:row.depth,digest:row.digest,
      children:row.dependencies.map(pin=>project(resolvePin(store,pin)))}
  }
  return (graph.fragments??[]).map(pin=>{
    const row=resolvePin(store,pin)
    checkTree(store,row,seen)
    return project(row)
  })
}
export function assertFragments(store: Store, graph: Graph, strict = true) {
  if (!graph.fragments?.length) return
  const problem = fragmentIssues(graph)[0]
  if (problem) throw new Problem(409, problem.code)
  const seen = new Set<string>(),
    used = new Set<string>()
  const attached = new Set(graph.fragments.flatMap((pin) => Object.values(pin.members)))
  for (const node of graph.nodes)
    if (node.kind === 'Agent' && !attached.has(node.id)) used.add(node.id.toLowerCase())
  for (const pin of graph.fragments) {
    const row = resolvePin(store, pin)
    checkTree(store, row, seen)
    checkInstance(store, graph, pin, row, strict)
    for (const task of row.tasks) {
      const key = task.id.normalize('NFC').toLowerCase()
      requireThat(!used.has(key), 'DUPLICATE_TASK')
      used.add(key)
    }
  }
}
function capture(store: Store, input: Input, id: string, version: number): Definition {
  const { graph } = input,
    ids = new Set(input.nodes)
  requireThat(ids.size === input.nodes.length, 'DUPLICATE_TASK')
  const nodes = graph.nodes.filter((n) => ids.has(n.id))
  requireThat(nodes.length === ids.size && nodes.every(isMember), 'SUBFLOW_HOST_NODE')
  assertFragments(store, graph, false)
  const ancestors = graph.fragments?.filter((p) => Object.values(p.members).some((k) => ids.has(k))) ?? []
  requireThat(
    ancestors.every((p) => Object.values(p.members).every((k) => ids.has(k))),
    'SUBFLOW_PARTIAL_GROUP',
  )
  const inherited = new Map<string, string>()
  let depth = 1
  for (const pin of ancestors) {
    const row = resolvePin(store, pin)
    depth = Math.max(depth, 1 + checkTree(store, row, new Set(), [id]))
    for (const t of row.tasks) inherited.set(pin.members[t.node], t.id)
  }
  const { files, tests } = grants(graph)
  const agents = nodes.filter((n) => n.kind === 'Agent')
  requireThat(agents.length <= maxAgents, 'SUBFLOW_TASK_LIMIT')
  requireThat(
    Object.keys(input.taskIds ?? {}).every((k) => agents.some((n) => n.id === k)),
    'UNKNOWN_TASK',
  )
  const tasks = agents.map((n) => {
    const role = n.config.role
    requireThat(role && n.config.provider, 'ROLE_REQUIRED')
    const inheritedId = inherited.get(n.id)
    const task = input.taskIds?.[n.id] ?? inheritedId ?? n.id
    requireThat(!inheritedId || task === inheritedId, 'SUBFLOW_TASK_CHANGED')
    const scope = role === 'code' ? files : role === 'test' ? tests : []
    const writes = n.config.paths?.length ? normalized(n.config.paths) : scope
    requireThat(
      writes.every((p) => scope.includes(p)) && ((role !== 'code' && role !== 'test') || writes.length),
      'SUBFLOW_SCOPE',
    )
    return { node: n.id, id: task, role, writes }
  })
  const { scope, localOnly, maxParallel, maxCalls, timeoutSec } = graph
  const { edges, outside } = inspect(graph, ids)
  const row: Definition = {
    id,
    version,
    name: input.name,
    createdAt: new Date().toISOString(),
    digest: '',
    nodes,
    edges,
    ports: outside,
    dependencies: ancestors,
    depth,
    tasks,
    files,
    tests,
    limits: { scope, localOnly, maxParallel, maxCalls, timeoutSec },
  }
  row.digest = stamp(row)
  return row
}
function bind(graph: Graph, row: Definition, members: Record<string, string>): Graph {
  const ids = new Set(Object.values(members))
  const rest = (graph.fragments ?? []).filter((p) => !Object.values(p.members).some((k) => ids.has(k)))
  const { id, version, name, digest } = row
  return { ...graph, fragments: [...rest, { id, version, name, digest, members }] }
}
function grouped(graph: Graph, row: Definition) {
  return bind(graph, row, Object.fromEntries(row.nodes.map((n) => [n.id, n.id])))
}
function publish(store: Store, row: Definition) {
  checkTree(store, row)
  requireThat(!store.find(history, keyOf(row)), 'STALE_SUBFLOW_VERSION')
  store.save(history, keyOf(row), row)
  store.save(head, row.id, compact(row))
  return { id: '', actionResult: { id: row.id, version: row.version } }
}

function insert(store: Store, body: z.infer<typeof insertInput>) {
  const graph = structuredClone(body.graph),
    record = resolveVersion(store, body)
  assertFragments(store, graph, false)
  const old = graph.fragments?.find((p) => p.id === record.id)
  requireThat(old?.version === body.replaceVersion, 'STALE_SUBFLOW_VERSION')
  const replaced = new Set(Object.values(old?.members ?? {}))
  const previous = inspect(graph, replaced).outside
  graph.nodes = graph.nodes.filter((n) => !replaced.has(n.id))
  graph.edges = graph.edges.filter((e) => !replaced.has(owner(e.from)) && !replaced.has(owner(e.to)))
  graph.fragments = graph.fragments?.filter((p) => p !== old) ?? []
  const members: Record<string, string> = {}
  const dx = 40 - Math.min(...record.nodes.map((n) => n.x)),
    dy = Math.max(0, ...graph.nodes.map((n) => n.y + 330)) - Math.min(...record.nodes.map((n) => n.y))
  for (const source of record.nodes) {
    let id = old?.members[source.id] ?? source.id,
      i = 1
    while (find(graph, id)) id = 'g' + ++i + '_' + source.id.slice(0, 32)
    members[source.id] = id
    const orig = find(body.graph, old?.members[source.id] ?? '')
    graph.nodes.push({ ...source, id, x: orig?.x ?? source.x + dx, y: orig?.y ?? source.y + dy })
  }
  for (const edge of record.edges)
    graph.edges.push({ from: mapped(edge.from, members), to: mapped(edge.to, members) })
  // Only reconnect a matching, originally-declared endpoint. Never displace a user's occupied input.
  const open: string[] = []
  for (const p of record.ports) {
    // Match each original consumer of a shared output at most once.
    const same = (q: Boundary) =>
      q.side === p.side &&
      q.ref === old?.members[owner(p.ref)] + '.' + p.ref.split('.')[1] &&
      q.type === p.type
    const exact = previous.findIndex((q) => same(q) && q.external === p.external)
    const index = exact < 0 ? previous.findIndex(same) : exact
    const back = index < 0 ? undefined : previous.splice(index, 1)[0]
    const outside = back?.external ?? p.external
    const ref = mapped(p.ref, members)
    const wire = p.side === 'in' ? { from: outside, to: ref } : { from: ref, to: outside }
    const a = find(graph, owner(wire.from)),
      b = find(graph, owner(wire.to))
    const out = a && ports(a).outputs.find((v) => v.name === wire.from.split('.')[1])
    const input = b && ports(b).inputs.find((v) => v.name === wire.to.split('.')[1])
    const external = find(graph, owner(outside))
    if (
      !external ||
      Object.values(members).includes(external.id) ||
      external.kind !== p.kind ||
      !input ||
      out?.type !== p.type ||
      !compatible(out, input) ||
      (p.settingsHash && hashBody(external.config) !== p.settingsHash) ||
      graph.edges.some((e) => e.to === wire.to && (!input.many || e.from === wire.from))
    ) {
      open.push(ref)
      continue
    }
    graph.edges.push(wire)
  }
  const result = bind(graph, record, members)
  requireThat(validateShape(result), 'SUBFLOW_GRAPH_LIMIT')
  assertFragments(store, result, false)
  return { graph: result, record, open }
}

// Portable recipes deliberately have no untrusted free-form strings. Flatten groups
// into ordinary typed roles, drop machine-local pins, clear assignments and permissions.
export function portableRecipe(source: Graph) {
  requireThat(validateShape(source), 'INVALID_RECIPE')
  const keep = source.nodes.filter((n) => n.kind !== 'Approval' && n.kind !== 'Apply')
  const ids = Object.fromEntries(keep.map((n, i) => [n.id, 'node' + (i + 1)]))
  const groups=new Map<string,string>()
  const nodes = keep.map((n) => {
    const result = makeNode(n.kind, ids[n.id], n.x, n.y)
    const c = n.config
    if (n.kind === 'Agent') {
      if(c.groupId) {
        if(!groups.has(c.groupId))groups.set(c.groupId,'group'+(groups.size+1))
        result.config.groupId=groups.get(c.groupId)
      }
      if(c.groupAttempts!==undefined)result.config.groupAttempts=c.groupAttempts
      result.config.role = c.role ?? 'plan'
      result.config.provider = c.provider ?? 'ollama'
      result.config.required = c.required !== false
      result.config.readOnly = !!c.readOnly
      result.label = makeNode('Agent', ids[n.id], 0, 0, { role: result.config.role }).label
    }
    if (n.kind === 'Condition' && c.op) result.config.op = c.op
    if (n.kind === 'Retry' && c.role) result.config.role = c.role
    if (n.kind === 'Check') {
      if (c.join) result.config.join = c.join
      result.config.mode = c.mode ?? 'integrate'
      result.config.requireTest = !!c.requireTest
      result.config.minSuccess = c.minSuccess ?? 1
    }
    return result
  })
  const edges: Edge[] = []
  for (const e of source.edges) {
    const a = find(source, owner(e.from)),
      b = find(source, owner(e.to))
    if (
      !a ||
      !b ||
      !ids[a.id] ||
      !ids[b.id] ||
      !ports(a).outputs.some((v) => a.id + '.' + v.name === e.from) ||
      !ports(b).inputs.some((v) => b.id + '.' + v.name === e.to)
    )
      continue
    const from = mapped(e.from, ids)
      .replace(/\.finalChecks$/, '.checks')
      .replace(/\.final$/, '.candidate')
    edges.push({ from, to: mapped(e.to, ids) })
  }
  const graph: Graph = {
    schema: 1,
    name: '가져온 레시피',
    scope: source.scope === 'read_only' ? 'read_only' : 'proposal_only',
    localOnly: source.localOnly,
    maxCalls: source.maxCalls,
    maxParallel: source.maxParallel,
    timeoutSec: source.timeoutSec,
    nodes,
    edges,
  }
  requireThat(validateShape(graph), 'INVALID_RECIPE')
  return { format: 'agent-canvas.recipe/1', graph }
}
export function registerSubflows(app: FastifyInstance, engine: Engine, key: Reader) {
  const { store } = engine
  const size = { bodyLimit: 1024 * 1024 }
  app.get('/api/subflows', async () => ({
    flows: store
      .keys(head)
      .map((k) => store.read<ReturnType<typeof compact>>(head, k))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  }))
  app.get('/api/subflows/:id/versions/:version', async (req) => {
    const pin = z.strictObject({ id, version: z.coerce.number().int().positive() }).parse(req.params)
    const row = resolveVersion(store, pin)
    checkTree(store, row)
    return row
  })
  app.post('/api/subflows', size, async (req) => {
    requireThat(!engine.stopped, 'STOPPING')
    const body = selection.parse(req.body)
    const { receipt } = store.claim(key(req), 'subflow-save', body.id ?? 'new', body, () => {
      if (body.id)
        requireThat(store.find<Pin>(head, body.id)?.version === body.expectedVersion, 'STALE_SUBFLOW_VERSION')
      const row = capture(store, body, body.id ?? randomUUID(), (body.expectedVersion ?? 0) + 1)
      const result = grouped(body.graph, row)
      requireThat(validateShape(result), 'SUBFLOW_GRAPH_LIMIT')
      const permit = publish(store, row)
      assertFragments(store, result, true)
      return permit
    })
    const record = resolveVersion(store, pointer.parse(receipt.result))
    return { record, graph: grouped(body.graph, record) }
  })
  app.post('/api/subflows/copy', async (req) => {
    requireThat(!engine.stopped, 'STOPPING')
    const body = pointer.extend({ name: title }).parse(req.body)
    const { receipt } = store.claim(key(req), 'subflow-copy', body.id, body, () => {
      const copied = {
        ...resolveVersion(store, body),
        id: randomUUID(),
        version: 1,
        name: body.name,
        createdAt: new Date().toISOString(),
      }
      copied.digest = stamp(copied)
      return publish(store, copied)
    })
    return resolveVersion(store, pointer.parse(receipt.result))
  })
  app.post('/api/subflows/insert', size, async (req) => insert(store, insertInput.parse(req.body)))
  app.post('/api/subflows/export', size, async (req) => {
    const body = z.strictObject({ graph: z.custom<Graph>(validateShape) }).parse(req.body)
    return portableRecipe(body.graph)
  })
  app.post('/api/subflows/import', size, async (req) => {
    const recipe = z
      .strictObject({ format: z.literal('agent-canvas.recipe/1'), graph: graphSchema })
      .parse(req.body)
    const sanitized = portableRecipe(recipe.graph)
    requireThat(hashBody(sanitized) === hashBody(recipe), 'NON_PORTABLE_RECIPE')
    return { graph: sanitized.graph, issues: analyze(sanitized.graph).errors }
  })
}

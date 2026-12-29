import { assertFragments } from './subflows.ts'
import {assertSettings} from './setting-versions.ts'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { id, Problem } from '../shared/contracts.ts'
import { graphSchema, z } from '../shared/flow.ts'
import { hashBody } from '../shared/local.ts'
import { semantic, type Graph } from '../web/graph.js'
import {changedNodes,graphReport} from './rust-graph.ts'
import type { Engine } from './engine.ts'
import type { Store } from './store.ts'

type Reader = (req: FastifyRequest) => string
const revision = z.number().int().positive()
const asVersion = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/)
  .transform(Number)
  .pipe(revision)
const base = z.strictObject({ graph: graphSchema })
const validation = z.strictObject({ graph: z.unknown() })
const saveInput = base
  .extend({ id: id.optional(), expectedVersion: revision.optional() })
  .refine((x) => (x.id === undefined) === (x.expectedVersion === undefined))
const pointer = z.strictObject({ id, version: revision })
const keyOf = (flowId: string, version: number) => flowId + '/' + version
export type FlowMeta = { id: string; name: string; version: number; graphHash: string; updatedAt: string }
export type FlowRecord = FlowMeta & { graph: Graph }
const head = 'flow-head',
  history = 'flow-version',
  summary = 'flow-meta'
function digest(graph: Graph) {
  return hashBody(semantic(graph))
}

function readHead(store: Store, flowId: string) {
  const current = store.find<FlowMeta>(head, flowId)
  if (!current) throw new Problem(404, 'FLOW_NOT_FOUND')
  if (current.id !== flowId || !revision.safeParse(current.version).success)
    throw new Problem(503, 'DAMAGED_RECORD')
  return current
}
export function getFlow(store: Store, flowId: string, version?: number): FlowRecord {
  const latest = readHead(store, id.parse(flowId))
  const wanted = version === undefined ? latest.version : revision.parse(version)
  if (wanted > latest.version) throw new Problem(404, 'FLOW_VERSION_NOT_FOUND')
  const row = store.read<FlowRecord>(history, keyOf(flowId, wanted))
  if (row.id !== flowId || row.version !== wanted || row.graphHash !== digest(row.graph))
    throw new Problem(503, 'DAMAGED_RECORD')
  assertFragments(store, row.graph, false)
  return row
}

// Drafts can be incomplete. Saving never resolves a model, evaluates a hook,
// probes a project path, or grants permission to execute any part of the graph.
function saveFlow(store: Store, requestKey: string, body: ReturnType<typeof saveInput.parse>) {
  const graph = body.graph
  assertFragments(store, graph, false)
  for(const node of graph.nodes)if(node.kind==='Settings')assertSettings(store,node.config)
  const { receipt } = store.claim(requestKey, 'flow-save', body.id ?? 'new', body, () => {
    const flowId = body.id ?? randomUUID()
    if (body.id && readHead(store, flowId).version !== body.expectedVersion)
      throw new Problem(409, 'STALE_FLOW_VERSION')
    const version = (body.expectedVersion ?? 0) + 1,
      key = keyOf(flowId, version)
    if (store.find(history, key)) throw new Problem(409, 'STALE_FLOW_VERSION')
    const meta: FlowMeta = {
      id: flowId,
      name: graph.name,
      version,
      graphHash: digest(graph),
      updatedAt: new Date().toISOString(),
    }
    // Write the immutable version, listing index and receipt in one transaction.
    store.save(history, key, { ...meta, graph })
    store.save(summary, key, meta)
    store.save(head, flowId, meta)
    return { id: '', actionResult: { id: flowId, version } }
  })
  const ref = pointer.parse(receipt.result)
  return getFlow(store, ref.id, ref.version)
}
async function compare(from: FlowRecord, to: FlowRecord) {
  const a = new Map(from.graph.nodes.map((n) => [n.id, n]))
  const b = new Map(to.graph.nodes.map((n) => [n.id, n]))
  const both = [...b.keys()].filter((k) => a.has(k))
  const added = [...b.keys()].filter((k) => !a.has(k))
  const removed = [...a.keys()].filter((k) => !b.has(k))
  const changed = both.filter(
    (k) => a.get(k)!.kind !== b.get(k)!.kind || hashBody(a.get(k)!.config) !== hashBody(b.get(k)!.config),
  )
  const moved = both.filter((k) => a.get(k)!.x !== b.get(k)!.x || a.get(k)!.y !== b.get(k)!.y)
  const renamed = both.filter((k) => a.get(k)!.label !== b.get(k)!.label)
  const semanticChanged = from.graphHash !== to.graphHash
  const diff = (x: Graph, y: Graph) =>
    x.edges.filter((edge) => !y.edges.some((e) => e.from === edge.from && e.to === edge.to))
  return {
    from,
    to,
    semanticChanged,
    layoutOnly: !semanticChanged && moved.length > 0 && !renamed.length && from.name === to.name,
    added,
    removed,
    changed,
    moved,
    renamed,
    addedEdges: diff(to.graph, from.graph),
    removedEdges: diff(from.graph, to.graph),
    affected: semanticChanged ? await changedNodes(from.graph, to.graph) : [],
  }
}
export function registerFlowLibrary(app: FastifyInstance, engine: Engine, key: Reader, param: Reader) {
  const { store } = engine
  app.get('/api/flows', async () => ({
    flows: store
      .keys(head)
      .map((k) => readHead(store, k))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name)),
  }))
  app.get('/api/flows/:id', async (req) => getFlow(store, param(req)))
  app.get('/api/flows/:id/versions', async (req) => {
    const flowId = param(req)
    const last = readHead(store, flowId)
    return {
      versions: Array.from({ length: last.version }, (_, i) =>
        store.read<FlowMeta>(summary, keyOf(flowId, last.version - i)),
      ),
    }
  })
  app.get('/api/flows/:id/versions/:version', async (req) => {
    const version = asVersion.parse((req.params as { version: string }).version)
    return getFlow(store, param(req), version)
  })
  app.get('/api/flows/:id/compare', async (req) => {
    const { from, to } = z.strictObject({ from: asVersion, to: asVersion }).parse(req.query)
    const flowId = param(req)
    return compare(getFlow(store, flowId, from), getFlow(store, flowId, to))
  })
  app.post('/api/flows/validate', { bodyLimit: 1024 * 1024 }, async (req) => {
    const { graph } = validation.parse(req.body)
    const result = await graphReport(graph)
    const parsed = graphSchema.safeParse(graph)
    if (!parsed.success && result.allowed) throw new Problem(400, 'INVALID_INPUT')
    if (result.allowed) assertFragments(store, graph as Graph)
    return { ...result, graphHash: parsed.success ? digest(parsed.data) : undefined }
  })
  app.post('/api/flows', { bodyLimit: 1024 * 1024 }, async (req) => {
    if (engine.stopped) throw new Problem(409, 'STOPPING')
    return saveFlow(store, key(req), saveInput.parse(req.body))
  })
}

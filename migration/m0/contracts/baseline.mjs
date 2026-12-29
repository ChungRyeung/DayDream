// Reference implementation for the fixed U1–U9 contract inputs.
// Only target calls are DayDream v1.0.0 functions. No model dispatch.
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { changePoint, portion } from '../../../daemon/session-points.ts'
import { nextCron } from '../../../daemon/automations.ts'
import { assignment, canvasAssignment, Problem } from '../../../shared/contracts.ts'
import { hashBody, sha } from '../../../shared/local.ts'
import { forecast, validCostPlan, canonicalCost } from '../../../web/cost-policy.js'
import { analyze, semantic } from '../../../web/graph.js'
import { intent } from '../../../web/pc-outbox.js'
import { mergeOpinions } from '../../../web/review-merge.js'
import { callActivity } from '../../../web/usage-activity.js'
import { replay } from './replay.mjs'

function result(fn) {
  try { return { value: fn() } }
  catch (error) {
    if (!(error instanceof Problem)) throw error
    return { error: error.message, status: error.status }
  }
}

// Reach the private material() check through the public changePoint path.
// No filesystem state is needed. The opaque random point ID is never emitted.
function summaryAt(bytes) {
  const context = { files: [{ path: 'a.ts', hash: sha('fixture') }] }
  const sessions = {
    context: () => context,
    assertOpen: () => ({ revision: 1 }),
    checkSources: () => {},
    store: { find: () => [], checkpoint: () => {}, save: () => {} },
  }
  const size = bytes - Buffer.byteLength(JSON.stringify({ summary: '' }))
  const summary = '가'.repeat(Math.floor(size / 3)) + 'x'.repeat(size % 3)
  assert.equal(Buffer.byteLength(JSON.stringify({ summary })), bytes)
  const run = {
    id: 'fixture-run', hostSessionId: 's', checkpointId: 'c', stateVersion: 1, state: 'stopped',
    input: { dir: 'fixture' }, contextHash: hashBody(context), summary, check: {},
    route: { provider: 'codex' },
  }
  const choice = {
    title: 'm0', hours: 1, files: ['a.ts'], decision: '', unfinished: '',
    summary: true, question: false, failure: false,
  }
  return changePoint(sessions, run, { action: 'save', stateVersion: 1, revision: 1, choice }).id
}

export const observe = {
  U1: ({ goal, ranges, serializedSummaryBytes }) => ({
    ranges: ranges.map(range => result(() => portion(goal, range))),
    summaries: serializedSummaryBytes.map(bytes => result(() => summaryAt(bytes))),
  }),
  U2: rows => rows.map(row => ({
    preset: assignment.safeParse(row).success, canvas: canvasAssignment.safeParse(row).success,
  })),
  U3: ({ limit, rates, invalidChanges }) => ({
    valid: validCostPlan({ limit, rates }), costs: rates.map(forecast),
    ids: canonicalCost({ limit, rates }).rates.map(r => r.id),
    invalidAccepted: invalidChanges.map(change => validCostPlan({ limit, rates: [{ ...rates[0], ...change }] })),
  }),
  U4: ({ graph: base, duplicates }) => {
    const workspace = graph => graph.nodes.find(n => n.kind === 'Workspace').config
    const moved = structuredClone(base)
    moved.nodes[0].x += 5
    moved.nodes.reverse()
    moved.edges.reverse()
    const reordered = structuredClone(base)
    workspace(reordered).files.reverse()
    const repeated = structuredClone(base)
    workspace(repeated).files = [...duplicates]
    return {
      baseValid: analyze(base).allowed,
      paths: workspace(repeated).files,
      errors: analyze(repeated).errors.map(e => e.code),
      movedSame: isDeepStrictEqual(semantic(base), semantic(moved)),
      reorderedSame: isDeepStrictEqual(semantic(base), semantic(reordered)),
    }
  },
  U5: rows => {
    const merged = mergeOpinions(rows)
    return {
      items: merged.items, duplicates: merged.duplicates, disputedVerdicts: merged.disputedVerdicts,
      differentRequests: merged.differentRequests,
    }
  },
  U6: rows => rows.map(([cron, zone, after]) => new Date(nextCron(cron, zone, Date.parse(after))).toISOString()),
  U7: rows => {
    const report = callActivity(rows)
    const totalSent = Object.values(report.purposes).reduce((sum, n) => sum + n, report.unclassified)
    return { ...report, totalSent }
  },
  U8: rows => Promise.all(rows.map(async raw => {
    const parsed = JSON.parse(raw)
    const serialized = JSON.stringify(parsed)
    const pc = await intent('fixture', '/runs', serialized)
    assert.equal(pc.hash, sha(serialized))
    return { raw: pc.hash, normalized: hashBody(parsed) }
  })),
  U9: replay,
}

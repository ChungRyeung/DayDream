import { excluded } from './flow-branches.ts'
import { analyze, semantic } from '../web/graph.js'
import { hashBody } from '../shared/local.ts'
import { Problem, type Run, type Check } from '../shared/contracts.ts'
import type { TextFile } from './workspace.ts'
import type { Store } from './store.ts'

// Freeze resolved routes and policies, never transient status, coordinates or
// a library head that the user is free to change while a run is in progress.
export function graphSeal(run: Run) {
  const { graph, ...input } = run.input
  const routes = Object.values(run.team!.roles).map((r) => [
    r.id,
    r.nodeRole,
    r.provider,
    r.model,
    ...(r.effort || r.outputTokens ? [r.effort, r.outputTokens] : []),
    ...(r.localSteps?[r.localSteps,r.localCheck,r.localDetail]:[]),
    r.identity,
    r.profile,
    r.resourceHash,
    r.skills,
    r.hooks,
    r.target,
    r.required,
    r.writePaths,
    r.context,
    r.memories,
    r.signature,
  ])
  return hashBody([
    run.id,
    run.attemptId,
    run.snapshotHash,
    run.graphHash,
    semantic(graph!),
    input,
    routes,
    run.team!.planHash,
    run.team!.maxCalls,
    run.team!.timeoutSec,
    run.team!.minSuccess,
  ])
}
export function assertCanvas(store: Store, run: Run, policy: string) {
  if (run.input.recipe !== 'canvas' && !run.input.graph && !run.graphHash) return
  const g = run.input.graph
  if (
    !g ||
    run.input.recipe !== 'canvas' ||
    !run.team ||
    !run.snapshotHash ||
    !analyze(g).allowed ||
    hashBody(semantic(g)) !== run.graphHash
  )
    throw new Problem(409, 'INVALID_GRAPH')
  const seal = store.read<{ seal: string; policy: string; repository: string }>('canvas-seal', run.id)
  for (const [node, q] of Object.entries(run.team.human ?? {})) {
    if (
      q.answer &&
      store.read<string>('canvas-answer', q.questionId) !== hashBody([run.id, run.graphHash, node, q.answer])
    )
      throw new Problem(409, 'SNAPSHOT_CHANGED')
  }
  if (
    seal.policy !== policy ||
    graphSeal(run) !== seal.seal ||
    (run.repository !== undefined && seal.repository !== run.repository)
  )
    throw new Problem(409, 'SNAPSHOT_CHANGED')
}
export function canvasEvidence(run: Run, final: TextFile[], checks: Check) {
  const team = run.team!
  const candidate = team.candidates.find((c) => c.id === team.selected)
  return hashBody([
    run.graphHash,
    run.snapshotHash,
    ...(team.human ? [team.human] : []),
    ...(team.instructionHash ? [team.instructionVersion, team.instructionHash] : []),
    team.selected,
    team.winner,
    team.selectedGroups,
    team.selectionHash,
    candidate?.attemptId,
    candidate?.patchHash,
    run.patchHash,
    run.candidateHash,
    run.check,
    team.reviews,
    final,
    checks,
    Object.values(team.roles).map((r) => [
      r.id,
      r.attemptId,
      r.inputHash,
      r.state,
      r.reason,
      r.summary,
      r.patchHash,
      r.targetHash,
      r.verdict,
    ]),
  ])
}
export function validateCanvasDecision(
  store: Store,
  run: Run,
  policy: string,
  files: TextFile[],
  check: Check,
) {
  assertCanvas(store, run, policy)
  const g = run.input.graph,
    t = run.team
  if (
    !g ||
    !t ||
    g.scope !== 'applicable' ||
    !g.nodes.some((n) => n.kind === 'Apply') ||
    !t.selected ||
    !t.selectionHash ||
    !t.candidates.some((c) => c.state === 'passed' && c.id === t.selected) ||
    t.reviewTarget !== canvasEvidence(run, files, check)
  )
    throw new Problem(409, 'STALE_GRAPH_EVIDENCE')
  for (const node of g.nodes.filter(
    (n) => n.kind === 'Agent' && n.config.role === 'review' && n.config.required !== false,
  )) {
    const role = t.roles[node.id]
    if (excluded(run, node.id)) continue
    if (
      !t.reviews.some(
        (v) =>
          v.required &&
          v.roleId === node.id &&
          v.attemptId === role.attemptId &&
          v.scope === role.target &&
          v.targetHash === role.targetHash &&
          v.verdict === 'approved',
      )
    )
      throw new Problem(409, 'REQUIRED_REVIEW_MISSING')
  }
}

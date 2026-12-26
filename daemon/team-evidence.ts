import type { Store } from './store.ts'
import { Problem, type Run, type AgentRole, type Candidate, type canvasLineComment } from '../shared/contracts.ts'
import { candidateLineAuthors } from '../web/candidate-gate.js'
import { hashBody, sha } from '../shared/local.ts'
import { policy } from './review.ts'
import type { TextFile } from './workspace.ts'
function ensure(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Problem(409, code)
}

type Asset = { baseHash: string; patchHash: string; edits: TextFile[] }
export function sealRole(store: Store, run: Run, role: AgentRole, save = false) {
  const asset = role.patchHash ? store.read<Asset>('agent-patch', role.attemptId) : undefined
  const fixed = !run.input.graph
  if (
    role.nodeRole === 'test' ||
    role.nodeRole === 'code' ||
    (fixed && ['test', 'code', 'A', 'B'].includes(role.id))
  ) {
    const permitted = fixed
      ? (role.id === 'test'
          ? run.input.tests
          : [...run.input.files, ...(run.input.create ?? []), ...(run.input.moves ?? []).map((m) => m.to)]
        ).map((p) => p.replaceAll('\\', '/'))
      : role.writePaths
    ensure(
      asset &&
        asset.baseHash === run.input.expectedHash &&
        asset.patchHash === role.patchHash &&
        role.patch &&
        sha(role.patch) === role.patchHash &&
        asset.edits.every((e) => permitted?.includes(e.path) &&
          (!role.writePaths || role.writePaths.includes(e.path))),
      'DAMAGED_ROLE_PATCH',
    )
  }
  const digest = hashBody([
    run.id,
    run.attemptId,
    role.id,
    role.attemptId,
    role.signature,
    role.inputHash,
    role.feedbackHash,
    ...(role.sharedRuleHash?[role.sharedRuleHash]:[]),
    ...(role.referenceDelivery?.attempt === role.attemptId ? [role.referenceDelivery] : []),
    ...(role.hostPlanHash ? [role.hostPlanHash] : []),
    role.summary,
    role.verdict,
    role.findings,
    role.patchHash,
    role.targetHash,
    asset,
    ...(fixed ? [role.identity, role.resourceHash, run.input.expectedHash, policy()] : []),
  ])
  if (save) store.save('canvas-role', role.attemptId, digest)
  else ensure(store.read('canvas-role', role.attemptId) === digest, 'DAMAGED_ROLE_EVIDENCE')
  return asset
}
export function sealCheck(store: Store, run: Run, c: Candidate, save = false) {
  const digest = hashBody([
    run.id,
    run.attemptId,
    run.snapshotHash,
    c.id,
    c.attemptId,
    c.patchHash,
    ...(c.authors ? [c.authors] : []),
    c.groups,
    c.check,
    c.state,
    c.checkedAt,
    ...(!run.input.graph ? [run.input.expectedHash, policy()] : []),
  ])
  if (save) store.save('canvas-check', c.attemptId, digest)
  else ensure(store.read('canvas-check', c.attemptId) === digest, 'DAMAGED_CHECK_EVIDENCE')
}

// A candidate can include two agents which supplied the same edit. The
// caller must explicitly choose one eligible contributor, never a reviewer
// or an author from a competing group with the same file and line number.
export function requireCandidateNote(store:Store,run:Run,note:ReturnType<typeof canvasLineComment.parse>) {
  const anchor=note.candidate
  if(!anchor)return
  const c=run.team?.candidates.find(x=>x.id===anchor.id&&x.attemptId===anchor.attemptId)
  ensure(c&&c.patchHash===anchor.patchHash&&sha(c.patch)===c.patchHash,'STALE_PATCH')
  sealCheck(store,run,c)
  const author=candidateLineAuthors(run,c,note).find(x=>x.id===note.role)
  ensure(author&&author.attemptId===note.attemptId&&author.patchHash===note.patchHash,'LINE_AUTHOR_CHANGED')
  sealRole(store,run,author)
}

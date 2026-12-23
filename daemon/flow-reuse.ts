import type { Store } from './store.ts'
import { hashBody } from '../shared/local.ts'
import type { RunInput, Run } from '../shared/contracts.ts'
import { semantic, analyze } from '../web/graph.js'
import { policy } from './review.ts'
import { assertCanvas } from './flow-guard.ts'
import { ensure } from './team-plan.ts'
import { sealRole, sealCheck } from './team-evidence.ts'

type Resolved = { id: string; identity?: string; hooks: string[]; reason?: string }
export function reusePlan(store: Store, input: RunInput, repository: string, roles: Resolved[]) {
  const spec = input.rerun,
    g = input.graph!
  const parent = spec ? store.get(spec.parentId) : undefined
  if (spec) {
    ensure(
      parent?.input.graph &&
        parent.team &&
        !parent.collected &&
        [
          'stopped',
          'failed',
          'report_ready',
          'waiting_selection',
          'review_blocked',
          'waiting_approval',
          'proposal_ready',
          'rejected',
          'applied',
          'undone',
          'cancelled',
        ].includes(parent.state),
      'PARENT_NOT_AVAILABLE',
    )
    ensure(
      parent.input.dir === input.dir &&
        new Set(spec.from).size === spec.from.length &&
        spec.from.every((id) => g.nodes.some((n) => n.id === id)),
      'INVALID_RERUN',
    )
    assertCanvas(store, parent, policy())
  }
  const env = hashBody([
    repository,
    input.dir,
    input.expectedHash,
    input.base,
    input.scope,
    input.localOnly,
    policy(),
    process.platform,
    process.arch,
    process.version,
    g.timeoutSec,
  ])
  const semanticGraph = semantic(g)
  const signatures: Record<string, string> = {}
  const dirty = new Set(spec?.from ?? [])
  const reuse: string[] = [],
    rerun: string[] = []
  const check = g.nodes.find((n) => n.kind === 'Check')
  const { testId, redGreen, assertion, expected, requireTest } = check?.config ?? {}
  const checkContract = [testId, redGreen, assertion, expected, requireTest]
  // A new competitive selection or a merge with user edits needs fresh review.
  // On the single unchanged current tree, re-check the exact received bytes at dispatch.
  const selection = parent?.team?.candidates.find((c) => c.id === parent.team?.selected)
  const stableSelection =
    check?.config.mode === 'integrate' &&
    parent?.state === 'waiting_approval' &&
    input.base === 'current' &&
    parent.review?.oursDiffersFromBase === false &&
    selection?.state === 'passed' &&
    selection.groups.length === parent.team?.selectedGroups?.length
  for (const id of analyze(g).layers.flat()) {
    const node = semanticGraph.nodes.find((n) => n.id === id)!
    const incoming = semanticGraph.edges.filter((e) => e.to.startsWith(id + '.'))
    const dependencies = incoming.map((e) => [e.from, e.to, signatures[e.from.split('.')[0]]])
    const role = roles.find((r) => r.id === id)
    signatures[id] = hashBody([
      env,
      node,
      (g.fragments ?? []).filter((p) => Object.values(p.members).includes(id)),
      dependencies,
      role,
      input.answers?.[id],
      role && node.config.role !== 'review' ? checkContract : null,
    ])
    if (incoming.some((e) => dirty.has(e.from.split('.')[0]))) dirty.add(id)
    if (!role) continue
    const old = parent?.team?.roles[id]
    if (
      parent &&
      old &&
      !dirty.has(id) &&
      old.signature === signatures[id] &&
      old.state === 'completed' &&
      !old.question &&
      !role.reason &&
      !role.hooks.length &&
      old.identity === role.identity &&
      (old.nodeRole !== 'review' ||
        (old.verdict === 'approved' &&
          (stableSelection || !/\.(candidate|checks|final|finalChecks)$/.test(old.target ?? ''))))
    ) {
      sealRole(store, parent, old)
      reuse.push(id)
    } else {
      dirty.add(id)
      rerun.push(id)
    }
  }
  const reuseChecks = !!(
    parent &&
    check &&
    !dirty.has(check.id) &&
    parent.input.graph?.nodes.some(
      (n) => n.id === check.id && n.kind === 'Check' && hashBody(n.config) === hashBody(check.config),
    ) &&
    parent.team?.candidates.length &&
    parent.team.candidates.every((c) => c.state === 'passed')
  )
  if (reuseChecks) for (const c of parent!.team!.candidates) sealCheck(store, parent!, c)
  return { parent, reuseChecks, signatures, reuse, rerun }
}

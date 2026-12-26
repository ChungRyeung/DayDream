import type { Store } from './store.ts'
import {reviewWave} from '../web/review-merge.js'
import {isPaid} from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import type { RunInput, Run } from '../shared/contracts.ts'
import { semantic, analyze, candidateGroups, proofContracts, type Provider } from '../web/graph.js'
import { policy } from './review.ts'
import { assertCanvas } from './flow-guard.ts'
import { ensure } from './team-plan.ts'
import { sealRole, sealCheck } from './team-evidence.ts'
import { swarmTargets } from './swarm.ts'
import { sharedPlan, checkRuleRecipients } from './rule-replay.ts'

type Resolved = { id: string; provider: Provider; identity?: string; hooks: string[]; reason?: string }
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
  const sharedInstructions=parent&&sharedPlan(store,parent,input)
  if(parent)checkRuleRecipients(parent,roles,sharedInstructions)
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
  const dirty = new Set([...(spec?.from??[]),...(sharedInstructions?.invalidate??[])])
  const reuse: string[] = [],
    rerun: string[] = []
  const check = g.nodes.find((n) => n.kind === 'Check')
  const specialists=new Set(g.edges.filter(e=>e.to.endsWith('.analysis')||e.to.endsWith('.replan')).map(e=>e.from.split('.')[0]))
  const groups=candidateGroups(g)
  const contracts=proofContracts(g)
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
      // Only a delegating planner consumes metadata from outgoing edges.
      ...(node.config.orchestrator ? [swarmTargets(g, id)] : []),
      role,
      input.answers?.[id],
      contracts.get(id) ?? null,
    ])
    if (
      (node.kind === 'Human' && node.config.duringRun) ||
      incoming.some((e) => dirty.has(e.from.split('.')[0]))
    )
      dirty.add(id)
    if (!role) continue
    if(specialists.has(id)||reviewWave(g,id)||isPaid(role.provider)){
      dirty.add(id)
      rerun.push(id)
      continue
    }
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
  const reusedCandidateIds:string[]=[]
  const previous=parent?.input.graph
  if(parent?.team && previous && check && !spec?.from.includes(check.id) &&
    previous.nodes.some(n=>n.id===check.id && n.kind==='Check' && hashBody(n.config)===hashBody(check.config)) &&
    !g.edges.some(e=>e.to===check.id+'.retry' && dirty.has(e.from.split('.')[0]))) {
    const oldGroups=candidateGroups(previous)
    for(const c of parent.team.candidates) {
      if(c.state!=='passed') continue
      if(check.config.mode==='compete'){
        const group=groups.find(group=>group.id===c.id)
        if(!group || !group.ids.every(id=>reuse.includes(id)) ||
          !oldGroups.some(old=>old.id===c.id && hashBody(old.ids)===hashBody(group.ids))) continue
      } else if(dirty.has(check.id)||c.id!=='combined') continue
      sealCheck(store,parent,c)
      reusedCandidateIds.push(c.id)
    }
  }
  const reuseChecks = !!reusedCandidateIds.length &&
    reusedCandidateIds.length===(check?.config.mode==='compete'?groups.length:1)
  return { parent, reuseChecks, reusedCandidateIds, signatures, reuse, rerun, sharedInstructions }
}

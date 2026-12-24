import { Problem, type Candidate, type Prepare, type Run } from '../shared/contracts.ts'
import { sha } from '../shared/local.ts'
import { workspaceTests } from '../web/graph.js'
import { dependencies, requireDependencies } from './change-dependencies.ts'
import { sensitivePath, type Trees } from './review.ts'
import type { Store } from './store.ts'
import { sealCheck } from './team-evidence.ts'
import { choice, choiceTarget, ensure } from './team-plan.ts'
import { suiteHash } from './verify.ts'
import { approvedPath } from './workspace.ts'

export type Saved = Trees & { source: string; patchHash: string }
export const targetKey = (id: string, candidate: string) => id + '/' + candidate

export function readSelection(store: Store, run: Run, candidate: Candidate, tests: string[]) {
  sealCheck(store, run, candidate)
  const data = store.read<Saved>('team-tree', targetKey(run.id, candidate.id))
  ensure(
    data.source === run.input.expectedHash &&
      data.patchHash === candidate.patchHash &&
      sha(candidate.patch) === candidate.patchHash &&
      data.baseHash === suiteHash(data.base, run.input.tests.map(approvedPath)) &&
      data.candidateHash === suiteHash(data.candidate, tests),
    'CORRUPT_CANDIDATE',
  )
  return data
}

// dependencies annotates its input. Never change the candidate that was sealed.
export function selectionGroups(candidate: Candidate, data: Saved, tests: string[]) {
  const groups = candidate.groups.map(g => ({
    id: g.id,
    paths: g.paths,
    required: g.required || g.paths.some(path => sensitivePath(path) || tests.includes(path)),
  }))
  return dependencies(groups, data.base, data.candidate, tests)
}

export function previewSelection(store: Store, run: Run, body: Prepare) {
  const { candidate, groupIds } = choiceTarget(run, body)
  const tests = (run.input.graph ? workspaceTests(run.input) : run.input.tests).map(approvedPath)
  const data = readSelection(store, run, candidate, tests)
  const groups = selectionGroups(candidate, data, tests)
  let blocker: string | undefined
  try {
    choice(run, body)
    requireDependencies(groups, groupIds)
  } catch (e) {
    if (!(e instanceof Problem) || !['STALE_GROUP', 'DEPENDENCY_REQUIRED', 'CODE_GROUP_REQUIRED'].includes(e.message))
      throw e
    blocker = e.message
  }

  // Both the originally reviewed dependencies and those recovered from older trees
  // apply. Follow unselected intermediate groups too, including cyclic references.
  const byId = new Map(groups.map(g => [g.id, g]))
  for (const saved of candidate.groups) {
    const group = byId.get(saved.id)!
    if (saved.reason) group.reason = saved.reason
    for (const edge of saved.requires ?? []) {
      ensure(byId.has(edge.id), 'CORRUPT_CANDIDATE')
      const edges = (group.requires ??= [])
      if (!edges.some(e => e.id === edge.id)) edges.push(edge)
    }
  }
  const chosen = new Set(groupIds)
  const required = new Set(groups.filter(g => g.required).map(g => g.id))
  const dependents = new Map<string, { from: string; reason: string }[]>()
  const walk = new Set([...chosen, ...required])
  for (const from of walk) {
    for (const edge of byId.get(from)?.requires ?? []) {
      const causes = dependents.get(edge.id) ?? []
      causes.push({ from, reason: edge.reason })
      dependents.set(edge.id, causes)
      required.add(edge.id)
      walk.add(edge.id)
    }
  }
  const details = groups.map(g => ({
    ...g,
    included: chosen.has(g.id),
    requiredForSelection: required.has(g.id),
    requiredBy: dependents.get(g.id) ?? [],
  }))
  const missing = details.filter(g => !g.included && g.requiredForSelection)
  const paths = (items: typeof details) => items.flatMap(g => g.paths)
  return {
    ...body,
    candidate: candidate.id,
    candidatePatchHash: candidate.patchHash,
    groupIds: [...groupIds].sort(),
    selectionAllowed: !blocker,
    blocker,
    includedPaths: paths(details.filter(g => g.included)),
    excludedPaths: paths(details.filter(g => !g.included)),
    requiredPaths: paths(details.filter(g => g.requiredForSelection)),
    missingGroupIds: missing.map(g => g.id),
    missingPaths: paths(missing),
    unknownGroupIds: [...chosen].filter(id => !byId.has(id)),
    duplicateGroupIds: [...chosen].filter(id => groupIds.indexOf(id) !== groupIds.lastIndexOf(id)),
    groups: details,
  }
}

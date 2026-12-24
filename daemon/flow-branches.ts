import type { Run, AgentRole, Check } from '../shared/contracts.ts'
import { conditionResult } from '../web/graph.js'
import { ensure } from './team-plan.ts'

export function guardFor(r: Run, id: string) {
  const graph = r.input.graph!
  const when = graph.edges.find((e) => e.to === id + '.when')?.from
  if (!when) return
  const [name, branch] = when.split('.')
  const n = graph.nodes.find((n) => n.id === name)!
  const [source, port] = graph.edges.find((e) => e.to === name + '.source')!.from.split('.')
  return { source, port, n, branch }
}
export function decision(run: Run, roles: Record<string, AgentRole>, id: string, check?: Check) {
  const g = guardFor(run, id)
  if (!g) return
  const { source, port, n, branch } = g
  const prev = roles[source]
  const actual =
    port === 'request'
      ? run.input.goal
      : port === 'answer'
        ? (run.input.answers?.[source] ?? run.team?.human?.[source]?.answer)
        : port === 'checks'
          ? check?.status
          : prev?.state === 'completed'
            ? port === 'patch'
              ? prev.patch
              : prev.summary
            : undefined
  ensure(actual !== undefined && !(port === 'checks' && actual === 'unverified'), 'CONDITION_UNAVAILABLE')
  const selected = conditionResult(n.config.op!, actual, n.config.value) ? 'yes' : 'no'
  return { id: n.id, selected, enabled: selected === branch }
}
export function excluded(run: Run, id: string) {
  const role = run.team!.roles[id]
  return (
    role.state === 'skipped' &&
    role.reason === 'BRANCH_NOT_SELECTED' &&
    decision(run, run.team!.roles, id, run.check)?.enabled === false
  )
}

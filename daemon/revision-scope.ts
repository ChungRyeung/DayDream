import { candidateGroups } from '../web/graph.js'
import type { AgentRole, Run } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'

export const recipientLabel = (r:AgentRole) => [r.id,r.provider,r.model].filter(Boolean).join(' · ')

export function closure(run:Run,roots:string[]) {
  const {graph,recipe} = run.input
  const ids = new Set(roots)
  if (!graph) {
    if (ids.has('plan')) for (const key of Object.keys(run.team!.roles)) ids.add(key)
    if (['code','test','A','B'].some(id => ids.has(id))) {
      ids.add('review')
      ids.add('coverage')
    }
    if (recipe === 'local-to-review') ids.add('synthesis')
    return ids
  }
  // Follow data and control edges, including intermediate merges, conditions,
  // checks and gates. A replay may activate a previously skipped branch.
  for (const key of ids) for (const edge of graph.edges)
    if (edge.from.split('.')[0] === key) ids.add(edge.to.split('.')[0])
  return ids
}

function candidateMembers(run:Run) {
  const graph=run.input.graph
  if (!graph) return run.input.recipe==='best-of-n'
    ? [{id:'A',ids:['A']},{id:'B',ids:['B']}]
    : [{id:'C+T',ids:['code','test']},{id:'code',ids:['code']}]
  const groups = candidateGroups(graph)
  return graph.nodes.some(n=>n.kind==='Check' && n.config.mode==='compete')
    ? groups
    : [{id:'combined',ids:Object.values(run.team!.roles)
      .filter(r=>r.nodeRole==='code'||r.nodeRole==='test').map(r=>r.id)}]
}

export function revisionOptions(run:Run,origin:string,canRestart:boolean) {
  const team=run.team!
  const everyone=Object.values(team.roles)
  const actors=everyone.filter(r=>r.identity && r.id!=='synthesis')
  if (origin==='synthesis' || !actors.some(r=>r.id===origin)) return []
  const labels=new Set<string>()
  const groups=candidateMembers(run)
  const extra=actors.filter(r=>r.id!==origin && ['queued','completed'].includes(r.state)
    && ['plan','code','test','A','B'].includes(r.nodeRole??r.id))
  return [[origin],...extra.map(r=>[origin,r.id])].flatMap(roots=>{
    const dirty=closure(run,roots)
    const affected=actors.filter(r=>dirty.has(r.id))
    if (affected.length===actors.length || affected.some(r=>r.state==='running')) return []
    const ids=affected.map(r=>r.id).sort()
    const key=JSON.stringify(ids)
    if (labels.has(key)) return []
    labels.add(key)
    const preserve=actors.filter(r=>!dirty.has(r.id)&&r.state==='completed').map(r=>r.id)
    const invalidate=team.candidates.filter(c=>{
      const group=groups.find(g=>g.id===c.id)
      return !group || group.ids.some(id=>dirty.has(id))
    }).map(c=>c.id)
    const restart=!!invalidate.length || actors.some(r=>r.hooks?.length) ||
      affected.some(r=>r.id!==origin && r.state!=='queued')
    if (restart && (!canRestart || actors.some(r=>!dirty.has(r.id) &&
      !['completed','queued'].includes(r.state)) || everyone.some(r=>r.state==='running' ||
      (r.state==='question' && r.id!==origin)) ||
      team.candidates.some(c=>!['passed','failed'].includes(c.state)))) return []
    const synthesis=run.input.recipe==='local-to-review'
    const calls=actors.filter(r=>dirty.has(r.id)||['queued','question'].includes(r.state)).length+Number(synthesis)
    if (team.calls+calls>team.maxCalls) return []
    const recipients=affected.map(recipientLabel)
    if (synthesis) {
      ids.push('synthesis')
      recipients.push('synthesis · '+recipientLabel(team.roles.plan))
    }
    const digest=hashBody([run.id,run.attemptId,team.instructionHash,origin,ids,recipients,
      affected.map(r=>[r.attemptId,r.state]),preserve,invalidate,restart,calls])
    return [{digest,roots,ids,recipients,preserve,invalidate,restart,calls}]
  })
}
export type RevisionOption=ReturnType<typeof revisionOptions>[number]

// While checking there is no pending role question. Only a completed author
// or planner may be a root. Include every consumer reached through the graph,
// and never retain a candidate whose checker has not finished yet.
export function checkRevisionOptions(run:Run,current:Run):RevisionOption[] {
  const t=run.team!
  const roles=Object.values(t.roles).filter(r=>r.identity)
  if (!roles.length || roles.some(r=>!['completed','queued'].includes(r.state)) ||
      t.candidates.some(c=>!['checking','passed','failed'].includes(c.state))) return []
  const groups=candidateMembers(run)
  const roots=roles.filter(r=>r.state==='completed'&&['plan','code','test','A','B'].includes(r.nodeRole??r.id))
  const seen=new Set<string>()
  return [...roots.map(r=>r.id),undefined].flatMap(root=>{
    const dirty=root ? closure(run,[root]) : new Set(roles.map(r=>r.id))
    const affected=roles.filter(r=>dirty.has(r.id))
    if (root && affected.length===roles.length) return []
    const preserve=roles.filter(r=>r.state==='completed'&&!dirty.has(r.id)).map(r=>r.id)
    const invalidate=t.candidates.filter(c=>{
      const group=groups.find(g=>g.id===c.id)
      return !group || group.ids.some(id=>dirty.has(id))
    }).map(c=>c.id)
    if (!invalidate.length || (t.selected && !invalidate.includes(t.selected)) ||
        t.candidates.some(c=>c.state==='checking'&&!invalidate.includes(c.id))) return []
    const calls=roles.length-preserve.length
    const ids=affected.map(r=>r.id).sort()
    const key=JSON.stringify(ids)
    if (seen.has(key) || t.calls+calls>t.maxCalls) return []
    seen.add(key)
    const recipients=affected.map(recipientLabel)
    const digest=hashBody([current.id,current.stateVersion,t.instructionHash,ids,recipients,
      roles.map(r=>[r.attemptId,r.state]),preserve,invalidate,calls,
      t.candidates.map(c=>[c.attemptId,c.patchHash,c.state]),current.tool?.id])
    return [{digest,roots:root?[root]:[],ids,recipients,preserve,invalidate,restart:true,calls}]
  })
}

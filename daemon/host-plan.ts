import type { HostPlan, RunInput } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { candidateGroups, proofsForCandidate, testRunner, workspaceTests } from '../web/graph.js'
import { projectFor, projectId } from './project-policy.ts'
import type { Store } from './store.ts'

type Participant = {
  id: string
  files: string[]
  nodeRole?: string
  readPaths?: string[]
  writePaths?: string[]
}
const paths = (values:string[]) => [...new Set(values.map(p=>p.replaceAll('\\','/')))].sort()

// Created during consent planning, before any model call. Connected planning
// agents are authoritative, including when their own request subsequently fails.
export function hostPlan(input:RunInput, roles:Participant[], store?:Store, prior?:HostPlan):HostPlan|undefined {
  const graph = input.graph
  const writers = roles.filter(r => {
    if (graph) return ['code','test'].includes(r.nodeRole ?? '') &&
      !graph.edges.some(e => e.to === r.id + '.plan')
    return !roles.some(p => p.id === 'plan') && ['single','code','test','A','B'].includes(r.id)
  })
  if (!writers.length) return
  const policy = projectFor(input.dir,store)
  const project = policy?.enabled ? policy : undefined
  const suites = workspaceTests(input)
  const runner = suites.length && testRunner(suites[0])
  const groups = graph?.nodes.some(n=>n.kind==='Check'&&n.config.mode==='compete')
    ? candidateGroups(graph).map(g=>g.id) : ['combined']
  const claims = graph ? groups.flatMap(id=>proofsForCandidate(graph,id)) : []
  const expected = [...new Map(claims.flatMap(c=>c.assertion&&c.expected!=null
    ? [[JSON.stringify([c.assertion,c.expected]),{assertion:c.assertion,value:String(c.expected)}] as const] : [])).values()]
  const data:Omit<HostPlan,'fingerprint'> = {
    schema:'host.plan/1',
    source:graph?'canvas':input.team?'team':'single',
    version:prior?prior.version+1:1,
    ...(prior ? {previous:prior.fingerprint}:{}),
    request:input.goal,
    unresolved:graph?.nodes.filter(n=>n.kind==='Human'&&!input.answers?.[n.id]).map(n=>n.id).sort() ?? [],
    projectId:projectId(input.dir),
    ...(project ? {projectVersion:project.revision}:{}),
    base:{kind:input.base,hash:input.expectedHash},
    scopes:writers.map(r => {
      const tests = (r.nodeRole ?? r.id) === 'test'
      const writable = r.writePaths ?? (tests ? suites :
        [...input.files,...(input.create ?? []),...(input.moves ?? []).map(m => m.to)])
      const send = paths(r.files)
      const permitted = new Set([...send,...paths(input.create ?? []),...paths((input.moves??[]).map(m=>m.to))])
      const write = paths(writable).filter(p => permitted.has(p) && (!project?.writePaths || project.writePaths.includes(p)))
      const read = paths(r.readPaths ?? (input.team ? [...input.files,...input.tests] : r.files))
      return {id:r.id,read,write,send}
    }).sort((a,b) => a.id<b.id?-1:a.id>b.id?1:0),
    targets:input.targets?.length ? [...new Set(input.targets)].sort() : 'unspecified',
    expected:expected.length ? expected : 'unspecified',
    check:runner && input.scope !== 'read_only' ? {
      runner,tests:paths(suites),format:'DayDream Check',
      ...(project?.command?.length ? {commandHash:hashBody(project.command)} : {}),
    } : 'unspecified',
  }
  return {...data,fingerprint:hashBody(data)}
}

export function revisePlan(plans:HostPlan[]|undefined, hash:string, recipients:string[], resolved?:string) {
  const last = plans?.at(-1)
  if (!plans || !last) return plans
  const {fingerprint,...data} = last
  const next = {...data,version:last.version+1,previous:fingerprint,
    unresolved:data.unresolved.filter(q=>q!==resolved),revision:{hash,recipients:paths(recipients)}}
  return [...plans,{...next,fingerprint:hashBody(next)}]
}

export function planFor(plans:HostPlan[]|undefined, id:string) {
  return plans?.findLast(p => p.scopes.some(s => s.id === id) &&
    (!p.revision || p.revision.recipients.includes(id)))
}

// A single fingerprint binds all participants. Each model sees only its own
// projection. The goal is already in the request. Never copy private paths,
// another role's assertions, runner arguments or PC-only test names into it.
export function planInstruction(plan:HostPlan|undefined, id:string) {
  const scope = plan?.scopes.find(s => s.id === id)
  if (!plan || !scope) return ''
  return 'Host plan (context only, no additional permissions): '+JSON.stringify({
    schema:plan.schema,source:plan.source,version:plan.version,fingerprint:plan.fingerprint,
    projectId:plan.projectId,base:plan.base,
    read:scope.send,send:scope.send,write:scope.write,
    check:plan.check==='unspecified'?'unspecified':{runner:plan.check.runner,format:plan.check.format},
    ...(plan.source==='canvas'?{targets:plan.targets}:{}),
  })
}

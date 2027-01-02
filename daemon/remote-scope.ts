import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { basename } from 'node:path'
import { clean, looksSecret, isPaid, Problem, type Run } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { analyze } from '../web/graph.js'
import { getFlow, type FlowRecord } from './flow-library.ts'
import { memoryRef, memorySources } from './flow-memory.ts'
import { planCanvas, type CanvasPlan } from './flow-plan.ts'
import { policy } from './review.ts'
import type { Engine } from './engine.ts'
import type { Store } from './store.ts'
import type { Bot } from './bot-state.ts'
import {m8} from './rust-host.ts'
import {mobileRule} from './rust-remote.ts'
import {
  isAllowedLocalModel,
  requireLocalGraph,
  requireVerifiedLocal,
  withLocalInference,
} from './provider-policy.ts'

export function denied(): never {
  throw new Problem(403, 'REMOTE_DENIED')
}
export function label(text: string) {
  if (looksSecret(text)) return '보호된 내용'
  return clean(text).replace(/(?:[a-z]:[\\/]|\\\\)[^\r\n"'<>]+/gi, '[PC 경로]')
}
const models = (roles: { provider?: string; model?: string }[]) => [
  ...new Set(roles.filter((r) => r.provider).map((r) => [r.provider, r.model].filter(Boolean).join(' · '))),
]
// Subflows are expanded into the saved node list and checked against their
// pinned definitions by getFlow. Check even inactive and optional agents.
function publishable(f: FlowRecord) {
  if (f.graph.localOnly) return false
  try {
    requireLocalGraph(f.graph)
    return true
  } catch {
    return false
  }
}
function verifyLocalRoutes(plan: CanvasPlan, publishing = false) {
  if (!plan.input.graph) denied()
  requireLocalGraph(plan.input.graph)
  for (const role of plan.summary.roles) {
    if (!publishing && role.reason === 'BRANCH_NOT_SELECTED') continue
    const binding = plan.choices[role.id]
    if (!binding || role.provider !== binding.profile.provider)
      throw new Problem(403, 'LOCAL_ONLY_UNVERIFIED')
    requireVerifiedLocal(binding.profile, role.model)
  }
}
function flowInfo(f: FlowRecord) {
  const nodes = f.graph.nodes
  const workspace = nodes.find((n) => n.kind === 'Workspace')?.config
  const project = workspace?.dir ?? ''
  const questions = nodes
    .filter((n) => n.kind === 'Human')
    .map((n) => ({ id: n.id, question: label(n.config.question ?? ''), choices: n.config.choices ?? [] }))
  return {
    id: f.id,
    name: label(f.name),
    project,
    version: f.version,
    scope: f.graph.scope,
    files: (workspace?.files ?? []).map(label),
    tests: (workspace?.tests ?? []).map(label),
    questions: questions.filter(q => !nodes.find(n => n.id === q.id)?.config.duringRun),
    duringRun: questions.filter(q => nodes.find(n => n.id === q.id)?.config.duringRun),
    goal: label(nodes.find((n) => n.kind === 'Input')?.config.goal ?? ''),
    models: models(nodes.filter((n) => n.kind === 'Agent').map((n) => n.config)),
  }
}
const routeHash = (r: CanvasPlan['summary']['roles'][number]) =>
  hashBody([
    r.id,
    r.provider,
    r.model,
    r.identity,
    r.profile,
    r.resourceHash,
    r.memories,
    r.required,
    r.writePaths,
  ])
function projectPin(p: CanvasPlan) {
  const root = lstatSync(p.input.dir, { bigint: true })
  if (!root.isDirectory() || root.isSymbolicLink()) denied()
  return hashBody([
    policy(),
    p.summary.graphHash,
    p.input.dir,
    String(root.dev),
    String(root.ino),
    p.repository,
  ])
}
type MemoryAccess = {root:string;refs:ReturnType<typeof memoryRef>[]}
type Publication = { id: string; version: number; pin: string; routes: Record<string, string>; memory?:MemoryAccess }
type Access = {
  epoch: string
  flows: Record<string, Publication>
  // A saved version can be withdrawn and published again without changing
  // its id. Keep a revision for that version, even while it is hidden.
  flowRevisions?: Record<string, string>
  runs: Record<string, { grant: string; flow?: string; explicit?: true }>
}
const ref = (id: string, version: number) => id + '/' + version
function planMemory(plan:CanvasPlan):MemoryAccess {
  return {root:plan.input.dir,refs:plan.summary.roles.flatMap(r=>r.memories.map(memoryRef))}
}
// The same resolver protects summaries, direct IDs, command receipts, streams and descendants.
export class RemoteScope {
  store: Store
  engine: Engine
  private onPrune: () => void
  constructor(engine: Engine, onPrune: () => void) {
    this.engine = engine
    this.store = engine.store
    this.onPrune = onPrune
    if (!this.store.find('remote', 'access')) this.save({ epoch: randomUUID(), flows: {}, runs: {} })
    else this.prune()
  }
  access() {
    return this.store.read<Access>('remote', 'access')
  }
  save(access: Access) {
    this.store.save('remote', 'access', access)
  }
  sharedBot(id: string) {
    const bot = this.store.find<Bot>('personal-bot', id)
    if(m8)return mobileRule<boolean>('scope',{kind:'bot',shared:bot?.shared===true,
      private:bot?.localOnly!==false,local:!!bot&&isAllowedLocalModel(bot.provider,bot.model)})
    return bot?.shared === true && bot.localOnly === false && isAllowedLocalModel(bot.provider, bot.model)
  }
  ordinary(run: Run, access: Access, seen = new Set<string>()): boolean {
    const botId = run.input.automation?.botId
    const paidGraph=!!run.input.graph?.nodes.some(n=>n.kind==='Agent' && isPaid(n.config.provider))
    const local=!!(run.input.localOnly||run.route?.localOnly||run.input.graph?.localOnly)
    if(m8){
      if(!mobileRule<boolean>('scope',{kind:'run',paidGraph,private:local,cycle:seen.has(run.id),
        bot:botId!==undefined,sharedBot:botId!==undefined&&this.sharedBot(botId)}))return false
    }else if(paidGraph||local||seen.has(run.id)||(botId!==undefined&&!this.sharedBot(botId)))return false
    const refs=Object.values(run.team?.roles??{}).flatMap(r=>(r.memories??[]).map(memoryRef))
    return this.sourcesVisible({root:run.input.dir,refs},access,new Set(seen).add(run.id),
      [run.parentId,run.input.rerun?.parentId])
  }
  private sourcesVisible(memory:MemoryAccess,access:Access,seen=new Set<string>(),parents:(string|undefined)[]=[]){
    try {
      const sources=new Set([...parents,...memorySources(this.store,memory.root,memory.refs)])
      return [...sources].every(id=>!id||!!access.runs[id]&&this.ordinary(this.store.get(id),access,seen))
    } catch {return false}
  }
  private publicationVisible(p:Publication,a:Access){
    if(p.memory)return this.sourcesVisible(p.memory,a)
    // A legacy publication did not pin which session supplied its memories.
    try{return !getFlow(this.store,p.id,p.version).graph.nodes.some(n=>n.config.memoryIds?.length)}
    catch{return false}
  }
  visible(id: string, a = this.access()) {
    if (!a.runs[id]) denied()
    const run = this.store.get(id)
    if (!this.ordinary(run, a)) denied()
    return run
  }
  inherit(runId: string, flow?: string) {
    const a = this.access()
    if (!this.ordinary(this.store.get(runId), a) || (flow && (!a.flows[flow]||!this.publicationVisible(a.flows[flow],a)))) denied()
    a.runs[runId] = { grant: randomUUID(), flow }
    this.save(a)
  }
  flow(id: string, version: number, a = this.access()) {
    const publication = a.flows[ref(id, version)]
    if (!publication||!this.publicationVisible(publication,a)) denied()
    const f = getFlow(this.store, id, version)
    if (f.graph.localOnly) denied()
    requireLocalGraph(f.graph)
    return f
  }
  flows(a: Access) {
    return Object.values(a.flows).flatMap(publication => {
      if(!this.publicationVisible(publication,a))return []
      const {id,version}=publication
      // Old cloud publications remain revocable on the PC. They never become
      // launchable again just because a phone cached their previous version.
      const f = getFlow(this.store, id, version)
      if (!publishable(f)) return []
      const info = flowInfo(f)
      return [{ ...info, project: label(basename(info.project)), publication: a.flowRevisions?.[ref(id,version)] }]
    })
  }
  pcList() {
    const a = this.access()
    const flows = this.store.keys('flow-meta').flatMap((key) => {
      const [id, v] = key.split('/')
      const version = Number(v),
        shared = !!a.flows[key]
      try {
        const f = getFlow(this.store, id, version)
        if (!shared && (!publishable(f) || !analyze(f.graph).allowed)) return []
        const { name, project, models } = flowInfo(f)
        return [{ id, version, name, project, models, shared }]
      } catch {
        return shared ? [{ id, version, name: '사용할 수 없는 버전', project: '', models: [], shared }] : []
      }
    })
    const runs = this.store
      .list()
      .filter((r) => !!a.runs[r.id] || this.ordinary(r, a))
      .map((r) => ({
        id: r.id,
        title: label(r.input.goal).slice(0, 120),
        project: r.input.dir,
        models: models(r.team ? Object.values(r.team.roles) : [r.route ?? r.input]),
        shared: !!a.runs[r.id],
      }))
    return { flows, runs }
  }
  private withdrawFlow(a: Access, key: string) {
    if (!a.flows[key]) return
    ;(a.flowRevisions ??= {})[key] = randomUUID()
    delete a.flows[key]
  }
  private revise(a: Access) {
    // Removing an ancestor must not resurrect descendants on a later re-share.
    let removed
    do {
      removed=false
      for (const [id,r] of Object.entries(a.runs)) {
        if ((r.flow&&!a.flows[r.flow])||!this.ordinary(this.store.get(id), a)){
          delete a.runs[id]
          removed=true
        }
      }
      for (const [key,p] of Object.entries(a.flows)) if(!this.publicationVisible(p,a)){
        this.withdrawFlow(a,key)
        removed=true
      }
    } while(removed)
    this.save({ ...a, epoch: randomUUID() })
  }
  prune() {
    // Unrelated private bot edits must not advance mobile cursors.
    const a = this.access()
    if (Object.keys(a.runs).some((id) => !this.ordinary(this.store.get(id), a))||
        Object.values(a.flows).some(p=>!this.publicationVisible(p,a))) this.revise(a)
    this.onPrune()
  }
  shareRun(id: string, shared: boolean) {
    const a = this.access()
    if (shared) {
      if (!this.ordinary(this.store.get(id), a)) denied()
      a.runs[id] ??= { grant: randomUUID() }
      a.runs[id].explicit = true
    } else delete a.runs[id]
    this.revise(a)
  }
  async shareFlow(id: string, version: number, shared: boolean) {
    const key = ref(id, version)
    if (!shared) {
      const a = this.access()
      this.withdrawFlow(a,key)
      for (const [id, r] of Object.entries(a.runs)) if (r.flow === key) delete a.runs[id]
      this.revise(a)
      return
    }
    const f = getFlow(this.store, id, version)
    if (f.graph.localOnly) denied()
    requireLocalGraph(f.graph)
    const epoch = this.access().epoch
    // Resolve even the currently inactive branches. This is planning only, never a launch.
    const info = flowInfo(f)
    if (
      [...info.questions, ...info.duringRun].some((q) => q.choices.some((v) => v !== label(v))) ||
      info.models.some((m) => m !== label(m))
    )
      denied()
    const answers = Object.fromEntries(info.questions.map((q) => [q.id, q.choices[0] ?? 'PC']))
    const plan = await withLocalInference(() =>
      planCanvas(this.engine, { graph: f.graph, flowId: id, version, answers }, { inspectAll: true, mobileHuman:true }),
    )
    verifyLocalRoutes(plan, true)
    const a = this.access()
    if (a.epoch !== epoch || this.engine.stopped) denied()
    const routes = Object.fromEntries(plan.summary.roles.map((r) => [r.id, routeHash(r)]))
    const memory=planMemory(plan)
    if(!this.sourcesVisible(memory,a))denied()
    // Replacing a publication also invalidates earlier confirmation screens.
    this.withdrawFlow(a,key)
    a.flows[key] = { id, version, pin: projectPin(plan), routes, memory }
    this.revise(a)
  }
  published(r: Run) {
    const { flowId, flowVersion } = r.input
    const a=this.access(),p=flowId&&flowVersion&&a.flows[ref(flowId, flowVersion)]
    return !!p&&this.publicationVisible(p,a)
  }
  validate(plan: CanvasPlan) {
    verifyLocalRoutes(plan)
    const { flowId, flowVersion } = plan.input
    const key = ref(flowId!, flowVersion!)
    const a=this.access(),p = a.flows[key]
    if(m8){
      const visible=mobileRule<boolean>('scope',{kind:'plan',published:!!p&&this.publicationVisible(p,a),
        sources:!!p&&this.sourcesVisible(planMemory(plan),a),private:!!plan.input.localOnly,
        pin:!!p&&p.pin===projectPin(plan),routes:!!p&&plan.summary.roles.every(
          r=>r.reason==='BRANCH_NOT_SELECTED'||routeHash(r)===p.routes[r.id])})
      if(!visible)denied()
      return key
    }
    if (
      !p ||
      !this.publicationVisible(p,a) || !this.sourcesVisible(planMemory(plan),a) ||
      plan.input.localOnly ||
      p.pin !== projectPin(plan) ||
      plan.summary.roles.some((r) => r.reason !== 'BRANCH_NOT_SELECTED' && routeHash(r) !== p.routes[r.id])
    )
      denied()
    return key
  }
}

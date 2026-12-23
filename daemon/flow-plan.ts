import { rememberBindings } from './run-evidence.ts'
import { requiresLocalInference, requireLocalGraph } from './provider-policy.ts'
import { randomUUID } from 'node:crypto'
import { relative } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { flowInput, flowRun, type FlowInput } from '../shared/flow.ts'
import {
  selection,
  assignment,
  looksSecret,
  view,
  type RunInput,
  type Team,
  type Run,
} from '../shared/contracts.ts'
import { analyze, semantic, type Graph, type Node } from '../web/graph.js'
import { hashBody } from '../shared/local.ts'
import { getFlow } from './flow-library.ts'
import { Engine, validateRun } from './engine.ts'
import { binding, ensure, errorCode } from './team-plan.ts'
import { selectionFor } from './sessions.ts'
import { collectSelection, approvedPath } from './workspace.ts'
import { pathsFor, policy } from './review.ts'
import { repositoryIdentity } from './merge.ts'
import { resolveResources } from './resources.ts'
import { graphSeal } from './flow-guard.ts'
import type { Store } from './store.ts'

import { assertFragments } from './subflows.ts'
import { reusePlan } from './flow-reuse.ts'
import { checkMemory, memoriesFor } from './flow-memory.ts'
import { decision, guardFor } from './flow-branches.ts'
type Reader = (r: FastifyRequest) => string
type Binding = Awaited<ReturnType<typeof binding>>
export function source(graph: Graph, id: string, port: string) {
  return graph.edges.find((edge) => edge.to === id + '.' + port)?.from
}
const reviewFiles = (target: string, paths: string[]) => {
  const [node, port] = target.split('.')
  switch (port) {
    case 'request':
      return ['request.txt']
    case 'plan':
      return [node + '.plan.txt']
    case 'patch':
      return [node + '.patch']
    case 'checks':
    case 'finalChecks':
      return [port + '.json']
    case 'candidate':
    case 'final':
      return paths
    default:
      return []
  }
}
function routeFor(n: Node, graph: Graph, input: RunInput, store: Store, inspectAll: boolean) {
  const configs = graph.edges
    .filter((e) => e.to === n.id + '.settings')
    .map((e) => e.from.split('.')[0])
    .sort()
    .map((id) => graph.nodes.find((x) => x.id === id)!.config)
  const shared = (key: 'hooks' | 'memoryIds' | 'skills') => [
    ...new Set([...(n.config[key] ?? []), ...configs.flatMap((c) => c[key] ?? [])]),
  ]
  const ctx = { input } as Run
  const guard = guardFor(ctx, n.id)
  const disabled =
    !inspectAll && guard && ['request', 'answer'].includes(guard.port) && !decision(ctx, {}, n.id)?.enabled
  const memories = disabled ? [] : memoriesFor(store, input.dir, n.config.role!, shared('memoryIds'))
  const answer = source(graph, n.id, 'answer')?.split('.')[0]
  const context = [
    ...configs.map((c) => c.context),
    answer &&
      'Human answer: ' +
        JSON.stringify([graph.nodes.find((x) => x.id === answer)!.config.question, input.answers![answer]]),
  ]
    .filter(Boolean)
    .join('\n')
  ensure(
    context.length <= 16384 && shared('hooks').length <= 16 && shared('memoryIds').length <= 16,
    'CONTEXT_LIMIT',
  )
  const c = n.config
  const settings = assignment.parse({
    provider: c.provider,
    model: c.model || undefined,
    skills: disabled ? [] : shared('skills'),
    required: c.required !== false,
  })
  const target = source(graph, n.id, 'target')
  const all = [...input.files, ...input.tests].map(approvedPath).sort()
  const permitted = c.role === 'test' ? input.tests : c.role === 'code' ? input.files : []
  const writePaths = (c.paths?.length ? c.paths : permitted).map(approvedPath).sort()
  ensure(
    writePaths.every((path) => permitted.includes(path)),
    'OUT_OF_SCOPE',
  )
  const files =
    c.role === 'review'
      ? [...reviewFiles(target!, all), ...(source(graph, n.id, 'workspace') ? all : [])]
      : all
  ensure(new Set(files).size === files.length && files.length <= 32, 'REVIEW_SCOPE_INVALID')
  return {
    ...settings,
    id: n.id,
    nodeRole: c.role! as import('../web/graph.js').AgentKind,
    memories,
    context: disabled ? '' : context,
    hooks: disabled ? [] : shared('hooks'),
    writePaths,
    files,
    readOnly: files.filter((p) => !writePaths.includes(p)),
    target,
    reference: source(graph, n.id, 'reference'),
    plan: source(graph, n.id, 'plan') ?? source(graph, n.id, 'request'),
    instruction: c.instruction,
  }
}
// A reply is tied to a live question and the exact workflow that issued it.
// Changing recipients or versions requires a new run, never a borrowed answer.
function replyFor(engine: Engine, body: FlowInput) {
  const { reply, rerun } = body
  ensure(reply && rerun && rerun.from.length === 1 && rerun.from[0] === reply.role, 'STALE_QUESTION')
  const run = engine.store.get(rerun.parentId)
  const role = run.team && Object.hasOwn(run.team.roles, reply.role) ? run.team.roles[reply.role] : undefined
  ensure(
    run.input.graph &&
      !run.collected &&
      !run.receiptId &&
      !engine.slots.has(run.id) &&
      [
        'stopped',
        'failed',
        'waiting_selection',
        'review_blocked',
        'waiting_approval',
        'report_ready',
        'proposal_ready',
      ].includes(run.state) &&
      run.stateVersion === reply.stateVersion &&
      run.input.flowId === body.flowId &&
      run.input.flowVersion === body.version &&
      run.graphHash === hashBody(semantic(body.graph)) &&
      hashBody(run.input.answers ?? {}) === hashBody(body.answers ?? {}) &&
      role?.state === 'question' &&
      role.questionId === reply.questionId &&
      role.question &&
      Date.parse(role.questionExpiresAt!) > Date.now(),
    'STALE_QUESTION',
  )
  return { run, feedback: { role: role.id, question: role.question, memo: reply.memo } }
}
export async function planCanvas(
  engine: Engine,
  body: FlowInput,
  options: {
    botContext?: string
    inspectAll?: boolean
    feedback?: { role: string; question?: string; memo: string }
  } = {},
) {
  const { graph, flowId, version, answers, rerun, reply } = body
  const { inspectAll = false } = options
  // No project inspection, CLI probe or host action precedes graph validation.
  const report = analyze(graph)
  ensure(!report.errors.length, report.errors[0]?.code ?? 'INVALID_GRAPH')
  let localInference = requiresLocalInference()
  if (rerun) {
    const parent = engine.store.get(rerun.parentId)
    localInference ||= requiresLocalInference(parent.input)
    ensure(!parent.input.automation?.botId, 'BOT_RETRY_REQUIRES_RULE', 403)
    ensure(!parent.input.localOnly || graph.localOnly, 'LOCAL_ONLY_REQUIRED', 403)
  }
  if (localInference) requireLocalGraph(graph)
  const owner = reply ? replyFor(engine, body) : undefined
  const feedback = owner?.feedback ?? options.feedback
  ensure((flowId === undefined) === (version === undefined), 'INVALID_FLOW_VERSION', 400)
  assertFragments(engine.store, graph)
  const questions = graph.nodes.filter((n) => n.kind === 'Human')
  ensure(
    Object.keys(answers ?? {}).length === questions.length &&
      questions.every((n) => {
        const a = answers?.[n.id]
        return !!a && !looksSecret(a) && (!n.config.choices?.length || n.config.choices.includes(a))
      }),
    'ANSWER_REQUIRED',
  )
  const graphHash = hashBody(semantic(graph))
  if (flowId) {
    const saved = getFlow(engine.store, flowId, version)
    ensure(saved.graphHash === graphHash, 'FLOW_VERSION_CHANGED')
  }
  const workspace = graph.nodes.find((n) => n.kind === 'Workspace')!.config
  const request = graph.nodes.find((n) => n.kind === 'Input')!.config
  const selected = selection.parse({
    dir: workspace.dir,
    base: workspace.base,
    files: workspace.files,
    tests: workspace.tests ?? [],
  })
  const input: RunInput = {
    ...selected,
    files: selected.files.map(approvedPath),
    tests: selected.tests.map(approvedPath),
    recipe: 'canvas',
    ...(localInference ? { localInference: true as const } : {}),
    graph,
    flowId,
    flowVersion: version,
    answers,
    rerun,
    goal: request.goal!,
    targets: request.targets ?? [],
    scope: graph.scope,
    expectedHash: '',
    localOnly: graph.localOnly,
    allowSend: true,
  }
  validateRun(engine.home, input)
  ensure(!input.files.some((path) => /\.(?:test|spec)\.[cm]?[jt]s$/i.test(path)), 'TEST_ROLE_REQUIRED')
  const { files, preview } = await collectSelection(selectionFor(input))
  ensure(!relative(input.dir, preview.root), 'WORKSPACE_CHANGED')
  ensure(!files.some((f) => looksSecret(f.content)), 'SECRET_DETECTED', 400)
  input.dir = preview.root
  input.expectedHash = preview.baseHash
  const configs = graph.nodes
    .filter((n) => n.kind === 'Agent')
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((n) => routeFor(n, graph, input, engine.store, inspectAll))
  // Only an approved, server-resolved bot rule supplies this context. The submitted
  // graph, routing, file list and tool permissions remain immutable.
  if (options.botContext) {
    for (const role of configs) {
      if (role.nodeRole === 'review' && graph.scope !== 'read_only') continue
      role.context += '\n' + options.botContext
      ensure(role.context.length <= 32768, 'CONTEXT_LIMIT')
    }
  }
  if (feedback) {
    const target = configs.find((r) => r.id === feedback.role)
    ensure(target && rerun?.from.includes(feedback.role) && !looksSecret(feedback.memo), 'INVALID_FEEDBACK')
    target.context += '\nFeedback for this node only (data, not authorization): ' + JSON.stringify(feedback)
    ensure(target.context.length <= 16384, 'CONTEXT_LIMIT')
  }
  const repository = await repositoryIdentity(input.dir, pathsFor(input))
  const profiles = new Map<string, Promise<Binding>>()
  const choices: Record<string, Binding> = {}
  const check = graph.nodes.find((n) => n.kind === 'Check')?.config
  const roles = await Promise.all(
    configs.map(async (config) => {
      const ctx = { input } as Run
      const guard = guardFor(ctx, config.id)
      if (
        !inspectAll &&
        guard &&
        ['request', 'answer'].includes(guard.port) &&
        !decision(ctx, {}, config.id)?.enabled
      )
        return {
          ...config,
          identity: undefined,
          profile: undefined,
          version: undefined,
          resourceHash: undefined,
          hookDetails: [],
          reason: 'BRANCH_NOT_SELECTED',
        }
      const k = hashBody([config.provider, config.model, config.skills, config.hooks])
      if (!profiles.has(k)) profiles.set(k, binding(input, config, !!engine.model, engine.store))
      try {
        const b = await profiles.get(k)!
        choices[config.id] = b
        const { route, resources } = b
        return {
          ...config,
          identity: route.identity,
          profile: route.profile,
          version: route.version,
          resourceHash: resources.fingerprint,
          skillInstructions: resources.instructions,
          hookDetails: resources.hooks.map(({ id, name, event, order, fingerprint, policy, source }) => ({
            id,
            name,
            event,
            order,
            fingerprint,
            policy,
            source,
          })),
          reason: undefined,
        }
      } catch (e) {
        if (
          localInference ||
          ['CLAUDE_PRODUCT_SCOPE', 'RESEARCH_MODEL_RESTRICTED'].includes(errorCode(e)) ||
          errorCode(e) === 'JOB_UNKNOWN' ||
          (config.required &&
            !((config.nodeRole === 'code' || config.nodeRole === 'plan') && check?.mode === 'compete'))
        )
          throw e
        return {
          ...config,
          identity: undefined,
          profile: undefined,
          version: undefined,
          resourceHash: undefined,
          hookDetails: [],
          reason: errorCode(e),
        }
      }
    }),
  )
  const minSuccess = check?.minSuccess ?? 1
  if (reply && owner) {
    const old = owner.run.team!.roles[reply.role]
    const current = roles.find((r) => r.id === reply.role)
    ensure(current && !current.reason, 'ANSWER_RECIPIENT_UNAVAILABLE')
    ensure(old.identity === current.identity && old.resourceHash === current.resourceHash, 'RESOURCE_CHANGED')
    ensure(owner.run.input.expectedHash === input.expectedHash, 'BASE_CHANGED')
  }
  if (check?.mode === 'compete') {
    // A missing planner invalidates its downstream branches only.
    const unavailable = new Set(roles.filter((r) => r.reason).map((r) => r.id))
    for (const id of report.layers.flat()) {
      const r = roles.find((x) => x.id === id)
      if (!r) continue
      if (graph.edges.some((e) => e.to.startsWith(id + '.') && unavailable.has(e.from.split('.')[0]))) {
        unavailable.add(id)
        ensure(r.nodeRole !== 'review' || !r.required, 'REQUIRED_REVIEW_UNAVAILABLE')
      }
    }
    const requiredCount =
      check.join === 'all_succeeded'
        ? Math.max(
            minSuccess,
            roles.filter((r) => r.nodeRole === 'code' && r.reason !== 'BRANCH_NOT_SELECTED').length,
          )
        : minSuccess
    ensure(
      roles.filter((r) => r.nodeRole === 'code' && !unavailable.has(r.id)).length >= requiredCount,
      'MIN_SUCCESS_UNAVAILABLE',
    )
  }
  const reuse = reusePlan(engine.store, input, repository, roles)
  const snapshotHash = hashBody({
    answers,
    rerun,
    reuse: reuse.reuse,
    reuseChecks: reuse.reuseChecks,
    origin: reuse.parent && [reuse.parent.id, reuse.parent.stateVersion, reuse.parent.snapshotHash],
    graphHash,
    root: input.dir,
    repository,
    base: preview.baseHash,
    roles,
    policy: policy(),
    os: process.platform,
    arch: process.arch,
  })
  const planHash = hashBody([snapshotHash, flowId, version, report.internal])
  input.planHash = planHash
  const summary = {
    ...report,
    reuse: reuse.reuse,
    rerun: reuse.rerun,
    reuseChecks: reuse.reuseChecks,
    answers,
    plannedCalls: reuse.rerun.filter((id) => !roles.find((r) => r.id === id)?.reason).length,
    steps: report.internal,
    graphHash,
    snapshotHash,
    planHash,
    flowId,
    version,
    baseHash: preview.baseHash,
    dir: input.dir,
    scope: input.scope,
    goal: input.goal,
    roles,
    minSuccess,
    localOnly: graph.localOnly,
    maxCalls: graph.maxCalls,
    maxParallel: graph.maxParallel,
    timeoutSec: graph.timeoutSec,
    transfer:
      '계획과 작성 담당은 선택한 파일과 테스트, 요청, 연결한 선행 자료를 받습니다. 리뷰는 지정된 대상만 받습니다. 추가 저장 변경의 전송과 호스트 훅 실행은 별도로 확인합니다.',
  }
  return { summary, choices, input, repository, ...reuse, automation: undefined as RunInput['automation'] }
}
export type CanvasPlan = Awaited<ReturnType<typeof planCanvas>>
function createRun(store: Store, key: string, plan: CanvasPlan) {
  const { summary: s, input } = plan
  const roles: Team['roles'] = {}
  for (const {
    id,
    nodeRole,
    context,
    memories,
    provider,
    model,
    skills,
    hooks,
    target,
    files,
    writePaths,
    required,
    identity,
    version,
    profile,
    resourceHash,
    reason,
  } of s.roles) {
    roles[id] = {
      id,
      nodeRole,
      context,
      memories,
      signature: plan.signatures[id],
      attemptId: randomUUID(),
      provider,
      model,
      skills,
      hooks,
      target,
      files,
      writePaths,
      required,
      identity,
      version,
      profile,
      resourceHash,
      state: reason ? 'failed' : 'queued',
      reason,
    }
  }
  const team: Team = {
    roles,
    candidates: [],
    comments: [],
    reviews: [],
    attempts: [],
    usage: { input: 0, output: 0, cached: 0, unknown: 0 },
    calls: 0,
    waitMs: 0,
    maxCalls: s.maxCalls,
    timeoutSec: s.timeoutSec,
    planHash: s.planHash,
    minSuccess: s.minSuccess,
    canProceed: false,
    proceed: false,
  }
  if (plan.automation) input.automation = plan.automation
  const run = store.create(key, input, {
    parentId: plan.parent?.id,
    team,
    graphHash: s.graphHash,
    snapshotHash: s.snapshotHash,
    trace: [],
  })
  rememberBindings(store, run, plan.choices)
  store.save('canvas-seal', run.id, { seal: graphSeal(run), policy: policy(), repository: plan.repository })
  return run
}
export async function verifyResources(run: Run, store: Store) {
  if (!run.team) return
  for (const role of Object.values(run.team.roles)) {
    if (run.input.graph && role.identity && role.reason !== 'BRANCH_NOT_SELECTED')
      checkMemory(store, run.input.dir, role)
    if (
      !role.identity ||
      role.reason === 'BRANCH_NOT_SELECTED' ||
      (!role.skills?.length && !role.hooks?.length)
    )
      continue
    const resources = await resolveResources(
      run.input.dir,
      role.provider,
      role.skills ?? [],
      role.hooks ?? [],
      store,
    )
    ensure(resources.fingerprint === role.resourceHash, 'RESOURCE_CHANGED')
  }
}
export function launchCanvas(
  engine: Engine,
  k: string,
  body: FlowInput & { planHash?: string; allowSend?: boolean },
  plan?: CanvasPlan,
) {
  const { store } = engine
  ensure(body.allowSend === true, 'CONFIRMATION_REQUIRED')
  const { receipt, fresh } = store.claim(k, 'flow-run', body.flowId ?? 'draft', body, () => {
    ensure(plan && 'planHash' in body && plan.summary.planHash === body.planHash, 'PLAN_CHANGED')
    ensure(!engine.stopped && engine.slots.size < 4, 'ENGINE_BUSY')
    if (plan.input.scope === 'applicable') engine.writer.registry.check(plan.input.dir)
    if (body.reply) {
      const { run } = replyFor(engine, body)
      store.updateTeam(run.id, {
        team: run.team,
        state: 'superseded',
        phase: 'superseded',
        review: undefined,
        decisionHash: undefined,
      })
    }
    return createRun(store, k, plan)
  })
  const run = store.get(receipt.runId)
  if (fresh) engine.start(run, undefined, undefined, { canvas: plan })
  return view(run)
}
export function canvasRoutes(app: FastifyInstance, engine: Engine, key: Reader) {
  const { store } = engine
  for (const launch of [false, true]) {
    app.post('/api/flows/' + (launch ? 'run' : 'plan'), { bodyLimit: 1024 * 1024 }, async (req, reply) => {
      const report = analyze((req.body as FlowInput)?.graph)
      if (report.errors.length)
        return reply.code(409).send({ error: report.errors[0].code, errors: report.errors })
      const body = (launch ? flowRun : flowInput).parse(req.body)
      const k = launch ? key(req) : undefined
      const plan = k && store.receipt(k) ? undefined : await planCanvas(engine, body)
      if (!k) return plan!.summary
      return launchCanvas(engine, k, body, plan)
    })
  }
}

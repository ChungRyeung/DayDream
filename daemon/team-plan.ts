import { randomUUID } from 'node:crypto'
import { costDecision } from './rust-domain.ts'
import { compareBoundRole } from './rust-contract.ts'
import { hostPlan } from './host-plan.ts'
import { sharedPlan, checkRuleRecipients } from './rule-replay.ts'
import { requireDependencies } from './change-dependencies.ts'
import { relative } from 'node:path'
import {
  Problem,
  looksSecret,
  view,
  type Run,
  type RunInput,
  type Team,
  type Retry,
  type Role,
  type Prepare,
  type canvasLineComment,
  type resolveComment,
} from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import { approvedPath, collectSelection } from './workspace.ts'
import { isLocal, resolveRoute } from './providers.ts'
import {localBounds} from './local-models.ts'
import { requireLocalInput, requiresLocalInference, requireVerifiedLocal } from './provider-policy.ts'
import { resolveResources } from './resources.ts'
import { selectionFor } from './sessions.ts'
import type { Store } from './store.ts'
import { sealCheck, sealRole,requireCandidateNote } from './team-evidence.ts'
import { patchLine } from '../web/candidate-gate.js'
import { testRunner } from '../web/graph.js'

export function ensure(ok: unknown, code: string, status = 409): asserts ok {
  if (!ok) throw new Problem(status, code)
}
export const reviewRoles = ['review', 'coverage']
export const revisable = [
  'waiting_selection',
  'waiting_approval',
  'review_blocked',
  'proposal_ready',
  'report_ready',
  'stopped',
  'failed',
]
export function errorCode(e: unknown) {
  const code = (e as NodeJS.ErrnoException).code ?? (e as Error).message
  return /^[A-Z][A-Z0-9_]+$/.test(code) ? code : 'AGENT_FAILED'
}
export async function binding(
  input: RunInput,
  role: Role & { hooks?: string[] },
  simulate: boolean,
  store?: Store,
) {
  const [{ profile, route }] = await Promise.all([
    resolveRoute({ ...input, ...role }, simulate),
    compareBoundRole(role,input.recipe==='canvas'),
  ])
  if (role.localSteps && !simulate) requireVerifiedLocal(profile,role.model)
  if (role.effort)
    ensure(
      (role.provider === 'codex' || role.provider === 'claude') &&
        !!role.model &&
        (simulate || profile.efforts?.[role.model]?.includes(role.effort)),
      'UNSUPPORTED_EFFORT',
    )
  if (role.outputTokens !== undefined)
    ensure(
      isLocal(role.provider) &&
        Number.isInteger(role.outputTokens) &&
        role.outputTokens >= 256 &&
        role.outputTokens <= 4096,
      'UNSUPPORTED_OUTPUT_LIMIT',
    )
  if (role.effort || role.outputTokens)
    route.identity = hashBody([route.identity, role.effort, role.outputTokens])
  const resources = await resolveResources(
    input.dir,
    role.provider,
    role.skills ?? [],
    role.hooks ?? [],
    store,
  )
  for (const skill of resources.skills)
    ensure(
      !skill.models.length || skill.models.includes('inherit') || skill.models.includes(role.model ?? ''),
      'SKILL_MODEL_MISMATCH',
    )
  return { profile, route, resources }
}
type Binding = Awaited<ReturnType<typeof binding>>
export function checkRecipe(input: RunInput) {
  const { recipe, team } = input
  ensure(team, 'TEAM_REQUIRED', 400)
  if (requiresLocalInference(input)) requireLocalInput(input)
  const mandatory: Record<string, string[]> = {
    'plan-and-code': ['plan', 'code'],
    'fix-and-test': ['code', 'test'],
    'best-of-n': ['A', 'B'],
    'local-to-review': ['plan', 'review', 'coverage'],
  }
  const roleIds = Object.keys(team.roles)
  ensure(
    mandatory[recipe]?.every((id) => roleIds.includes(id)) &&
      roleIds.every((id) => ['plan', ...reviewRoles, ...mandatory[recipe]].includes(id)),
    'ROLE_REQUIRED',
    400,
  )
  ensure((team.minSuccess ?? 1) === 1 || recipe === 'best-of-n', 'INVALID_MINIMUM', 400)
  if (recipe === 'plan-and-code' || recipe === 'local-to-review')
    ensure(isLocal(team.roles.plan!.provider), 'LOCAL_PLANNER_REQUIRED', 400)
  ensure(input.files.length > 0, 'FILE_REQUIRED', 400)
  ensure(
    ![...input.files, ...(input.create ?? []), ...(input.moves?.map((m) => m.to) ?? [])].some(testRunner),
    'TEST_ROLE_REQUIRED',
    400,
  )
  for (const [id, r] of Object.entries(team.roles)) {
    if (input.localOnly) ensure(isLocal(r.provider), 'LOCAL_ONLY_REQUIRED', 403)
    if (team.maxCostUsd !== undefined) ensure(isLocal(r.provider) && input.localOnly, 'COST_UNBOUNDED', 400)
    ensure(r.required !== false || reviewRoles.includes(id), 'MANDATORY_ROLE', 400)
    ensure(!looksSecret(JSON.stringify(r)), 'SECRET_DETECTED', 400)
  }
  if (recipe === 'local-to-review')
    ensure(
      team.roles.review?.required !== false && team.roles.coverage?.required !== false,
      'MANDATORY_ROLE',
      400,
    )
}
export function reuseRole(parent: Run | undefined, retry: Retry | undefined, id: string) {
  const prior = parent?.team?.roles[id]
  return Boolean(
    prior &&
      retry &&
      retry.role !== 'plan' &&
      retry.role !== id &&
      !reviewRoles.includes(id) &&
      prior.state === 'completed',
  )
}
export async function teamPlan(
  input: RunInput,
  simulation: boolean,
  parent?: Run,
  retry?: Retry,
  store?: Store,
) {
  checkRecipe(input)
  const opts = input.team!
  const { preview, files } = await collectSelection(selectionFor(input))
  ensure(!relative(input.dir, preview.root) && input.expectedHash === preview.baseHash, 'BASE_CHANGED')
  ensure(!files.some((f) => looksSecret(f.content)), 'SECRET_DETECTED', 400)
  const choices: Record<string, Binding> = {}
  const users = opts.roles
  const sharedInstructions=parent&&store?sharedPlan(store,parent,input):undefined
  const canReuse=(id:string)=>!sharedInstructions?.invalidate.includes(id)&&reuseRole(parent,retry,id)
  if(input.costPlan){
    const agents=Object.entries(users).map(([id,r])=>({id,kind:'Agent' as const,x:0,y:0,label:id,
      config:{provider:r.provider,model:r.model}}))
    ensure((await costDecision(input.costPlan,agents)).matches,'COST_PLAN_CHANGED',409)
  }
  if (parent && retry) {
    ensure(store, 'MISSING_EVIDENCE_STORE')
    for (const id of Object.keys(users)) {
      const previous = parent.team!.roles[id]
      // Retrying an author includes their old patch and inline comments as
      // feedback, even though the author will execute again.
      if (canReuse(id) || (id === retry.role && previous?.patchHash))
        sealRole(store, parent, previous)
      if (id === retry.role && previous?.skills?.length && previous.identity) {
        const resources = await resolveResources(
          input.dir,
          previous.provider,
          previous.skills,
          previous.hooks ?? [],
          store,
        )
        ensure(resources.fingerprint === previous.resourceHash, 'RESOURCE_CHANGED')
      }
    }
    for (const c of parent.team!.candidates) {
      const authors = c.id === 'C+T' ? ['code', 'test'] : [c.id]
      if (c.state === 'passed' && authors.every(canReuse))
        sealCheck(store, parent, c)
    }
  }
  const paths = files.map((f) => f.path)
  const delivery = new Map<string, string[]>()
  for (const [id, r] of Object.entries(users)) {
    if (!r.readPaths && !r.sendPaths && !r.writePaths) {
      delivery.set(id, paths)
      continue
    }
    ensure(!reviewRoles.includes(id) && !input.create?.length && !input.moves?.length && !input.remove?.length, 'OUT_OF_SCOPE', 400)
    const read = r.readPaths ?? paths
    const send = r.sendPaths ?? read
    const inside = (subset: string[], outer: string[]) =>
      new Set(subset).size === subset.length && subset.every(p => outer.includes(p))
    ensure(inside(read, paths) && inside(send, read), 'OUT_OF_SCOPE', 400)
    if (id === 'plan') ensure(!r.writePaths, 'OUT_OF_SCOPE', 400)
    else {
      const allowed = id === 'test' ? input.tests : input.files
      const edits = r.writePaths ?? allowed
      ensure(edits.length && inside(edits, allowed) && inside(edits, send), 'OUT_OF_SCOPE', 400)
    }
    delivery.set(id, paths.filter(p => send.includes(p)))
  }
  for(const [id,r] of Object.entries(users)){
    if(!r.localSteps&&!r.localCheck&&!r.localDetail)continue
    ensure(!!r.localSteps&&isLocal(r.provider)&&!!r.model&&['code','test','A','B'].includes(id)&&
      !requiresLocalInference(input)&&
      (!r.localDetail||r.localCheck),'LOCAL_TOOLS_PC_REQUIRED',403)
    ensure(!r.localCheck||(input.tests.length>0&&input.tests.every(path=>delivery.get(id)?.includes(approvedPath(path)))),
      'LOCAL_OUT_OF_SCOPE',403)
  }
  const planner = delivery.get('plan')
  if (planner) for (const [id, sent] of delivery) {
    if (id !== 'plan' && !reviewRoles.includes(id))
      ensure(planner.every(p => sent.includes(p)), 'OUT_OF_SCOPE', 400)
  }
  const unique = new Map<string, Promise<Binding>>()
  const entries = await Promise.all(
    Object.entries(users).map(async ([id, r]) => {
      const plan = { ...r, id, files: delivery.get(id)!, required: r.required !== false }
      // A retry cannot silently revive a failed or cancelled competing author.
      if (
        parent &&
        retry &&
        ['A', 'B'].includes(id) &&
        retry.role !== 'plan' &&
        retry.role !== id &&
        !reuseRole(parent, retry, id)
      ) {
        return { ...plan, reason: 'SIBLING_NOT_RETRIED', reuse: false }
      }
      try {
        const key = hashBody(r)
        if (!unique.has(key)) unique.set(key, binding(input, r, simulation, store))
        const b = await unique.get(key)!
        choices[id] = b
        const prev = parent?.team?.roles[id]
        if (prev && (id !== retry?.role || (prev.questionId && !retry.assignment)) && prev.identity)
          ensure(
            prev.identity === b.route.identity && prev.resourceHash === b.resources.fingerprint,
            'RESOURCE_CHANGED',
          )
        const writable = r.writePaths ?? (id === 'test' ? input.tests : ['code', 'A', 'B'].includes(id) ? input.files : [])
        const readOnly = plan.files.filter(p => !writable.includes(p))
        return {
          ...plan,
          identity: b.route.identity,
          profile: b.route.profile,
          localBounds:localBounds(b.profile,plan,files),
          ...(b.profile.nativeSession && b.profile.nativeStamp && plan.model && !input.localOnly &&
            !parent && !requiresLocalInference(input) && ['plan','code','test','A','B'].includes(id)
            ? {nativeStamp:b.profile.nativeStamp} : {}),
          version: b.route.version,
          resourceHash: b.resources.fingerprint,
          readOnly,
          skillInstructions: b.resources.instructions,
          reuse: canReuse(id),
          reason: undefined,
        }
      } catch (err) {
        if (
          requiresLocalInference(input) ||
          ['CLAUDE_PRODUCT_SCOPE', 'RESEARCH_MODEL_RESTRICTED'].includes(errorCode(err)) ||
          errorCode(err) === 'RESOURCE_CHANGED' ||
          errorCode(err) === 'JOB_UNKNOWN' ||
          (!['A', 'B'].includes(id) && plan.required)
        )
          throw err
        return { ...plan, reason: errorCode(err), reuse: false }
      }
    }),
  )
  ensure(
    input.recipe !== 'best-of-n' || Number(!!choices.A) + Number(!!choices.B) >= (opts.minSuccess ?? 1),
    'MIN_SUCCESS_UNAVAILABLE',
  )
  if(parent)checkRuleRecipients(parent,entries,sharedInstructions)
  const available =
    entries.filter((e) => !e.reason && !e.reuse).length + Number(input.recipe === 'local-to-review')
  const minCalls =
    entries.filter((e) => !e.reason && !e.reuse && e.required && !['A', 'B'].includes(e.id)).length +
    (input.recipe === 'best-of-n'
      ? Math.max(
          0,
          (opts.minSuccess ?? 1) - entries.filter((e) => e.reuse && ['A', 'B'].includes(e.id)).length,
        )
      : 0) +
    Number(input.recipe === 'local-to-review')
  ensure(minCalls <= (opts.maxCalls ?? 12), 'BUDGET_EXHAUSTED')
  const comments =
    parent?.team?.comments.filter(
      (c) => !c.stale && !c.resolvedAt && c.role === retry?.role &&
        c.attemptId === parent.team?.roles[c.role]?.attemptId && c.patchHash===parent.team?.roles[c.role]?.patchHash,
    ) ?? []
  if(parent&&comments.length){
    ensure(store,'MISSING_EVIDENCE_STORE')
    for(const note of comments)requireCandidateNote(store,parent,note)
  }
  const old = retry ? parent?.team?.roles[retry.role] : undefined
  const candidate = parent?.team?.candidates.find(
    (c) => c.id === retry?.role || (c.id === 'C+T' && ['code', 'test'].includes(retry?.role ?? '')),
  )
  const feedback = retry
    ? {
        previousPatch: old?.patch,
        failedTests: candidate?.check.candidate
          ?.filter((c) => c.status !== 'passed')
          .slice(0, 24)
          .map((c) => ({ id: c.id, status: c.status })),
        previousResult: candidate?.reason ?? old?.reason,
        question: old?.question,
        memo: retry.memo,
        lineComments: comments,
        findings: parent?.team?.reviews
          .flatMap((x) => x.findings)
          .filter((f) => (f as { owner?: string })?.owner === (retry.role === 'test' ? 'test' : 'code')),
      }
    : undefined
  const retrySummary = (role:Role) => ({
    provider:role.provider,model:role.model,skills:role.skills??[],hooks:role.hooks??[],
    effort:role.effort,outputTokens:role.outputTokens,localSteps:role.localSteps,
    localCheck:!!role.localCheck,localDetail:!!role.localDetail,
  })
  const details = {
    ...(retry&&old ? {retrySettings:{
      previous:retrySummary(parent!.input.team!.roles[retry.role]!),
      next:retrySummary(users[retry.role]!),
    }} : {}),
    feedback,
    hostPlan:hostPlan(input,entries,store,parent?.hostPlans?.at(-1)),
    recipe: input.recipe,
    goal: input.goal,
    scope: input.scope,
    dir: input.dir,
    baseHash: preview.baseHash,
    roles: entries,
    files: input.files,
    tests: input.tests,
    operations: { create: input.create, moves: input.moves, remove: input.remove },
    localOnly: !!input.localOnly,
    estimatedCalls: available,
    ...(parent?{sharedInstructions,avoidedCalls:entries.filter(r=>r.reuse).length}:{}),
    costPlan:input.costPlan,
    maxCalls: opts.maxCalls ?? 12,
    timeoutSec: opts.timeoutSec ?? 120,
    minSuccess: opts.minSuccess ?? 1,
    mode: 'all_settled',
    parent: parent?.id,
    retryRole: retry?.role,
    memo: retry?.memo,
    lineComments: comments,
    transfer:
      '역할별 전송 목록에 포함된 파일을 전달합니다. 독립 검토자는 검토 대상 전체를 받습니다. 계획 담당의 범위가 좁으면 최종 종합에는 허용 파일과 검토 판정·발견 건수만 전달합니다. 최종본의 추가 사용자 변경은 별도 확인합니다.',
  }
  const planHash = hashBody([
    { ...input, planHash: undefined },
    details,
    retry?.stateVersion,
    retry?.answerId,
  ])
  ensure(!input.planHash || planHash === input.planHash, 'PLAN_CHANGED')
  return { choices, summary: { ...details, planHash }, parent, retry, input }
}
export type TeamPlan = Awaited<ReturnType<typeof teamPlan>>
export function newTeam(plan: TeamPlan): Team {
  const { summary: s } = plan
  const usersForTeam = plan.input.team!.roles
  const roles: Team['roles'] = {}
  for (const r of s.roles) {
    const configured = usersForTeam[r.id as keyof typeof usersForTeam]!
    if (r.reuse) {
      const old = plan.parent!.team!.roles[r.id]
      // A restored result has its own attempt. Do not inherit prior workspaces,
      // provider sessions, timing, usage or execution authority.
      roles[r.id] = {
        ...configured,
        id: r.id,
        files: r.files,
        attemptId: randomUUID(),
        sourceAttempt: old.attemptId,
        required: r.required,
        identity: old.identity,
        version: old.version,
        profile: old.profile,
        resourceHash: old.resourceHash,
        state: 'queued',
      }
    } else {
      roles[r.id] = {
        ...configured,
        id: r.id,
        files: r.files,
        attemptId: randomUUID(),
        required: r.required,
        state: r.reason ? 'failed' : 'queued',
        reason: r.reason,
        ...('identity' in r
          ? { identity: r.identity, version: r.version, profile: r.profile, resourceHash: r.resourceHash }
          : {}),
      }
    }
  }
  return {
    roles,
    comments:
      plan.parent?.team?.comments.map((c) => ({
        ...c,
        stale: c.stale || !!c.candidate || roles[c.role]?.attemptId !== c.attemptId,
      })) ?? [],
    candidates: [],
    calls: 0,
    maxCalls: s.maxCalls,
    usage: { input: 0, output: 0, cached: 0, unknown: 0 },
    reviews: [],
    minSuccess: s.minSuccess,
    attempts: [],
    planHash: s.planHash,
    waitMs: 0,
    timeoutSec: s.timeoutSec,
    canProceed: false,
    proceed: false,
    from: s.parent,
    roleRetry: s.retryRole,
  }
}

export function choiceTarget(run: Run, body: Prepare) {
  const t = run.team
  ensure(
    t &&
      run.stateVersion === body.stateVersion &&
      !run.receiptId &&
      ['waiting_selection', 'waiting_approval', 'review_blocked'].includes(run.state),
    'STALE_SELECTION',
  )
  const candidate = t.candidates.find((c) => c.id === (body.candidate ?? t.selected))
  if (t.winner) ensure(candidate?.id === t.winner, 'WINNER_LOCKED')
  ensure(
    candidate?.state === 'passed' && t.candidates.filter((c) => c.state === 'passed').length >= t.minSuccess,
    'VERIFIED_CANDIDATE_REQUIRED',
  )
  ensure(!(body.allGroups && body.groupIds), 'GROUP_CONFLICT', 400)
  const groupIds =
    body.groupIds ??
    (!body.allGroups && candidate.id === t.selected ? t.selectedGroups : undefined) ??
    candidate.groups.map((g) => g.id)
  return { candidate, groupIds }
}
export function choice(run: Run, body: Prepare) {
  const { candidate, groupIds } = choiceTarget(run, body)
  ensure(
    new Set(groupIds).size === groupIds.length &&
      groupIds.every((id) => candidate.groups.some((g) => g.id === id)),
    'STALE_GROUP',
  )
  requireDependencies(candidate.groups, groupIds)
  ensure(
    candidate.groups.some(
      (g) => groupIds.includes(g.id) && g.paths.some((p) => !run.input.tests.map(approvedPath).includes(p)),
    ),
    'CODE_GROUP_REQUIRED',
  )
  return { candidate, groupIds: [...groupIds].sort() }
}
export function retryRequest(run: Run, body: Retry) {
  ensure(
    run.team &&
      run.input.recipe !== 'canvas' &&
      revisable.includes(run.state) &&
      run.stateVersion === body.stateVersion &&
      !run.receiptId &&
      !run.collected,
    'STALE_RUN',
  )
  const role = run.team.roles[body.role]
  ensure(role, 'UNKNOWN_ROLE', 400)
  ensure(
    role.questionId === body.answerId &&
      (!role.questionId || (!!body.memo && Date.parse(role.questionExpiresAt!) > Date.now())),
    'STALE_QUESTION',
  )
  ensure(!body.memo || !looksSecret(body.memo), 'SECRET_DETECTED', 400)
  const input = structuredClone(run.input)
  input.planHash = body.planHash
  if (body.assignment) {
    ensure(
      body.assignment.required === undefined || body.assignment.required === role.required,
      'POLICY_CHANGED',
    )
    const original = input.team!.roles[body.role]!
    const next = body.assignment
    // Changing a model is not consent to change the tool budget, the check
    // schedule or the scope of diagnostic data returned to that model.
    for(const field of ['localSteps','localCheck','localDetail'] as const){
      ensure(next[field]===undefined||next[field]===original[field],'RETRY_TOOL_POLICY_CHANGED')
    }
    if(original.localSteps){
      ensure(['ollama','lmstudio'].includes(next.provider)&&!!next.model&&
        !requiresLocalInference(input),'RETRY_TOOL_POLICY_CHANGED')
    }
    const effort = next.effort ?? original.effort
    const outputTokens = next.outputTokens ?? original.outputTokens
    // A remote or older client may send just the new model. Never interpret
    // missing policy fields as permission to drop existing hooks or limits.
    ensure(!effort || ['codex','claude'].includes(next.provider), 'UNSUPPORTED_EFFORT', 409)
    ensure(!outputTokens || isLocal(next.provider), 'UNSUPPORTED_OUTPUT_LIMIT', 409)
    if (original.hooks?.length)
      ensure(!next.hooks || hashBody(original.hooks) === hashBody(next.hooks), 'POLICY_CHANGED', 409)
    input.team!.roles[body.role] = {
      ...next, required: role.required, effort, outputTokens,
      localSteps:original.localSteps,localCheck:original.localCheck,localDetail:original.localDetail,
      hooks: original.hooks?.length ? original.hooks : next.hooks,
      skills: next.skills ?? original.skills,
      readPaths: original.readPaths, sendPaths: original.sendPaths, writePaths: original.writePaths,
    }
  }
  return input
}
export function comment(store: Store, run: Run, b: ReturnType<typeof canvasLineComment.parse>) {
  ensure(
    run.team && view(run).allowedActions.includes(run.input.graph?'canvas_comment':'comment') &&
      run.stateVersion === b.stateVersion&&Object.hasOwn(run.team.roles,b.role),
    'STALE_RUN',
  )
  const r = run.team.roles[b.role]
  if(run.input.graph)ensure((r.nodeRole==='code'||r.nodeRole==='test')&&r.state==='completed','STALE_PATCH')
  ensure(
    r?.patch && r.patchHash === b.patchHash && r.attemptId === b.attemptId && sha(r.patch) === b.patchHash,
    'STALE_PATCH',
  )
  ensure(!looksSecret(b.text) && run.team.comments.length < 64, 'COMMENT_REJECTED', 400)
  const path = approvedPath(b.path)
  const note={...b,path,id:randomUUID()}
  ensure(patchLine(r.patch,note),'LINE_NOT_FOUND')
  requireCandidateNote(store,run,note)
  run.team.comments.push(note)
  return store.updateTeam(run.id, { team: run.team, state: run.state, phase: 'line_comment' })
}

export function changeComment(store:Store,run:Run,b:ReturnType<typeof resolveComment.parse>) {
  const team=run.team
  ensure(team&&run.stateVersion===b.stateVersion&&!run.collected&&!run.receiptId&&
    (view(run).allowedActions.includes(run.input.graph?'canvas_comment':'comment')||
      run.state==='superseded'),'STALE_RUN')
  const note=team.comments.find(x=>x.id===b.comment)
  ensure(note&&!note.stale&&!!note.resolvedAt!==b.resolved,'STALE_PATCH')
  const author=team.roles[note.role]
  ensure(author?.attemptId===note.attemptId&&author.patchHash===note.patchHash&&author.patch&&
    sha(author.patch)===note.patchHash&&patchLine(author.patch,note),'STALE_PATCH')
  requireCandidateNote(store,run,note)
  if(b.resolved)note.resolvedAt=new Date().toISOString()
  else delete note.resolvedAt
  return store.updateTeam(run.id,{team,state:run.state,phase:b.resolved?'comment_resolved':'comment_reopened'})
}

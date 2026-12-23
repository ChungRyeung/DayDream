import { randomUUID } from 'node:crypto'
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
  type lineComment,
} from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import { approvedPath, collectSelection } from './workspace.ts'
import { isLocal, resolveRoute } from './providers.ts'
import { requireLocalInput, requiresLocalInference } from './provider-policy.ts'
import { resolveResources } from './resources.ts'
import { selectionFor } from './sessions.ts'
import type { Store } from './store.ts'
import { sealCheck, sealRole } from './team-evidence.ts'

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
  const { profile, route } = await resolveRoute({ ...input, ...role }, simulate)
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
  const test = /\.(?:test|spec)\.[cm]?[jt]s$/i
  ensure(
    ![...input.files, ...(input.create ?? []), ...(input.moves?.map((m) => m.to) ?? [])].some((p) =>
      test.test(p),
    ),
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
  const users: Record<string, Role> = opts.roles
  if (parent && retry) {
    ensure(store, 'MISSING_EVIDENCE_STORE')
    for (const id of Object.keys(users)) {
      const previous = parent.team!.roles[id]
      // Retrying an author includes their old patch and inline comments as
      // feedback, even though the author will execute again.
      if (reuseRole(parent, retry, id) || (id === retry.role && previous?.patchHash))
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
      if (c.state === 'passed' && authors.every((id) => reuseRole(parent, retry, id)))
        sealCheck(store, parent, c)
    }
  }
  const paths = files.map((f) => f.path)
  const unique = new Map<string, Promise<Binding>>()
  const entries = await Promise.all(
    Object.entries(users).map(async ([id, r]) => {
      const plan = { ...r, id, files: paths, required: r.required !== false }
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
        const readOnly = id === 'test' ? input.files : ['code', 'A', 'B'].includes(id) ? input.tests : paths
        return {
          ...plan,
          identity: b.route.identity,
          profile: b.route.profile,
          version: b.route.version,
          resourceHash: b.resources.fingerprint,
          readOnly,
          skillInstructions: b.resources.instructions,
          reuse: reuseRole(parent, retry, id),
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
      (c) => !c.stale && c.role === retry?.role && c.attemptId === parent.team?.roles[c.role]?.attemptId,
    ) ?? []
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
  const details = {
    feedback,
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
    maxCalls: opts.maxCalls ?? 12,
    timeoutSec: opts.timeoutSec ?? 120,
    minSuccess: opts.minSuccess ?? 1,
    mode: 'all_settled',
    parent: parent?.id,
    retryRole: retry?.role,
    memo: retry?.memo,
    lineComments: comments,
    transfer:
      '선택한 코드와 테스트 전문을 각 역할에 전달합니다. 계획과 변경 결과, 검사 근거는 후속 역할에 전달됩니다. 최종본의 추가 사용자 변경은 별도 확인합니다.',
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
        stale: c.stale || roles[c.role]?.attemptId !== c.attemptId,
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

export function choice(run: Run, body: Prepare) {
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
  ensure(
    new Set(groupIds).size === groupIds.length &&
      groupIds.every((id) => candidate.groups.some((g) => g.id === id)),
    'STALE_GROUP',
  )
  ensure(
    candidate.groups.every((g) => !g.required || groupIds.includes(g.id)),
    'DEPENDENCY_REQUIRED',
  )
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
    input.team!.roles[body.role] = { ...body.assignment, required: role.required }
  }
  return input
}
export function comment(store: Store, run: Run, b: ReturnType<typeof lineComment.parse>) {
  ensure(
    run.team && view(run).allowedActions.includes('comment') && run.stateVersion === b.stateVersion,
    'STALE_RUN',
  )
  const r = run.team.roles[b.role]
  ensure(
    r?.patch && r.patchHash === b.patchHash && r.attemptId === b.attemptId && sha(r.patch) === b.patchHash,
    'STALE_PATCH',
  )
  ensure(!looksSecret(b.text) && run.team.comments.length < 64, 'COMMENT_REJECTED', 400)
  const path = approvedPath(b.path)
  let file = false,
    old = 0,
    next = 0,
    match = false,
    inHunk = false
  for (const line of r.patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false
      file = false
      continue
    }
    if (!inHunk && line.startsWith(b.side === 'old' ? '--- ' : '+++ ')) {
      file = line.slice(4).split('\t')[0].slice(2) === path
      continue
    }
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
    if (m) {
      old = Number(m[1])
      next = Number(m[2])
      inHunk = true
      continue
    }
    if (!file || !inHunk || ![' ', '-', '+'].includes(line[0])) continue
    if (line[0] !== '+') {
      if (b.side === 'old' && b.line === old) match = true
      old++
    }
    if (line[0] !== '-') {
      if (b.side === 'new' && b.line === next) match = true
      next++
    }
  }
  ensure(match, 'LINE_NOT_FOUND')
  run.team.comments.push({ ...b, id: randomUUID() })
  return store.updateTeam(run.id, { team: run.team, state: run.state, phase: 'line_comment' })
}

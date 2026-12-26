import type { Graph, AgentKind } from '../web/graph.js'
import { z } from 'zod'
import {validCostPlan,type CostPlan} from '../web/cost-policy.js'

export const version = '0.24.0'
export const host = '127.0.0.1'
// A separate PC-only preview can coexist with a working older daemon.
export const port = process.env.AC_HOME && process.env.AC_STUDIO_PREVIEW === '1' ? 8768 : 8765
export const id = z.uuid()
const path = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^[^\x00-\x1f\x7f-\x9f]+$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const selection = z
  .strictObject({
    dir: path,
    files: z.array(path).max(32),
    create: z.array(path).max(32).optional(),
    remove: z.array(path).max(32).optional(),
    moves: z
      .array(z.strictObject({ from: path, to: path }))
      .max(16)
      .optional(),
    tests: z.array(path).max(8),
    base: z.enum(['commit', 'current', 'selected']),
  })
  .refine(
    (x) =>
      x.files.length + (x.create?.length ?? 0) > 0 &&
      x.files.length + x.tests.length + (x.create?.length ?? 0) + (x.moves?.length ?? 0) <= 32,
  )
export const paidProfiles = {
  'openai-api': 'openai.responses.paid.v1',
  'anthropic-api': 'anthropic.messages.paid.v1',
  'gemini-api': 'gemini.generate.paid.v1',
  'xai-api': 'xai.responses.paid.v1',
} as const
export type PaidProvider = keyof typeof paidProfiles
export const paidProviders = Object.keys(paidProfiles) as PaidProvider[]
export const isPaid = (name: unknown): name is PaidProvider =>
  typeof name === 'string' && Object.hasOwn(paidProfiles, name)
export const paidByProfile = (profile: unknown) => paidProviders.find((p) => paidProfiles[p] === profile)
export const providerName = z.enum([
  ...paidProviders,
  'codex',
  'claude',
  'gemini',
  'ollama',
  'lmstudio',
  'isolated',
  'antigravity',
  'manual',
])
export const probeInput = z.strictObject({
  dir: path.optional(),
  provider: providerName.optional(),
  localOnly: z.boolean().optional(),
  skills: z.boolean().optional(),
})
const resourceNames = z.array(path).max(16)
export const routeFields = {
  provider: providerName.optional(),
  profile: z
    .string()
    .regex(/^[a-z0-9.-]{1,96}$/)
    .optional(),
  model: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .regex(/^[^\x00-\x1f\x7f-\x9f-][^\x00-\x1f\x7f-\x9f]*$/)
    .optional(),
  localOnly: z.boolean().optional(),
  skills: resourceNames.optional(),
  hooks: resourceNames.optional(),
  session: id.optional(),
  checkpoint: id.optional(),
  sourceTurn: id.optional(),
  questionId: id.optional(),
  planHash: digest.optional(),
}
export const roleId = z.enum(['plan', 'A', 'B', 'code', 'test', 'review', 'coverage'])
const localToolFields={
  localSteps: z.number().int().min(2).max(6).optional(),
  localCheck: z.literal(true).optional(),
  localDetail: z.literal(true).optional(),
}
export const assignment = z.strictObject({
  ...localToolFields,
  provider: z.enum(['codex', 'claude', 'gemini', 'ollama', 'lmstudio','isolated']),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  outputTokens: z.number().int().min(256).max(4096).optional(),
  model: routeFields.model,
  skills: routeFields.skills,
  hooks: routeFields.hooks,
  required: z.boolean().optional(),
})
// Paid assignments are admitted exclusively via the PC canvas planner. Preset
// roles and retry overrides keep their existing narrower validation.
export const canvasAssignment = assignment.extend({
  provider: z.enum([...assignment.shape.provider.options, ...paidProviders]),
})
export const teamInput = z.strictObject({
  roles: z.partialRecord(roleId, assignment.extend({
    readPaths: z.array(path).min(1).max(32).optional(),
    sendPaths: z.array(path).min(1).max(32).optional(),
    writePaths: z.array(path).min(1).max(32).optional(),
  })),
  minSuccess: z.number().int().min(1).max(2).optional(),
  maxCalls: z.number().int().min(1).max(40).optional(),
  timeoutSec: z.number().int().min(1).max(600).optional(),
  maxCostUsd: z.number().min(0).finite().optional(),
})
export type Role = z.infer<typeof canvasAssignment>
export type TeamInput = z.infer<typeof teamInput>
// Browser selections are UTF-16 offsets. The referenced text is resolved on
// the host, never supplied as replacement text by the client.
export const sourceRange = z.strictObject({
  start: z.number().int().min(0).max(8191),
  end: z.number().int().min(1).max(8192),
}).refine(r => r.end > r.start)
export const runInput = z
  .strictObject({
    ...selection.shape,
    ...routeFields,
    costPlan:z.custom<CostPlan>(validCostPlan).optional(),
    sourceRange: sourceRange.optional(),
    restorePoint: id.optional(),
    nativeCodex: z.literal(true).optional(),
    ...localToolFields,
    recipe: z.enum(['single', 'plan-and-code', 'fix-and-test', 'best-of-n', 'local-to-review']),
    team: teamInput.optional(),
    scope: z.enum(['proposal_only', 'applicable', 'read_only']),
    targets: z.array(z.string().trim().min(1).max(300)).max(128).optional(),
    goal: z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .regex(/^[^\x00-\x08\x0b-\x1f\x7f-\x9f]+$/),
    expectedHash: digest,
    allowSend: z.literal(true),
  })
  .refine(
    (x) =>
      selection.safeParse(
        Object.fromEntries(Object.keys(selection.shape).map((k) => [k, x[k as keyof typeof x]])),
      ).success &&
      !(x.session && x.checkpoint) &&
      (!x.restorePoint || (!!x.checkpoint && x.recipe==='single' && !x.session && !x.nativeCodex)) &&
      (!x.sourceRange || !!x.sourceTurn) &&
      (!x.localCheck || (!!x.localSteps && x.tests.length > 0)) &&
      (!x.localDetail || x.localCheck) &&
      (!x.localSteps || (x.recipe==='single' && !!x.model &&
        (x.provider==='ollama'||x.provider==='lmstudio') && !x.session && !x.nativeCodex)) &&
      (!x.nativeCodex ||
        (x.recipe === 'single' &&
          x.provider === 'codex' &&
          !!x.model &&
          !x.localOnly &&
          !x.checkpoint &&
          !x.sourceTurn &&
          !x.skills?.length &&
          !x.hooks?.length)) &&
      (!x.sourceTurn || !!x.session) &&
      (x.recipe === 'single'
        ? !x.team && x.scope !== 'read_only' && (x.scope === 'proposal_only' || x.tests.length > 0)
        : !!x.team &&
          !x.provider &&
          !x.profile &&
          !x.model &&
          !x.session &&
          !x.checkpoint &&
          !x.skills?.length &&
          !x.hooks?.length &&
          !x.questionId &&
          (x.recipe === 'local-to-review'
            ? x.scope === 'read_only' && !x.remove?.length && !x.moves?.length && !x.create?.length
            : x.scope !== 'read_only' && x.tests.length > 0)),
  )
const revision = z.number().int().positive()
export const hookDecision = z.strictObject({
  stateVersion: revision,
  fingerprint: digest,
  decision: z.enum(['allow_once', 'trust', 'disable', 'cancel']),
})
export const memoryInput = z.strictObject({
  revision,
  action: z.enum(['pin', 'forget', 'exclude', 'reset']),
  text: path.max(2048).optional(),
  item: id.optional(),
  hours: z.number().int().min(1).max(8760).optional(),
})
export const messageInput = z.strictObject({
  parentId: id,
  stateVersion: revision,
  reviseVersion: revision.optional(),
  goal: z.string().trim().min(1).max(8192),
  questionId: id.optional(),
  planHash: digest.optional(),
  allowSend: z.literal(true),
  next: z.boolean().optional(),
  sourceTurn: id.optional(),
  sourceRange: sourceRange.optional(),
})
export const cancel = z.strictObject({ stateVersion: revision })
export const decision = z.strictObject({
  stateVersion: revision,
  fingerprint: digest,
  acceptedChanges: digest.optional(),
  paidConsent: z.strictObject({ token: id, billing: z.literal(true), rights: z.literal(true) }).optional(),
  decision: z.enum(['allow_once', 'deny']),
})
export const exportInput = z.strictObject({
  stateVersion: revision,
  patchHash: digest,
  kind: z.enum(['patch', 'report', 'backup']),
  receiptId: id.optional(),
  backupHash: digest.optional(),
  destination: path,
})
export const prepareInput = cancel.extend({
  full: z.boolean().default(false),
  candidate: z
    .string()
    .regex(/^(?:C\+T|[A-Za-z][A-Za-z0-9_-]{0,39})$/)
    .optional(),
  groupIds: z.array(id).min(1).max(32).optional(),
  allGroups: z.boolean().optional(),
})
export const lineComment = cancel.extend({
  role: roleId,
  attemptId: id,
  patchHash: digest,
  path,
  side: z.enum(['old', 'new']),
  line: revision,
  text: path.max(2048),
})
// The remote protocol retains the role-only schema. A PC candidate note
// binds both the combined patch and the recipient's contributing attempt.
export const pcLineComment=lineComment.extend({
  candidate:z.strictObject({id:prepareInput.shape.candidate.unwrap(),attemptId:id,patchHash:digest}).optional(),
})
export const canvasLineComment=pcLineComment.extend({ role:z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/) })
export const resolveComment=cancel.extend({comment:id,resolved:z.boolean()})
export const retryInput = cancel.extend({
  role: roleId,
  memo: path.max(4096).optional(),
  assignment: assignment.optional(),
  answerId: id.optional(),
  planHash: digest.optional(),
})
export type Retry = z.infer<typeof retryInput>
export type Prepare = z.infer<typeof prepareInput>
export const approveInput = cancel.extend({
  generation: revision,
  reviewHash: digest,
  postTest: z.boolean(),
  acceptExisting: digest.optional(),
})
export const rejectInput = cancel.extend({ generation: z.number().int().min(0) })
export const undoInput = z.strictObject({ version: revision, groups: z.array(id).min(1).max(32).optional() })
export const recoverInput = z.strictObject({ version: revision, observation: digest })
export const cleanupInput = z.strictObject({ days: z.number().int().min(0).max(3650), previewHash: digest })
export type Approval = z.infer<typeof approveInput>
export type Review = {
  isolatedPcCheck?: 'pytest' | 'vitest'
  oursDiffersFromBase: boolean
  generation: number
  reviewHash: string
  expiresAt: string
  oursHash: string
  finalHash: string
  evidenceHash: string
  changed: string[]
  check: Check
  existing: string[]
  acceptExisting?: string
  sources: string[]
  policyHash: string
  selectionHash: string
  verdictHash?: string
}
export type ReceiptState =
  | 'preparing'
  | 'pending'
  | 'aborted_before_write'
  | 'applied'
  | 'failed_rolled_back'
  | 'partial'
  | 'undoing'
  | 'partially_undone'
  | 'undone'
  | 'recovered_with_changes'
export type FileProgress = {
  path: string
  direction: 'apply' | 'undo' | 'rollback'
  round: number
  startedAt: string
  attempts: number
  status: 'checking' | 'waiting' | 'committing' | 'confirmed' | 'stopped' | 'unchanged'
  retryDelayMs?: number
  durationMs?: number
  effectId?: string
  reason?: string
}
export type WriteStop = { reason: 'WRITE_STOP_REQUESTED' | 'NO_PROGRESS'; at: string }
export type ReceiptView = {
  id: string
  runId: string
  version: number
  state: ReceiptState
  createdAt: string
  approvalGeneration: number
  reviewHash: string
  groups: { id: string; paths: string[]; restored: boolean }[]
  selected: string[]
  direction: 'apply' | 'rollback' | 'undo'
  round: number
  completed: number
  total: number
  backupHash?: string
  backupExpiredAt?: string
  lastProgress: string
  postTest?: string
  postEvidence?: {
    location: 'isolated_copy'
    input: 'unchanged' | 'changed' | 'unconfirmed'
    reason?: string
    hash?: string
    at: string
  }
  problem?: string
  pendingPaths: string[]
  writeStop?: WriteStop
  changedPaths?: string[]
  uncertainPaths?: string[]
  attempts: number
  fileProgress?: FileProgress[]
  lastEffect?: { id: string; path: string; at: string; direction: FileProgress['direction']; round: number }
}
export type Selection = z.infer<typeof selection>
// The legacy submission schema intentionally cannot manufacture a canvas run.
type StandardInput = z.infer<typeof runInput>
export type RunInput = Omit<StandardInput, 'recipe'> & {
  recipe: StandardInput['recipe'] | 'canvas'
  /** Set only by the host for an invocation restricted to on-device inference. */
  localInference?: true
  graph?: Graph
  flowId?: string
  flowVersion?: number
  answers?: Record<string, string>
  rerun?: { parentId: string; from: string[]; intent?: 'compare'|'replace'; stateVersion?: number }
  automation?: {
    checkup?:boolean
    previousReport?:string
    botId?: string
    generation?: number
    itemId?: string
    id: string
    revision: number
    eventId: string
    source: string
    scheduledAt: string
  }
}
export type RunState =
  | 'queued'
  | 'running'
  | 'waiting_hook_approval'
  | 'waiting_handoff'
  | 'paused'
  | 'superseded'
  | 'waiting_selection'
  | 'reject_pending'
  | 'report_ready'
  | 'waiting_tool_approval'
  | 'cancelling'
  | 'cancelled'
  | 'stopped'
  | 'failed'
  | 'unknown'
  | 'proposal_ready'
  | 'preparing'
  | 'waiting_approval'
  | 'review_blocked'
  | 'applying'
  | 'applied'
  | 'rejected'
  | 'recovery_required'
  | 'undone'
  | 'partially_undone'
  | 'recovered_with_changes'
export const active: RunState[] = [
  'queued',
  'running',
  'paused',
  'waiting_hook_approval',
  'waiting_handoff',
  'waiting_tool_approval',
  'cancelling',
  'preparing',
]
export type Check = {
  redGreen?: { step: string; status: string; reason?: string; hash?: string }[]
  status: 'unverified' | 'failed' | 'passed'
  reason?: string
  base?: Case[]
  candidate?: Case[]
  fixed?: string[]
  regressions?: string[]
}
export type Case = { id: string; status: 'passed' | 'failed' | 'skipped'; cause?: string; equalityFailure?: true }
export type ToolTarget = { role: string; attemptId: string; scope: string }
export type ToolPlan = { cwd?: string[]; targets?: ToolTarget[] }
export type ToolRecipient = ToolTarget & { provider: string; model?: string; nodeRole?: string; target?: string }
export type CallPurpose = 'plan'|'code'|'test'|'review'|'synthesis'|'consult'
export type CallActivity = {
  purposes:Record<CallPurpose,number>
  attempts:number; retries:number; retryCalls:number; followups:number; unclassified:number
}
export type UsageTotal = {
  activity?:CallActivity
  sent:number; reserved:number; unsent:number; pending:number; unknown:number
  input_tokens?:number; output_tokens?:number; cached_input_tokens?:number; cache_write_tokens?:number
  cacheMissing:number
}
export type AgentRole = Role & {
  sharedRuleHash?:string
  attemptUsage?:UsageTotal
  roleUsage?:UsageTotal
  referenceDelivery?: { attempt: string; sources: { id: string; attempt: string; hash: string; bytes: number }[] }
  slotState?: 'yielded' | 'requeued'
  hostPlanHash?: string
  readPaths?: string[]
  sendPaths?: string[]
  memories?: { id: string; text: string; source: string; roles: string[]; expiresAt: string
    evidence?:{path:string;from:number;to:number;session?:string;sourceRun?:string;epoch?:number;fileHash:string;excerptHash:string} }[]
  context?: string
  signature?: string
  nodeRole?: AgentKind
  hooks?: string[]
  writePaths?: string[]
  target?: string
  inputHash?: string
  feedbackHash?: string
  id: string
  attemptId: string
  state: string
  identity?: string
  resourceHash?: string
  profile?: string
  version?: string | null
  summary?: string
  reason?: string
  question?: string
  questionId?: string
  questionExpiresAt?: string
  sessionId?: string
  patch?: string
  patchHash?: string
  verdict?: string
  findings?: unknown[]
  targetHash?: string
  cwd?: string
  workspace?: string
  files: string[]
  elapsedMs?: number
  usage?: unknown
  actualModel?: string
  startedAt?: string
  queueMs?: number
  sourceAttempt?: string
}
export type Candidate = {
  usageTotal?:UsageTotal
  authors?: {id:string;attemptId:string;patchHash:string}[]
  conflict?: { path: string; authors: string[] }
  id: string
  state: string
  patch: string
  patchHash: string
  check: Check
  groups: {
    id: string
    paths: string[]
    required: boolean
    reason?: string
    requires?: { id: string; reason: string }[]
  }[]
  reason?: string
  workspace?: string
  attemptId: string
  checkedAt?: string
}
export type Verdict = {
  reviewId: string
  roleId: string
  attemptId: string
  targetHash: string
  scope: string
  policyVersion: string
  verdict: string
  required: boolean
  findings: unknown[]
  summary: string
  evidenceRefs: string[]
  reason?: string
}
export type Team = {
  usageTotal?:UsageTotal
  instructionScopes?: (string[] | null)[]
  instructionVersion?: number
  instructionHash?: string
  human?: Record<string, { questionId: string; expiresAt: string; answer?: string }>
  roles: Record<string, AgentRole>
  candidates: Candidate[]
  selected?: string
  selectedGroups?: string[]
  comments: (z.infer<typeof canvasLineComment> & { id: string; stale?: boolean; resolvedAt?:string })[]
  corrections?: {parent:string; routes:{role:string;attempt:string;patchHash:string;source:string;reviewer?:string;reviewId?:string;
    candidate:string;candidateAttempt?:string;candidatePatchHash?:string;ref:string}[]}
  calls: number
  costLedger?: {
    policy:string
    limit:number
    reserved:number
    spent:number
    hold?:string
    entries:{
      role:string
      attempt:string
      kind:'role'|'consult'
      number:number
      state:'reserved'|'reported'|'unknown'|'unsent'
      at:string
      reservation:number
      actual?:number
      input?:number
      output?:number
    }[]
  }
  consultations?: number
  maxCalls: number
  proceed: boolean
  canProceed: boolean
  usage: { input: number; output: number; cached: number; unknown: number; cacheUnknown?: number }
  reviews: Verdict[]
  minSuccess: number
  planHash: string
  timeoutSec: number
  waitMs: number
  attempts: AgentRole[]
  winner?: string
  rounds?: Candidate[]
  selectionHash?: string
  reviewTarget?: string
  from?: string
  roleRetry?: string
}
export type TraceItem = { id: string; attemptId?: string; state: string; at: string; detail?: string; hash?: string }
export type HostPlan = {
  schema: 'host.plan/1'
  source: 'single'|'team'|'canvas'
  version: number
  fingerprint: string
  previous?: string
  revision?: { hash: string; recipients: string[] }
  request: string
  unresolved: string[]
  projectId: string
  projectVersion?: number
  base: { kind: string; hash: string }
  scopes: { id: string; read: string[]; write: string[]; send: string[] }[]
  targets: string[] | 'unspecified'
  expected: { assertion: string; value: string }[] | 'unspecified'
  check: { runner: string; tests: string[]; format: string; commandHash?: string } | 'unspecified'
}
export type Run = {
  lastActivityAt?: string
  instructionVersion?: number
  submissionSequence?: number
  supersededBy?: string
  replacesActive?: boolean
  manualSelection?: { candidate: string; attempt: string; canDraft: boolean; requested?: true }
  hostPlans?: HostPlan[]
  steering?: { key: string; hash: string; at: string; status: 'sending' | 'accepted' | 'unknown' }[]
  graphHash?: string
  snapshotHash?: string
  trace?: TraceItem[]
  rejection?: {
    id: string
    deadline: string
    generation: number
    prior: 'waiting_approval' | 'review_blocked'
    status: 'pending' | 'withdrawn' | 'confirmed'
  }
  team?: Team
  id: string
  requestKey: string
  attemptId: string
  submissionId: string
  createdAt: string
  input: RunInput
  state: RunState
  stateVersion: number
  latestCursor: number
  phase: string
  check: Check
  sessionId?: string
  hostSessionId?: string
  sessionState?: 'open' | 'closed' | 'archived' | 'deleted'
  parentId?: string
  turn?: number
  checkpointId?: string
  failurePhase?: string
  questionId?: string
  questionExpiresAt?: string
  route?: {
    provider: string
    profile: string
    version: string | null
    auth: string
    model?: string
    localOnly: boolean
    identity: string
    mode: string
  }
  delivery?: 'queued' | 'dispatching' | 'accepted' | 'completed' | 'unknown' | 'cancelled' | 'blocked'
  costLedger?: Team['costLedger']
  actualModel?: string
  editLease?: {
    status: 'requested' | 'editing' | 'collected'
    epoch: number
    initialHash?: string
    collectedHash?: string
  }
  hookRequest?: { id: string; fingerprint: string; expiresAt: string; outcome?: string }
  hookEvents?: { id: string; nodeId?: string; attemptId?: string; at: string; status: string; durationMs: number }[]
  paused?: boolean
  workspace?: {
    branch: string | null
    head: string | null
    bytes: number
    prepareMs: number
    cacheBytes?: number
    privateWorktree?: { preparationMs: number; mirrorBytes: number; checkoutBytes: number }
    cache?: string
  }
  contextHash?: string
  summary?: string
  question?: string
  usage?: unknown
  plan?: string[]
  original?: 'unchanged' | 'changed' | 'unavailable'
  patchHash?: string
  candidateHash?: string
  changed?: string[]
  tool?: {
    id: string
    fingerprint: string
    expiresAt: string
    command: string[]
    outcome?: string
    recipients?: ToolRecipient[]
    cwd?: string[]
    argsHash?: string
    policyVersion?: string
    permission?: string
    binding?: string
    stage?: 'candidate' | 'final' | 'review'
    reviewPatch?: string
    localDraft?: {role:string;detail:boolean;commands?:string[]}
    sensitive?: boolean
  }
  generation?: number
  review?: Review
  receiptId?: string
  receiptState?: ReceiptState
  backupExpiredAt?: string
  decisionHash?: string
  postTest?: string
  collected?: boolean
  repository?: string
  watchedChanges?: boolean
  changedAfterApply?: { at: string; paths: string[] }
  reason?: string
}
export type Event = {
  globalId: number
  runId: string
  attemptId: string
  roleUpdates?: { role: string; attemptId: string; state: string }[]
  seq: number
  at: string
  phase: string
  state: RunState
  stateVersion: number
}
export function handoffPaths(i:RunInput) {
  const name=(p:string)=>p.replaceAll('\\','/')
  const removed=new Set((i.remove ?? []).map(name))
  const moves=new Map((i.moves ?? []).map(m=>[name(m.from),name(m.to)] as const))
  return [
    ...i.files.map(name).filter(path=>!removed.has(path)).map(path=>moves.get(path)??path),
    ...(i.create??[]).map(name),
  ]
}
// A model response becomes a reusable candidate only after its patch and both
// trees have been committed. Never interrupt a writer or an active editor.
export function canReviseTurn(r: Run) {
  return !!r.hostSessionId && !r.team && !!r.route && r.route.provider !== 'manual' &&
    !isPaid(r.route.provider) && !r.input.automation && !r.questionId &&
    r.delivery === 'completed' && !!r.patchHash && !!r.candidateHash && !r.receiptId &&
    !r.paused && !r.collected && !r.supersededBy &&
    (!r.editLease || r.editLease.status === 'collected') &&
    !r.steering?.some(item=>item.status!=='accepted') &&
    (r.state === 'running' || r.state === 'preparing' ||
      (r.state === 'waiting_tool_approval' && !!r.tool && !r.tool.localDraft && r.tool.stage !== 'review'))
}
export function toolAccess(r:Run,client:'pc'|'cli'|'mobile'){
  const t=r.tool
  const reason=!t||r.state!=='waiting_tool_approval'||t.outcome?'closed':
    r.paused?'paused':!(Date.parse(t.expiresAt)>Date.now())?'expired':
    client!=='pc'&&t.command[0]==='paid.node'?'paid_pc':
    client==='mobile'&&t.sensitive?'sensitive_pc':undefined
  return {allow:!reason,deny:!reason||reason==='paid_pc'||reason==='sensitive_pc',reason}
}
export function view(r: Run) {
  const allowedActions = ['watch']
  // A manual selection reopens only the chosen candidate's check/review.
  // Replanning it requires a new draft, never a replay of the old schedule.
  if (r.team && r.manualSelection?.canDraft && !r.input.automation && !r.input.localInference &&
      !r.receiptId && !r.collected && !r.paused &&
      !Object.values(r.team.roles).some(role=>['running','question'].includes(role.state)) &&
      r.team.candidates.some(c=>c.id===r.manualSelection?.candidate && c.attemptId===r.manualSelection?.attempt)) {
    if (!r.manualSelection.requested &&
        (r.state==='preparing' || (r.state==='running' && r.phase.startsWith('checking_')) ||
         (r.state==='waiting_tool_approval' && r.tool && !r.tool.localDraft &&
          (r.tool.stage==='candidate'||r.tool.stage==='final')))) allowedActions.push('selection-replan')
    if (r.state==='cancelled' && r.manualSelection.requested) allowedActions.push('selection-draft')
  }
  if (canReviseTurn(r)) allowedActions.push('revise_turn')
  if (active.includes(r.state) && r.state !== 'cancelling') allowedActions.push('cancel')
  if (r.team) {
    allowedActions.push('context', 'hooks')
    if (r.team.canProceed && ['running', 'waiting_tool_approval'].includes(r.state))
      allowedActions.push('proceed')
    if (r.state === 'waiting_selection') allowedActions.push('prepare')
    if (
      [
        'waiting_selection',
        'waiting_approval',
        'review_blocked',
        'proposal_ready',
        'report_ready',
        'stopped',
        'failed',
      ].includes(r.state) &&
      !r.receiptId &&
      r.input.recipe !== 'canvas' && !r.collected &&
      (!r.team.instructionHash||(!r.input.localInference&&!r.input.automation))
    )
      allowedActions.push('retry','comment')
    if(r.input.recipe==='canvas'&&!r.input.localInference&&!r.input.automation&&!r.receiptId&&!r.collected&&
       ['waiting_selection','waiting_approval','review_blocked','proposal_ready','stopped','failed'].includes(r.state))
      allowedActions.push('canvas_comment')
  }
  if (r.state === 'reject_pending' && r.rejection && Date.parse(r.rejection.deadline) > Date.now())
    allowedActions.push('withdraw')
  if (r.hostSessionId) allowedActions.push('context', 'hooks')
  if (r.state === 'waiting_hook_approval') allowedActions.push('hook_decision')
  if (r.state === 'waiting_handoff') allowedActions.push('handoff')
  if (
    r.state === 'running' &&
    r.hostSessionId &&
    !r.team &&
    !r.editLease &&
    !r.paused &&
    r.route &&
    !r.input.localOnly &&
    r.route.provider !== 'manual' &&
    !isPaid(r.route.provider) &&
    ['dispatching', 'accepted'].includes(r.delivery ?? '') &&
    !r.input.localInference && !r.input.automation &&
    handoffPaths(r.input).length>0
  )
    allowedActions.push('takeover')
  if (r.state === 'paused' || r.paused) allowedActions.push('resume')
  if (r.patchHash) allowedActions.push('diff', 'checks')
  if (toolAccess(r,'pc').deny) allowedActions.push('decide')
  if (r.patchHash && !active.includes(r.state)) allowedActions.push('export')
  if (r.input.scope === 'applicable') {
    if (['waiting_approval', 'review_blocked'].includes(r.state)) allowedActions.push('prepare', 'reject')
    if (r.state === 'waiting_approval' && r.review && Date.parse(r.review.expiresAt) > Date.now())
      allowedActions.push('approve')
    if (r.receiptId) allowedActions.push('receipt')
    if (!r.backupExpiredAt && ['applied', 'partially_undone'].includes(r.state)) allowedActions.push('undo')
    if (r.state === 'recovery_required') allowedActions.push('recover')
  }
  return { ...r, allowedActions, blockedReasons: [r.reason, r.check.reason].filter(Boolean) }
}

export class Problem extends Error {
  readonly status: number
  constructor(status: number, code: string) {
    super(code)
    this.status = status
  }
}
export function clean(s: string) {
  return s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
}
export function looksSecret(s: string) {
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|xai-|AIza)[a-zA-Z0-9_-]{16,}|(?:api[_-]?key|password|access[_-]?token|secret)\s*[:=]\s*["']?[a-zA-Z0-9_./+=-]{8,}|Bearer\s+[a-zA-Z0-9_.-]{16,}/i.test(
    s,
  )
}

import type { Graph, AgentKind } from '../web/graph.js'
import { z } from 'zod'

export const version = '0.10.0'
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
export const providerName = z.enum([
  'openai-api',
  'codex',
  'claude',
  'gemini',
  'ollama',
  'lmstudio',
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
  questionId: id.optional(),
  planHash: digest.optional(),
}
export const roleId = z.enum(['plan', 'A', 'B', 'code', 'test', 'review', 'coverage'])
export const assignment = z.strictObject({
  provider: z.enum(['codex', 'claude', 'gemini', 'ollama', 'lmstudio']),
  model: routeFields.model,
  skills: routeFields.skills,
  required: z.boolean().optional(),
})
export const teamInput = z.strictObject({
  roles: z.partialRecord(roleId, assignment),
  minSuccess: z.number().int().min(1).max(2).optional(),
  maxCalls: z.number().int().min(1).max(40).optional(),
  timeoutSec: z.number().int().min(1).max(600).optional(),
  maxCostUsd: z.number().min(0).finite().optional(),
})
export type Role = z.infer<typeof assignment>
export type TeamInput = z.infer<typeof teamInput>
export const runInput = z
  .strictObject({
    ...selection.shape,
    ...routeFields,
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
  goal: z.string().trim().min(1).max(8192),
  questionId: id.optional(),
  planHash: digest.optional(),
  allowSend: z.literal(true),
  next: z.boolean().optional(),
})
export const cancel = z.strictObject({ stateVersion: revision })
export const decision = z.strictObject({
  stateVersion: revision,
  fingerprint: digest,
  acceptedChanges: digest.optional(),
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
  attempts: number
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
  rerun?: { parentId: string; from: string[] }
  automation?: {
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
export type Case = { id: string; status: 'passed' | 'failed' | 'skipped'; cause?: string }
export type AgentRole = Role & {
  memories?: { id: string; text: string; source: string; roles: string[]; expiresAt: string }[]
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
  conflict?: { path: string; authors: string[] }
  id: string
  state: string
  patch: string
  patchHash: string
  check: Check
  groups: { id: string; paths: string[]; required: boolean }[]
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
  roles: Record<string, AgentRole>
  candidates: Candidate[]
  selected?: string
  selectedGroups?: string[]
  comments: (z.infer<typeof lineComment> & { id: string; stale?: boolean })[]
  calls: number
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
export type TraceItem = { id: string; state: string; at: string; detail?: string; hash?: string }
export type Run = {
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
  parentId?: string
  turn?: number
  checkpointId?: string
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
  actualModel?: string
  editLease?: {
    status: 'requested' | 'editing' | 'collected'
    epoch: number
    initialHash?: string
    collectedHash?: string
  }
  hookRequest?: { id: string; fingerprint: string; expiresAt: string; outcome?: string }
  hookEvents?: { id: string; nodeId?: string; at: string; status: string; durationMs: number }[]
  paused?: boolean
  workspace?: {
    branch: string | null
    head: string | null
    bytes: number
    prepareMs: number
    cacheBytes?: number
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
    binding?: string
    stage?: 'candidate' | 'final' | 'review'
    reviewPatch?: string
    sensitive?: boolean
  }
  generation?: number
  review?: Review
  receiptId?: string
  receiptState?: ReceiptState
  decisionHash?: string
  postTest?: string
  collected?: boolean
  repository?: string
  watchedChanges?: boolean
  reason?: string
}
export type Event = {
  globalId: number
  runId: string
  attemptId: string
  seq: number
  at: string
  phase: string
  state: RunState
  stateVersion: number
}
export function view(r: Run) {
  const allowedActions = ['watch']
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
      r.input.recipe !== 'canvas'
    )
      allowedActions.push('retry', 'comment')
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
    !['manual', 'openai-api'].includes(r.route.provider) &&
    ['dispatching', 'accepted'].includes(r.delivery ?? '') &&
    !(r.input.create?.length || r.input.moves?.length || r.input.remove?.length)
  )
    allowedActions.push('takeover')
  if (r.state === 'paused' || r.paused) allowedActions.push('resume')
  if (r.patchHash) allowedActions.push('diff', 'checks')
  if (r.state === 'waiting_tool_approval') allowedActions.push('decide')
  if (r.patchHash && !active.includes(r.state)) allowedActions.push('export')
  if (r.input.scope === 'applicable') {
    if (['waiting_approval', 'review_blocked'].includes(r.state)) allowedActions.push('prepare', 'reject')
    if (r.state === 'waiting_approval' && r.review && Date.parse(r.review.expiresAt) > Date.now())
      allowedActions.push('approve')
    if (r.receiptId) allowedActions.push('receipt')
    if (['applied', 'partially_undone'].includes(r.state)) allowedActions.push('undo')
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
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_)[a-zA-Z0-9_-]{16,}|(?:api[_-]?key|password|access[_-]?token|secret)\s*[:=]\s*["']?[a-zA-Z0-9_./+=-]{8,}|Bearer\s+[a-zA-Z0-9_.-]{16,}/i.test(
    s,
  )
}

import { resourceProof, roleProof } from './run-evidence.ts'
import { randomUUID } from 'node:crypto'
import { join, relative } from 'node:path'
import {
  active,
  Problem,
  looksSecret,
  runInput,
  type memoryInput,
  type messageInput,
  type Run,
  type RunInput,
} from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import { recipient, resolveRoute } from './providers.ts'
import { resolveResources } from './resources.ts'
import { collectSelection, approvedPath, type TextFile } from './workspace.ts'
import type { Store } from './store.ts'
import type { Trees } from './review.ts'

type Pin = { id: string; text: string; source: string; expiresAt?: string }
type Session = {
  id: string
  head: string
  revision: number
  epoch: number
  pins: Pin[]
  excluded: string[]
  paused?: boolean
  revokedAt?: string
}
type Lineage = { session: string; epoch: number; pins: string[]; expiresAt?: string }[]
type Message = ReturnType<typeof messageInput.parse>
type Resources = Awaited<ReturnType<typeof resolveResources>>
type Route = NonNullable<Run['route']>
type Context = {
  route: Route
  source?: string
  checkpoint?: string
  session?: string
  revision?: number
  parentVersion?: number
  files: { path: string; bytes: number; hash: string }[]
  testOnly: string[]
  references: string[]
  pinIds: string[]
  lineage: Lineage
  resourceHash: string
  skills: { name: string; id: string; source: string; fingerprint: string }[]
  hooks: { name: string; id: string; source: string; fingerprint: string }[]
  instructionHash: string
  bytes: number
  limit: number
  planHash: string
  mode: string
  grantKey: string
  grantEpoch: number
}
type Grant = { epoch: number; trusted: boolean }
const fail = (reason: string): never => {
  throw new Problem(409, reason)
}
const expired = (at?: string) => !!at && Date.parse(at) <= Date.now()
const normalized = (files: string[]) => files.map(approvedPath)
const complex = (i: RunInput) => !!(i.moves?.length || i.create?.length || i.remove?.length)
const requiresReset = (s: Session, context: Context) => {
  const source = context.lineage.find((x) => x.session === s.id)
  return !source || source.epoch !== s.epoch || expired(source.expiresAt)
}
function remaining(input: RunInput, s: Session, c: Context): RunInput {
  const excluded = new Set(s.excluded)
  const skills = c.skills.filter((x) => !excluded.has(x.id) && !excluded.has(x.name)).map((x) => x.id)
  const files = input.files.filter((path) => !excluded.has(approvedPath(path)))
  if (complex(input) || !files.length) fail('NEW_SELECTION_REQUIRED')
  return { ...input, skills, files, questionId: undefined }
}
const routeOf = (input: RunInput) => [recipient(input), input.model, !!input.localOnly]
function sameScope(a: RunInput, b: RunInput) {
  const scope = (i: RunInput) => [
    i.dir,
    i.files,
    i.tests,
    i.base,
    i.create,
    i.remove,
    i.moves,
    i.scope,
    i.targets,
    i.skills,
    i.hooks,
    ...routeOf(i),
  ]
  return hashBody(scope(a)) === hashBody(scope(b))
}
export function selectionFor(input: RunInput) {
  return { ...input, files: [...input.files, ...input.tests] }
}
export function resourceSelection(input: RunInput, store?: Store) {
  return resolveResources(input.dir, recipient(input), input.skills ?? [], input.hooks ?? [], store)
}
export function useCandidate(files: TextFile[], parent: Run | undefined, store: Store, input: RunInput) {
  if (
    !parent ||
    !parent.patchHash ||
    (!input.checkpoint &&
      ['applied', 'undone', 'rejected', 'cancelled', 'partially_undone', 'recovered_with_changes'].includes(
        parent.state,
      ))
  )
    return files
  if (complex(parent.input) || complex(input)) fail('CHECKPOINT_FILE_SET_CHANGED')
  if (!input.checkpoint && parent.input.expectedHash !== input.expectedHash) fail('CHECKPOINT_BASE_CHANGED')
  if (files.some((f) => !normalized(parent.input.files).includes(f.path))) fail('CHECKPOINT_FILE_SET_CHANGED')
  const trees = store.read<Trees>('trees', parent.id)
  return files.map(
    (f) => trees.candidate.find((x) => x.path === f.path) ?? fail('CHECKPOINT_FILE_SET_CHANGED'),
  )
}
export class Sessions {
  store: Store
  constructor(store: Store) {
    this.store = store
  }
  get(id: string) {
    return this.store.find<Session>('session', id) ?? fail('SESSION_NOT_FOUND')
  }
  context(run: Run) {
    return this.store.read<Context>('context', run.id)
  }
  grant(c: Context) {
    return this.store.find<Grant>('trust', c.grantKey) ?? { epoch: 0, trusted: false }
  }
  trust(c: Context, trusted: boolean) {
    const { epoch } = this.grant(c)
    if (trusted && epoch !== c.grantEpoch) fail('HOOK_REVOKED')
    this.store.save('trust', c.grantKey, { epoch: epoch + (trusted ? 0 : 1), trusted })
  }
  checkLineage(lineage: Lineage) {
    for (const source of lineage) {
      const s = this.get(source.session)
      if (
        s.epoch !== source.epoch ||
        expired(source.expiresAt) ||
        source.pins.some((id) => !s.pins.some((p) => p.id === id && !expired(p.expiresAt)))
      )
        fail('CONTEXT_REVOKED')
    }
  }
  memory(id: string, body: ReturnType<typeof memoryInput.parse>) {
    const s = this.get(id)
    if (s.revision !== body.revision) fail('STALE_SESSION')
    if (body.text && looksSecret(body.text)) throw new Problem(400, 'SECRET_DETECTED')
    if (body.action === 'pin') {
      if (!body.text?.trim() || s.pins.length >= 32) fail('INVALID_PIN')
      s.pins.push({
        id: randomUUID(),
        text: body.text!,
        source: s.head,
        expiresAt: body.hours ? new Date(Date.now() + 3600000 * body.hours).toISOString() : undefined,
      })
    } else {
      if (body.action === 'forget') {
        if (!s.pins.some((p) => p.id === body.item)) fail('PIN_NOT_FOUND')
        s.pins = s.pins.filter((p) => p.id !== body.item)
      } else if (body.action === 'exclude') {
        const current = this.context(this.store.get(s.head))
        if (
          !body.text ||
          ![
            ...current.files.map((f) => f.path),
            ...current.skills.flatMap((x) => [x.id, x.name]),
            ...current.references,
            'history',
          ].includes(body.text)
        )
          fail('SOURCE_NOT_FOUND')
        s.excluded = [...new Set([...s.excluded, body.text!])]
      } else {
        s.excluded = [...new Set([...s.excluded, 'history'])]
        s.pins = []
      }
      s.epoch++
      s.revokedAt = new Date().toISOString()
    }
    s.revision++
    this.store.save('session', s.id, s)
    return { id: s.head }
  }
  describe(id: string) {
    const s = this.get(id)
    const runs = this.store
      .list()
      .filter((r) => r.hostSessionId === id)
      .reverse()
    return {
      ...s,
      pins: s.pins.map((p) => ({ ...p, expired: expired(p.expiresAt) })),
      turns: runs.map((r) => ({
        runId: r.id,
        submissionId: r.submissionId,
        sequence: r.turn,
        state: r.state,
        delivery: r.delivery,
        providerSessionId: r.sessionId,
        questionId: r.questionId,
        checkpoint: r.checkpointId,
        goalHash: sha(r.input.goal),
        parent: r.parentId,
        recipient: r.route,
      })),
    }
  }
  describeRun(run: Run) {
    const root = join(this.store.dir, 'attempts', run.attemptId)
    const context = this.store.find<Context>('context', run.id)
    const team = run.team
    const selected = team?.candidates.find((c) => c.id === team.selected)
    const proofs = team ? roleProof(this.store, run.id) : {}
    const roles =
      team &&
      Object.fromEntries(
        Object.values(team.roles).map((r) => [
          r.id,
          {
            attemptId: r.attemptId,
            sourceAttempt: r.sourceAttempt,
            state: r.state,
            reason: r.reason,
            provider: r.provider,
            profile: r.profile,
            version: r.version,
            model: r.model,
            actualModel: r.actualModel,
            providerSessionId: r.sessionId,
            providerDirectory: r.cwd,
            workspace: r.workspace,
            files: r.files,
            readOnly:
              (r.nodeRole ?? r.id) === 'test'
                ? normalized(run.input.files)
                : ['code', 'A', 'B'].includes(r.nodeRole ?? r.id)
                  ? normalized(run.input.tests)
                  : r.files,
            resourceHash: r.resourceHash,
            skills: r.skills ?? [],
            resources: Object.hasOwn(proofs, r.id) ? proofs[r.id] : undefined,
            delivery: r.sourceAttempt
              ? 'reused'
              : r.state === 'completed' || r.state === 'question'
                ? 'completed'
                : r.sessionId
                  ? 'accepted'
                  : 'unconfirmed',
            skillInvocations: null,
            usage: r.usage ?? null,
            question: r.question
              ? { id: r.questionId, text: r.question, expiresAt: r.questionExpiresAt }
              : undefined,
          },
        ]),
      )
    return {
      runId: run.id,
      sessionId: run.hostSessionId,
      providerSessionId: run.sessionId,
      submissionId: run.submissionId,
      parent: run.parentId,
      turn: run.turn,
      checkpoint: run.checkpointId,
      lastSeq: run.latestCursor,
      base: run.input.expectedHash,
      workspace: {
        original: run.input.dir,
        editLease: run.editLease,
        handoff: run.state === 'waiting_handoff' ? join(root, 'handoff') : undefined,
        attempt: root,
        candidate: team ? selected?.workspace : join(root, 'b'),
        provider: team ? undefined : join(root, 'provider'),
        slots: team ? [] : ['check-base', 'check-candidate'].map((p) => join(root, p)),
        protected: run.collected
          ? 'collected'
          : active.includes(run.state)
            ? 'in_progress'
            : (run.receiptState ?? run.state),
        ...run.workspace,
      },
      context,
      team: team && {
        recipe: run.input.recipe,
        scope: run.input.scope,
        localOnly: !!run.input.localOnly,
        planHash: team.planHash,
        selectionHash: team.selectionHash,
        reviewTarget: team.reviewTarget,
        selected: team.selected,
        selectedGroups: team.selectedGroups,
        roles,
        candidates: team.candidates.map(({ id, attemptId, workspace, patchHash, state }) => ({
          id,
          attemptId,
          workspace,
          patchHash,
          state,
        })),
      },
      delivery: run.delivery,
      actualModel: run.actualModel,
      internalContext: 'unobserved',
      usage: team?.usage ?? run.usage ?? null,
      unresolved: run.question
        ? { id: run.questionId, question: run.question, expiresAt: run.questionExpiresAt }
        : undefined,
      skills: context?.skills.map((s) => ({ ...s, delivery: run.delivery, invocations: null })),
      hookEvents: run.hookEvents ?? [],
      memory: run.hostSessionId ? this.describe(run.hostSessionId) : undefined,
      paused: !!run.paused,
    }
  }
  parent(input: RunInput) {
    if (input.session && input.checkpoint) throw new Problem(400, 'SESSION_CHECKPOINT_CONFLICT')
    if (input.questionId && !input.session) fail('STALE_QUESTION')
    if (input.checkpoint) return this.store.get(input.checkpoint)
    if (input.session) return this.store.get(this.get(input.session).head)
  }
  message(id: string, body: Message) {
    const s = this.get(id),
      r = this.store.get(s.head)
    if (s.head !== body.parentId || r.stateVersion !== body.stateVersion) fail('STALE_TURN')
    if (looksSecret(body.goal)) throw new Problem(400, 'SECRET_DETECTED')
    const { localInference, ...previousInput } = r.input
    const input: RunInput = runInput.parse({
      ...previousInput,
      session: id,
      checkpoint: undefined,
      goal: body.goal,
      questionId: body.questionId,
      planHash: body.planHash,
    })
    if (localInference) input.localInference = true
    if (['applied', 'undone', 'partially_undone', 'recovered_with_changes'].includes(r.state)) {
      if (complex(input)) fail('NEW_SELECTION_REQUIRED')
      input.base = 'current'
    }
    const previous = this.context(r)
    if (requiresReset(s, previous)) {
      if (body.questionId) fail('STALE_QUESTION')
      return remaining(input, s, previous)
    }
    return input
  }
  needsRefresh(input: RunInput, parent: Run) {
    return !!input.session && requiresReset(this.get(input.session), this.context(parent))
  }
  async plan(input: RunInput, simulation = false) {
    const parent = this.parent(input),
      session = input.session ? this.get(input.session) : undefined
    if (parent?.input.localInference) input.localInference = true
    const provider = recipient(input)
    const previous = parent?.hostSessionId ? this.context(parent) : undefined
    const reset = !!(previous && session && requiresReset(session, previous))
    if (parent) {
      if (parent.delivery === 'unknown') fail('DELIVERY_UNCONFIRMED')
      if (
        !parent.hostSessionId ||
        parent.input.dir !== input.dir ||
        parent.collected ||
        (parent.input.localOnly && !input.localOnly)
      )
        fail('CONTEXT_SCOPE_CHANGED')
      if (
        active.includes(parent.state) ||
        ['applying', 'recovery_required', 'unknown', 'reject_pending'].includes(parent.state)
      )
        fail('TURN_BUSY')
      if (input.session) {
        if (session?.paused) fail('SESSION_PAUSED')
        const original = reset ? remaining(parent.input, session!, previous!) : parent.input
        if (
          !sameScope(
            {
              ...original,
              base: ['applied', 'undone', 'partially_undone', 'recovered_with_changes'].includes(parent.state)
                ? 'current'
                : parent.input.base,
            },
            input,
          )
        )
          fail('SESSION_SCOPE_CHANGED')
        if (
          reset
            ? input.questionId
            : input.questionId !== parent.questionId || expired(parent.questionExpiresAt)
        )
          fail('STALE_QUESTION')
      } else if (!parent.checkpointId || !parent.patchHash) fail('CHECKPOINT_UNAVAILABLE')
    }
    if (previous && !reset) this.checkLineage(previous.lineage)
    if (parent && input.checkpoint) {
      if (input.base !== parent.input.base) fail('CHECKPOINT_BASE_CHANGED')
      const source = await collectSelection(selectionFor(parent.input))
      if (parent.input.expectedHash !== source.preview.baseHash) fail('CHECKPOINT_BASE_CHANGED')
    }
    if (session?.excluded.some((x) => [...normalized(input.files), ...(input.skills ?? [])].includes(x)))
      fail('CONTEXT_REVOKED')
    const { preview, files } = await collectSelection(selectionFor(input))
    if (relative(preview.root, input.dir) || preview.baseHash !== input.expectedHash) fail('BASE_CHANGED')
    const chosen = normalized(input.files)
    const sent = useCandidate(
      files.filter((f) => chosen.includes(f.path)),
      reset ? undefined : parent,
      this.store,
      input,
    )
    if (sent.length !== chosen.length || sent.some((x) => looksSecret(x.content))) fail('UNSAFE_INPUT')
    const resources = await resourceSelection(input, this.store)
    if (
      resources.skills.some(
        (s) =>
          s.models.length &&
          !s.models.includes('inherit') &&
          (!input.model || !s.models.includes(input.model)),
      )
    )
      fail('SKILL_MODEL_MISMATCH')
    if (resources.skills.some((x) => session?.excluded.includes(x.id) || session?.excluded.includes(x.name)))
      fail('CONTEXT_REVOKED')
    if (previous && !reset) {
      if (session && previous.resourceHash !== resources.fingerprint) fail('RESOURCE_CHANGED')
      if (!session && (previous.skills.length || previous.hooks.length)) {
        const latest = await resourceSelection(parent!.input, this.store)
        if (previous.resourceHash !== latest.fingerprint) fail('RESOURCE_CHANGED')
      }
    }
    const pins = session?.pins.filter((p) => !expired(p.expiresAt)) ?? []
    const history: { runId: string; goal: string; summary?: string; question?: string }[] = []
    if (parent && session && !reset) {
      let ref: Run | undefined = parent
      for (let i = 0; i < 4 && ref && ref.hostSessionId === session.id; i++) {
        history.unshift({ runId: ref.id, goal: ref.input.goal, summary: ref.summary, question: ref.question })
        if (this.context(ref).mode === 'sanitized') break
        ref = ref.parentId ? this.store.get(ref.parentId) : undefined
      }
    }
    const instruction = [
      resources.instructions,
      pins.length ? 'Pinned rules: ' + JSON.stringify(pins.map((p) => p.text)) : '',
      history.length
        ? 'Previous turns (context only): ' +
          JSON.stringify(history.map(({ goal, summary, question }) => ({ goal, summary, question })))
        : '',
      history.length || pins.length || resources.skills.length
        ? 'Current request: ' + input.goal
        : input.goal,
    ]
      .filter(Boolean)
      .join('\n\n')
    const bytes = Buffer.byteLength(
      JSON.stringify({
        instruction,
        files: sent,
        create: input.create,
        remove: input.remove,
        moves: input.moves,
      }),
    )
    const limit = 248 * 1024
    if (bytes > limit) fail('CONTEXT_LIMIT')
    if (looksSecret(instruction)) throw new Problem(400, 'SECRET_DETECTED')
    const { profile, route } = await resolveRoute(input, simulation)
    if (session && parent?.route?.identity !== route.identity) fail('SESSION_PROFILE_CHANGED')
    const grantKey = hashBody([
      this.store.profileId,
      preview.root,
      route.identity,
      route.localOnly,
      process.execPath,
      process.version,
      resources.hooks.map((h) => h.fingerprint),
    ])
    const grantEpoch = this.store.find<Grant>('trust', grantKey)?.epoch ?? 0
    const lineage = reset ? [] : (previous?.lineage ?? [])
    const data = {
      route,
      source: parent?.id,
      checkpoint: input.checkpoint,
      session: session?.id,
      revision: session?.revision,
      parentVersion: parent?.stateVersion,
      files: sent.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content), hash: sha(f.content) })),
      testOnly: normalized(input.tests),
      references: history.map((h) => h.runId),
      pinIds: pins.map((p) => p.id),
      lineage,
      resourceHash: resources.fingerprint,
      skills: resourceProof(resources).skills,
      hooks: resourceProof(resources).hooks,
      instructionHash: sha(instruction),
      bytes,
      limit,
      grantKey,
      grantEpoch,
      mode: reset
        ? 'sanitized'
        : input.checkpoint
          ? 'fork_selected_files'
          : input.session
            ? 'host_continuation'
            : provider === 'manual'
              ? 'manual_handoff'
              : 'new',
    }
    const planHash = hashBody([data, { ...input, planHash: undefined }])
    if (input.planHash && input.planHash !== planHash) fail('PLAN_CHANGED')
    const context: Context = { ...data, planHash }
    return { profile, preview, context, instruction, sent, resources, session, provider }
  }
  create(key: string, input: RunInput, plan: Awaited<ReturnType<Sessions['plan']>>) {
    const { context } = plan
    const parent = this.parent(input)
    if (parent?.id !== context.source || parent?.stateVersion !== context.parentVersion) fail('STALE_TURN')
    const s: Session = input.session
      ? this.get(input.session)
      : { id: randomUUID(), head: '', revision: 1, epoch: 0, pins: [], excluded: [] }
    if (input.session && (s.revision !== context.revision || s.paused)) fail('STALE_SESSION')
    this.checkLineage(context.lineage)
    if (context.pinIds.some((id) => !s.pins.some((p) => p.id === id && !expired(p.expiresAt))))
      fail('CONTEXT_REVOKED')
    if (parent && input.session && ['waiting_approval', 'review_blocked'].includes(parent.state)) {
      this.store.revise(parent.id, {
        state: 'superseded',
        phase: 'superseded',
        review: undefined,
        decisionHash: undefined,
      })
    }
    const line = {
      session: s.id,
      epoch: s.epoch,
      pins: context.pinIds,
      expiresAt: s.pins
        .filter((p) => context.pinIds.includes(p.id) && p.expiresAt)
        .map((p) => p.expiresAt!)
        .sort()[0],
    }
    const lineage = context.lineage.filter((l) => l.session !== s.id)
    const stored = { ...context, lineage: [...lineage, line] }
    const run = this.store.create(key, input, {
      hostSessionId: s.id,
      parentId: parent?.id,
      turn: input.session ? (parent?.turn ?? 0) + 1 : 1,
      route: context.route,
      contextHash: hashBody(stored),
      delivery: 'queued',
    })
    this.store.save('context', run.id, stored)
    this.store.save('session', s.id, { ...s, head: run.id, revision: s.revision + 1 })
    return run
  }
  validateDispatch(run: Run, resources?: Resources) {
    const context = this.context(run)
    if (
      hashBody(context) !== run.contextHash ||
      (resources && resources.fingerprint !== context.resourceHash)
    )
      fail('RESOURCE_CHANGED')
    this.checkLineage(context.lineage)
    if (this.grant(context).epoch !== context.grantEpoch) fail('HOOK_REVOKED')
    const s = this.get(run.hostSessionId!)
    if (s.head !== run.id || s.paused) fail('STALE_SESSION')
    return context
  }
}
export type Plan = Awaited<ReturnType<Sessions['plan']>>

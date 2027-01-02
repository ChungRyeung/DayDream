import {nodeRuntime} from './rust-host.ts'
import { attemptRoot } from './attempt-space.ts'
import { resourceProof, roleProof } from './run-evidence.ts'
import { hostPlan, planInstruction } from './host-plan.ts'
import { randomUUID } from 'node:crypto'
import { join, relative } from 'node:path'
import {
  active,
  canReviseTurn,
  handoffPaths,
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
import { localPreview } from './local-models.ts'
import type {LocalView} from './local-trace.ts'
import { requireVerifiedLocal, requiresLocalInference } from './provider-policy.ts'
import { resolveResources, scanResources } from './resources.ts'
import { checkSkillLinks } from './skills-catalog.ts'
import { collectSelection, approvedPath, type TextFile } from './workspace.ts'
import type { Store } from './store.ts'
import type { Trees } from './review.ts'
import { checkPoints, complex, listPoints, pointNamespace, portion, sameOperations, transfer, type PointRef } from './session-points.ts'

type Pin = { id: string; text: string; source: string; expiresAt?: string }
type Session = {
  id: string
  status?: Run['sessionState']
  updatedAt?: string
  head: string
  revision: number
  submissions?: number
  epoch: number
  pins: Pin[]
  excluded: string[]
  paused?: boolean
  revokedAt?: string
}
type Lineage = { session: string; epoch: number; pins: string[]; expiresAt?: string; originRun?: string }[]
type Message = ReturnType<typeof messageInput.parse>
type Resources = Awaited<ReturnType<typeof resolveResources>>
type Route = NonNullable<Run['route']>
type Context = {
  revisionOf?: { instructionVersion: number; patchHash: string; phase: string; affected: string[] }
  localView?: LocalView
  route: Route
  source?: string
  checkpoint?: string
  session?: string
  revision?: number
  parentVersion?: number
  files: { path: string; bytes: number; hash: string }[]
  testOnly: string[]
  references: string[]
  sourceTurn?: string
  sourceRange?: RunInput['sourceRange']
  sourcePoints?: PointRef[]
  candidateSource?: string
  history?: {
    sourceCount: number
    omitted: number
    recent: string[]
    digest?: { refs: string[]; sourceBytes: number; bytes: number; limit: number; hash: string }
  }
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
const diskStates=['applied','undone','partially_undone','recovered_with_changes']
const ignoredCandidates=[...diskStates,'rejected','cancelled']
function continuation(r:Run) {
  const input=r.input
  if(!diskStates.includes(r.state))return input
  if(!complex(input))return {...input,base:'current' as const}
  // Re-read real paths only after a complete commit or a complete rollback.
  // Mixed receipts require the owner to choose the next path set explicitly.
  if(!['applied','undone'].includes(r.state))return fail('NEW_SELECTION_REQUIRED')
  const files=r.state==='applied'?handoffPaths(input):input.files
  if(!files.length) return fail('NEW_SELECTION_REQUIRED')
  return {...input,base:'current' as const,files,create:undefined,remove:undefined,moves:undefined}
}
type Turn = {
  runId: string
  goal: string
  summary?: string
  question?: string
  failure?: string
}
// Local, deterministic excerpts. Retain the beginning and end of each
// source and never replace a shorter original with a larger summary.
function excerpt(text?: string) {
  if (!text) return undefined
  const chars = Array.from(text)
  return chars.length <= 144 ? text : chars.slice(0, 96).join('') + ' … ' + chars.slice(-40).join('')
}
function historyPlan(
  turns: Turn[],
  goal: string,
  prefix: string[],
  cost: (text: string) => number,
  limit: number,
) {
  const recent = turns.slice(-4)
  const earlier = turns.slice(0, turns.length - recent.length)
  const budget = 12 * 1024
  // Reserve room for a trail of decisions across longer sessions. Keep the
  // first goal and most recent failure before routine older turns. Rebuild
  // from source on each request so revocations never leave cached prose.
  const concise = (s?:string) => {
    if(!s)return
    const chars=Array.from(s)
    return chars.length>66 ? chars.slice(0,40).join('')+' … '+chars.slice(-20).join('') : s
  }
  const full = ({ goal, summary, question, failure }: Turn) => ({ goal, summary, question, failure })
  const raw = (items: Turn[]) => JSON.stringify(items.map(full))
  const compact = (items: Turn[], clip=excerpt) =>
    JSON.stringify(
      items.map((t) => ({
        goal: clip(t.goal),
        summary: clip(t.summary),
        question: clip(t.question),
        failure: t.failure,
      })),
    )
  // An answered question stays verbatim even when the other history must shrink.
  while (true) {
    const source = raw(earlier)
    let shortened = compact(earlier)
    if (Buffer.byteLength(shortened)>budget)shortened=compact(earlier,concise)
    const sourceBytes = Buffer.byteLength(source)
    const text = Buffer.byteLength(shortened) < sourceBytes ? shortened : source
    const bytes = Buffer.byteLength(text)
    const parts = [
      ...prefix,
      earlier.length ? 'Earlier turns (context only, excerpts may be incomplete): ' + text : '',
      recent.length ? 'Previous turns (context only): ' + raw(recent) : '',
    ].filter(Boolean)
    const instruction = [...parts, parts.length ? 'Current request: ' + goal : goal].join('\n\n')
    const total = cost(instruction)
    if (bytes <= budget && total <= limit) {
      const refs = earlier.map((t) => t.runId)
      const ids = recent.map((t) => t.runId)
      return {
        instruction,
        bytes: total,
        references: [...refs, ...ids],
        history: {
          sourceCount: turns.length,
          omitted: turns.length - refs.length - ids.length,
          recent: ids,
          digest: earlier.length ? { refs, sourceBytes, bytes, limit: budget, hash: sha(text) } : undefined,
        },
      }
    }
    if (earlier.length) {
      const lastError=earlier.findLastIndex(t=>!!t.failure)
      const ordinary=earlier.findIndex((t,i)=>i>0 && i!==lastError && !t.question)
      const next=ordinary>=0?ordinary:earlier.findIndex((_,i)=>i>0 && i!==lastError)
      earlier.splice(next<0?0:next,1)
    }
    else if (recent.length > 1 || (recent.length && !recent[0].question)) earlier.push(recent.shift()!)
    else return fail('CONTEXT_LIMIT')
  }
}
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
    i.nativeCodex,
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
// A branch can depend on a prior model's code without selecting its skills
// again. Recheck the original recipient's grants, never send those skills
// to the new recipient. Older saved branches have no originRun and use the
// source session's current head, which is fixed to the same scope per epoch.
function inheritedSkills(store: Store, dir: string, lineage: Lineage, own?: string) {
  const native = new Map<string,string>()
  for (const src of lineage) {
    if (src.session === own) continue
    const session = store.find<Session>('session',src.session)
    if (!session || session.epoch !== src.epoch || expired(src.expiresAt)) return fail('CONTEXT_REVOKED')
    const origin = store.get(src.originRun ?? session.head)
    if (origin.hostSessionId !== src.session || origin.input.dir !== dir) return fail('CONTEXT_SCOPE_CHANGED')
    const c = store.read<Context>('context',origin.id)
    if (hashBody(c)!==origin.contextHash) return fail('RESOURCE_CHANGED')
    checkSkillLinks(store,dir,c.route.provider,c.skills)
    for (const item of c.skills) {
      if (item.source.startsWith('managed/')) continue
      if (native.has(item.id) && native.get(item.id)!==item.fingerprint) return fail('RESOURCE_CHANGED')
      native.set(item.id,item.fingerprint)
    }
  }
  return native
}
export async function resourceSelection(input: RunInput, store?: Store) {
  if (store && (input.session || input.checkpoint)) {
    const own = input.session ? store.find<Session>('session',input.session) : undefined
    const origin = own?.head ?? input.checkpoint
    if (!origin) return fail('SESSION_NOT_FOUND')
    const previous = store.read<Context>('context',origin)
    if (!own || !requiresReset(own,previous)) {
      const native = inheritedSkills(store,input.dir,previous.lineage,own?.id)
      if (native.size) {
        const inventory=await scanResources(input.dir,'',store)
        for (const [id,hash] of native)
          if (!inventory.skills.some(s=>s.id===id && s.compatibility!=='blocked' && s.fingerprint===hash))
            fail('RESOURCE_CHANGED')
      }
    }
  }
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
  if (!sameOperations(parent.input,input)) fail('CHECKPOINT_FILE_SET_CHANGED')
  if (!input.checkpoint && parent.input.expectedHash !== input.expectedHash) fail('CHECKPOINT_BASE_CHANGED')
  if (files.some((f) => !normalized(parent.input.files).includes(f.path))) fail('CHECKPOINT_FILE_SET_CHANGED')
  const trees = store.read<Trees>('trees', parent.id)
  const names=complex(input)?handoffPaths(input):files.map(f=>f.path)
  if(!names.length)fail('NEW_SELECTION_REQUIRED')
  if(complex(input)&&sha(JSON.stringify(trees.candidate.map(({path,content})=>({
    path,bytes:Buffer.byteLength(content),hash:sha(content),
  }))))!==parent.candidateHash)fail('CHECKPOINT_FILE_SET_CHANGED')
  return names.map(
    (path) => trees.candidate.find((x) => x.path === path) ?? fail('CHECKPOINT_FILE_SET_CHANGED'),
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
  assertOpen(id:string) {
    const s=this.get(id)
    if(s.status && s.status!=='open')fail(s.status==='deleted'?'SESSION_DELETED':'SESSION_CLOSED')
    return s
  }
  lifecycle(id:string, request:{revision:number;head:string;stateVersion:number;action:'close'|'archive'|'reopen'|'delete';confirm?:string}) {
    const s=this.get(id)
    if(s.status==='deleted')return fail('SESSION_DELETED')
    if(s.revision!==request.revision||s.head!==request.head||this.store.get(s.head).stateVersion!==request.stateVersion)
      return fail('STALE_SESSION')
    const from=s.status??'open'
    if((request.action==='close'&&from!=='open')||(request.action==='archive'&&from==='archived')||
        (request.action==='reopen'&&from==='open'))return fail('STALE_SESSION')
    const all=this.store.list()
    const runs=all.filter(r=>r.hostSessionId===id)
    if(s.paused||!runs.some(r=>r.id===s.head)||runs.some(r=>r.delivery==='unknown'||r.paused||
      r.postTest==='running'||r.editLease?.status==='editing'||r.steering?.some(n=>n.status==='sending'||n.status==='unknown')))
      return fail('TURN_BUSY')
    if(request.action==='delete'){
      if(from!=='archived'||request.confirm!==id) return fail('SESSION_ARCHIVE_REQUIRED')
      const own=new Set(runs.map(r=>r.id))
      // Do not invalidate another session's source material behind its owner's back.
      for(const r of all) {
        if(own.has(r.id)||r.sessionState==='deleted')continue
        if((r.parentId&&own.has(r.parentId))||
            this.store.find<Context>('context',r.id)?.lineage?.some(src=>src.session===id))
          return fail('SESSION_IN_USE')
      }
      this.store.save(pointNamespace,id,[])
      s.pins=[]
      s.excluded=[]
      s.epoch++
      s.revokedAt=new Date().toISOString()
    }
    const next={close:'closed',archive:'archived',reopen:'open',delete:'deleted'} as const
    const state=next[request.action]
    for(const run of runs)this.store.updateSessionTurn(run.id,id,state)
    this.store.save('session',id,{...s,status:state,updatedAt:new Date().toISOString(),revision:s.revision+1})
    return {id:s.head}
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
  checkSources(dir:string, own:string|undefined, context:Context) {
    this.checkLineage(context.lineage)
    inheritedSkills(this.store,dir,context.lineage,own)
    checkSkillLinks(this.store,dir,context.route.provider,context.skills)
    checkPoints(this.store,context.sourcePoints)
  }
  // Called inside the same receipt transaction as the revocation. Do not
  // leave a dependent branch displaying a turn as scheduled until settlement.
  stopDependentTurns(session:string, pointId?:string) {
    for (const runId of this.store.keys('pending-turn')) {
      if (!this.store.pending(runId)) continue
      const c=this.store.find<Context>('context',runId)
      const linked=pointId
        ? c?.sourcePoints?.some(ref=>ref.session===session && ref.id===pointId)
        : c?.lineage.some(src=>src.session===session)
      if (linked) this.store.stopQueue(runId,'blocked','CONTEXT_CHANGED')
    }
  }
  memory(id: string, body: ReturnType<typeof memoryInput.parse>) {
    const s = this.assertOpen(id)
    if (s.revision !== body.revision) fail('STALE_SESSION')
    if (body.text && looksSecret(body.text)) throw new Problem(400, 'SECRET_DETECTED')
    if (body.action === 'pin') {
      if (this.store.get(s.head).input.nativeCodex) fail('NATIVE_SCOPE_DENIED')
      if (!body.text?.trim() || s.pins.length >= 32) fail('INVALID_PIN')
      s.pins.push({
        id: randomUUID(),
        text: body.text!,
        source: s.head,
        expiresAt: body.hours ? new Date(Date.now() + 3600000 * body.hours).toISOString() : undefined,
      })
      this.store.checkpoint(this.store.get(s.head), 'pin')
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
      this.stopDependentTurns(id)
    }
    s.revision++
    this.store.save('session', s.id, s)
    return { id: s.head }
  }
  describe(id: string) {
    const s = this.get(id)
    const pending = this.store.pending(s.head)
    const all=this.store.list()
    const runs = all
      .filter((r) => r.hostSessionId === id)
      .reverse()
    const own=new Set(runs.map(r=>r.id))
    const dependents=s.status==='archived'?all.filter(r=>!own.has(r.id)&&r.sessionState!=='deleted'&&(
      (r.parentId&&own.has(r.parentId))||
      this.store.find<Context>('context',r.id)?.lineage?.some(src=>src.session===id)
    )).map(r=>r.id):[]
    const head=runs.find(r=>r.id===s.head)
    const attachable=new Set<string>()
    let restriction:string|undefined
    let needsSanitizedStart=false
    let sanitizedAt:number|undefined
    if (head && s.status!=='deleted') {
      try {
        const c=this.context(head)
        if (hashBody(c)!==head.contextHash) fail('RESOURCE_CHANGED')
        needsSanitizedStart=requiresReset(s,c) && !head.input.nativeCodex
        this.checkSources(head.input.dir,id,c)
        // Same 96-turn window and sanitization boundary as plan(). A prior
        // 'history' exclusion must not hide the newly sanitized conversation.
        for (let i=runs.length-1;i>=Math.max(0,runs.length-96);i--) {
          const r=runs[i]
          if (r.collected) break
          const ctx=this.context(r)
          if (requiresReset(s,ctx)) break
          attachable.add(r.id)
          if (ctx.mode==='sanitized') {
            sanitizedAt=r.turn
            break
          }
        }
      } catch (error) {
        attachable.clear()
        restriction=error instanceof Problem ? error.message : 'CONTEXT_REVOKED'
      }
    }
    // Show only delivery metadata for downstream conversations. Never copy
    // prompts, pinned rules or provider handles into the source session.
    const family=new Set(own)
    const branches=new Map<string,{runId:string;provider?:string;model?:string;delivery?:Run['delivery'];restricted:boolean}>()
    if (s.status!=='deleted') for (let i=all.length-1;i>=0;i--) {
      const r=all[i]
      if (!r.hostSessionId || own.has(r.id) || r.sessionState==='deleted' ||
          !r.parentId || !family.has(r.parentId)) continue
      const c=this.store.find<Context>('context',r.id)
      const source=c?.lineage.find(src=>src.session===id)
      if (!c || !source) continue
      family.add(r.id)
      let restricted=source.epoch!==s.epoch || expired(source.expiresAt)
      try { checkPoints(this.store,c.sourcePoints?.filter(p=>p.session===id)) }
      catch { restricted=true }
      branches.set(r.hostSessionId,{runId:r.id,provider:r.route?.provider,
        model:r.actualModel??r.route?.model,delivery:r.delivery,restricted})
    }
    return {
      ...s,
      headVersion:head?.stateVersion,
      restriction,
      needsSanitizedStart,
      sanitizedAt,
      branchCount:branches.size,
      branches:[...branches.values()].reverse().slice(0,32),
      dependents,
      canManage:!pending&&!s.paused&&runs.every(r=>!active.includes(r.state)&&!r.paused&&
        !['waiting_approval','review_blocked','applying','recovery_required','reject_pending','unknown'].includes(r.state)&&
        r.delivery!=='unknown'&&r.postTest!=='running'&&r.editLease?.status!=='editing'&&
        !r.steering?.some(a=>a.status!=='accepted')),
      pending: pending && { key: pending.key, status: pending.status },
      queue: (pending?.items ?? []).map((p) => ({
        key: p.key,
        sequence: p.sequence,
        submittedAt: p.submittedAt,
        origin: p.body.parentId,
        goalHash: sha(p.body.goal),
        preview: excerpt(p.body.goal),
        status: 'queued',
      })),
      pins: s.pins.map((p) => ({ ...p, expired: expired(p.expiresAt) })),
      turns: (s.status==='deleted'?[]:runs).map((r) => ({
        runId: r.id,
        attachable:attachable.has(r.id) && !head?.input.nativeCodex && (!s.status || s.status==='open'),
        submissionId: r.submissionId,
        sequence: r.turn,
        submissionSequence: r.submissionSequence,
        instructionVersion: r.instructionVersion ?? r.turn,
        supersededBy: r.supersededBy,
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
    const root = attemptRoot(this.store,run.attemptId)
    const context = this.store.find<Context>('context', run.id)
    const memory = run.hostSessionId ? this.describe(run.hostSessionId) : undefined
    const nativeCurrent = !!memory && memory.head===run.id && !memory.restriction &&
      (!memory.status || memory.status==='open') && !memory.paused && !run.collected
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
      checkpoints: this.store.find<unknown[]>('session-checkpoints', run.id) ?? [],
      restorePoints: listPoints(this,run),
      continuation: run.input.nativeCodex
        ? {
            mode: 'codex_app_server',
            currentTurnSteering: nativeCurrent && run.state === 'running' && run.delivery === 'accepted',
            nativeResume: nativeCurrent && run.delivery === 'completed' && !!run.sessionId &&
              !['failed','cancelled'].includes(run.state) && !run.steering?.some(s=>s.status!=='accepted') &&
              !!this.store.find('native-binding',run.id),
            steering: run.steering,
          }
        : run.hostSessionId && {
            mode: 'host_only',
            currentTurnSteering: false,
            nativeResume: false,
            reason:
              run.route?.provider === 'codex'
                ? 'EPHEMERAL'
                : run.route?.provider === 'claude'
                  ? 'NO_SESSION_PERSISTENCE'
                  : run.route?.provider === 'gemini'
                    ? 'ISOLATED_WORKSPACE'
                    : 'NO_NATIVE_HANDLE',
          },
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
      localTurns: this.store.find<unknown[]>('local-turns',run.id)??[],
      toolReports: this.store.find<unknown[]>('tool-reports',run.id)??[],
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
      memory,
      paused: !!run.paused,
    }
  }
  parent(input: RunInput) {
    if (input.session && input.checkpoint) throw new Problem(400, 'SESSION_CHECKPOINT_CONFLICT')
    if (input.questionId && !input.session) fail('STALE_QUESTION')
    if (input.checkpoint) {
      const r=this.store.get(input.checkpoint)
      if(r.hostSessionId)this.assertOpen(r.hostSessionId)
      return r
    }
    if (input.session) return this.store.get(this.assertOpen(input.session).head)
  }
  message(id: string, body: Message) {
    const s = this.assertOpen(id),
      r = this.store.get(s.head)
    if (s.head !== body.parentId || r.stateVersion !== body.stateVersion) fail('STALE_TURN')
    if (looksSecret(body.goal)) throw new Problem(400, 'SECRET_DETECTED')
    const { localInference, localSteps, localCheck, localDetail, ...previousInput } = continuation(r)
    const input: RunInput = runInput.parse({
      ...previousInput,
      session: id,
      checkpoint: undefined,
      restorePoint: undefined,
      sourceTurn: body.sourceTurn,
      sourceRange: body.sourceRange,
      goal: body.goal,
      questionId: body.questionId,
      planHash: body.planHash,
    })
    if (localInference) input.localInference = true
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
  async plan(input: RunInput, simulation = false, reviseVersion?: number) {
    const parent = this.parent(input),
      session = input.session ? this.get(input.session) : undefined
    if (reviseVersion !== undefined) {
      if (!session || !parent || !canReviseTurn(parent) ||
          reviseVersion !== (parent.instructionVersion ?? parent.turn ?? 1)) fail('STALE_TURN')
      if (this.store.pending(parent!.id)) fail('NEXT_TURN_PENDING')
    }
    if (parent?.input.localInference) input.localInference = true
    if(input.localSteps && requiresLocalInference(input))fail('LOCAL_TOOLS_PC_REQUIRED')
    const provider = recipient(input)
    const previous = parent?.hostSessionId ? this.context(parent) : undefined
    const reset = !!(previous && session && requiresReset(session, previous))
    if (input.nativeCodex) {
      if (
        process.env.DAYDREAM_CODEX_LIVE !== '1' ||
        provider !== 'codex' ||
        !input.model ||
        input.localInference ||
        input.localOnly ||
        input.automation ||
        input.checkpoint ||
        input.sourceTurn ||
        input.skills?.length ||
        input.hooks?.length
      )
        fail('NATIVE_SCOPE_DENIED')
      if (
        reset ||
        session?.pins.length ||
        session?.excluded.length ||
        (parent &&
          (!parent.input.nativeCodex ||
            parent.state === 'failed' ||
            parent.state === 'cancelled' ||
            parent.steering?.some((x) => x.status !== 'accepted') ||
            parent.delivery !== 'completed' ||
            !parent.sessionId ||
            !this.store.find('native-binding', parent.id)))
      )
        fail('NATIVE_RESUME_BLOCKED')
    }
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
        (active.includes(parent.state) && reviseVersion === undefined) ||
        ['applying', 'recovery_required', 'unknown', 'reject_pending'].includes(parent.state)
      )
        fail('TURN_BUSY')
      if (input.session) {
        if (session?.paused) fail('SESSION_PAUSED')
        const original = reset ? remaining(continuation(parent), session!, previous!) : continuation(parent)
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
      } else if (!parent.checkpointId || (!parent.patchHash && parent.state !== 'failed' &&
          !(input.restorePoint && parent.state === 'stopped')))
        fail('CHECKPOINT_UNAVAILABLE')
    }
    if (previous && !reset) this.checkLineage(previous.lineage)
    const sourcePoints = reset ? [] : [...(previous?.sourcePoints ?? [])]
    checkPoints(this.store,sourcePoints)
    if (parent && input.checkpoint) {
      if (input.base !== parent.input.base) fail('CHECKPOINT_BASE_CHANGED')
      if(!sameOperations(parent.input,input))fail('CHECKPOINT_FILE_SET_CHANGED')
      if (
        !parent.patchHash &&
        normalized(input.files).some((f) => !normalized(parent.input.files).includes(f))
      )
        fail('CHECKPOINT_FILE_SET_CHANGED')
      const source = await collectSelection(selectionFor(parent.input))
      if (parent.input.expectedHash !== source.preview.baseHash) fail('CHECKPOINT_BASE_CHANGED')
    }
    if (session?.excluded.some((x) => [...normalized(input.files), ...(input.skills ?? [])].includes(x)))
      fail('CONTEXT_REVOKED')
    const { preview, files } = await collectSelection(selectionFor(input))
    if (relative(preview.root, input.dir) || preview.baseHash !== input.expectedHash) fail('BASE_CHANGED')
    const chosen = normalized(input.files)
    // A failed or question-only turn may itself have been working from a
    // previous candidate. Recover those exact input files, never a fresh guess.
    const interrupted = parent && !parent.patchHash && ['stopped', 'failed'].includes(parent.state)
    const source = reset
      ? undefined
      : interrupted && previous?.candidateSource
        ? this.store.get(previous.candidateSource)
        : parent
    if (source?.collected) fail('CHECKPOINT_UNAVAILABLE')
    const sent = useCandidate(
      files.filter((f) => chosen.includes(f.path)),
      source,
      this.store,
      input,
    )
    const carriedOperations=!!(complex(input)&&source?.patchHash&&(input.checkpoint||!ignoredCandidates.includes(source.state)))
    if (
      interrupted &&
      !reset &&
      sent.some((file) => !previous?.files.some((f) => f.path === file.path && f.hash === sha(file.content)))
    )
      fail('CHECKPOINT_BASE_CHANGED')
    if (sent.length !== (carriedOperations?handoffPaths(input).length:chosen.length) ||
        sent.some((x) => looksSecret(x.content))) fail('UNSAFE_INPUT')
    const handover = input.restorePoint && parent ? transfer(this,parent,input,provider,sent) : undefined
    if (input.restorePoint && !handover) fail('CHECKPOINT_UNAVAILABLE')
    if (handover) {
      if (sourcePoints.length >= 32) fail('POINT_LIMIT')
      sourcePoints.push(handover.ref)
    }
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
    const turns: Turn[] = []
    if (parent && session && !reset) {
      let ref: Run | undefined = parent
      for (let i = 0; i < 96 && ref && ref.hostSessionId === session.id; i++) {
        if(ref.collected)break
        const ctx = this.context(ref)
        if (hashBody(ctx) !== ref.contextHash) fail('RESOURCE_CHANGED')
        this.checkLineage(ctx.lineage)
        checkPoints(this.store,ctx.sourcePoints)
        turns.unshift({
          runId: ref.id,
          goal: ref.input.goal,
          summary: ref.summary,
          question: ref.question,
          failure:
            ref.failurePhase || ref.state === 'review_blocked' || ref.check.status === 'failed'
              ? [ref.failurePhase ?? ref.phase, ref.reason ?? ref.check.reason].filter(Boolean).join(' / ')
              : undefined,
        })
        if (ctx.mode === 'sanitized') break
        ref = ref.parentId ? this.store.get(ref.parentId) : undefined
      }
    }
    const attached = input.sourceTurn && turns.find((t) => t.runId === input.sourceTurn)
    if (input.sourceTurn && !attached) fail('SOURCE_NOT_FOUND')
    const host = hostPlan(input,[{id:'single',files:sent.map(f => f.path)}],this.store,parent?.hostPlans?.at(-1))
    const prefix = [
      resources.instructions,
      planInstruction(host,'single'),
      carriedOperations ? 'These are the resulting files of an earlier proposed change. Edit only the supplied files. The host retains these file operations: '+JSON.stringify({create:input.create,remove:input.remove,moves:input.moves}):'',
      pins.length ? 'Pinned rules: ' + JSON.stringify(pins.map((p) => p.text)) : '',
      handover?.instruction ?? '',
      attached
        ? 'Selected original input (context only): ' +
          JSON.stringify({ goal: portion(attached.goal,input.sourceRange), failure: attached.failure })
        : '',
    ]
    const cost = (instruction: string) =>
      Buffer.byteLength(
        JSON.stringify({
          instruction,
          files: sent,
          create: input.create,
          remove: input.remove,
          moves: input.moves,
        }),
      )
    const limit = 248 * 1024
    const { instruction, bytes, history, references } = historyPlan(
      turns.filter((t) => !attached || t.runId !== attached.runId || !!t.question).map(t =>
        attached && t.runId===attached.runId && input.sourceRange ? {...t,goal:portion(t.goal,input.sourceRange)} : t),
      input.goal,
      prefix,
      cost,
      limit,
    )
    if (looksSecret(instruction)) throw new Problem(400, 'SECRET_DETECTED')
    const { profile, route } = await resolveRoute(input, simulation)
    if(input.localSteps && !simulation)requireVerifiedLocal(profile,input.model)
    const localView=simulation?undefined:localPreview(profile,{
      cwd:input.dir,files:sent,instruction,model:input.model,signal:new AbortController().signal,onSession:()=>{},
      create:carriedOperations?undefined:input.create?.map(approvedPath),
      remove:carriedOperations?undefined:input.remove?.map(approvedPath),
      moves:carriedOperations?undefined:input.moves?.map(m=>({from:approvedPath(m.from),to:approvedPath(m.to)})),
      localFlow:input.localSteps?{remaining:input.localSteps-1,allowCheck:!!input.localCheck,draft:false,inspect:true}:undefined,
    })
    if (session && parent?.route?.identity !== route.identity) fail('SESSION_PROFILE_CHANGED')
    const grantKey = hashBody([
      this.store.profileId,
      preview.root,
      route.identity,
      route.localOnly,
      nodeRuntime(),
      process.version,
      resources.hooks.map((h) => h.fingerprint),
    ])
    const grantEpoch = this.store.find<Grant>('trust', grantKey)?.epoch ?? 0
    const lineage = reset ? [] : (previous?.lineage ?? []).map(src =>
      input.checkpoint && src.session===parent?.hostSessionId ? {...src,originRun:input.checkpoint} : src)
    const data = {
      route,
      ...(reviseVersion !== undefined && parent ? {revisionOf: {
        instructionVersion: reviseVersion, patchHash: parent.patchHash!, phase: parent.phase,
        affected: parent.changed ?? [],
      }} : {}),
      hostPlanHash:host?.fingerprint,
      ...(localView?{localView}:{}),
      source: parent?.id,
      checkpoint: input.checkpoint,
      session: session?.id,
      revision: session?.revision,
      parentVersion: parent?.stateVersion,
      files: sent.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content), hash: sha(f.content) })),
      testOnly: normalized(input.tests),
      references: [...new Set([...(attached ? [attached.runId] : []), ...references])],
      history,
      sourceTurn: input.sourceTurn,
      ...(input.sourceRange ? {sourceRange:input.sourceRange} : {}),
      ...(sourcePoints.length ? {sourcePoints} : {}),
      candidateSource:
        source?.patchHash &&
        (input.checkpoint ||
          ![
            'applied',
            'undone',
            'rejected',
            'cancelled',
            'partially_undone',
            'recovered_with_changes',
          ].includes(source.state))
          ? source.id
          : undefined,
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
      mode: input.nativeCodex
        ? parent
          ? 'codex_resume'
          : 'codex_new'
        : reset
          ? 'sanitized'
          : input.checkpoint
            ? handover ? 'selected_handover' : 'fork_selected_files'
            : input.session
              ? 'host_continuation'
              : provider === 'manual'
                ? 'manual_handoff'
                : 'new',
    }
    const planHash = hashBody([data, { ...input, planHash: undefined }])
    if (input.planHash && input.planHash !== planHash) fail('PLAN_CHANGED')
    const context: Context = { ...data, planHash }
    return { profile, preview, context, instruction, sent, resources, session, provider, carriedOperations, host }
  }
  create(key: string, input: RunInput, plan: Awaited<ReturnType<Sessions['plan']>>) {
    const { context } = plan
    const parent = this.parent(input)
    if (parent?.id !== context.source || parent?.stateVersion !== context.parentVersion) fail('STALE_TURN')
    const s: Session = input.session
      ? this.get(input.session)
      : { id: randomUUID(), head: '', revision: 1, epoch: 0, pins: [], excluded: [] }
    if (input.session && (s.revision !== context.revision || s.paused)) fail('STALE_SESSION')
    this.checkSources(input.dir,s.id,context)
    if (context.pinIds.some((id) => !s.pins.some((p) => p.id === id && !expired(p.expiresAt))))
      fail('CONTEXT_REVOKED')
    const replacing = context.revisionOf
    if (replacing && (!input.session || !parent || !canReviseTurn(parent) ||
        replacing.patchHash !== parent.patchHash || (parent.instructionVersion ?? parent.turn ?? 1) !== replacing.instructionVersion ||
        !input.planHash || this.store.pending(parent.id))) fail('STALE_TURN')
    if (!replacing && parent && active.includes(parent.state)) fail('TURN_BUSY')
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
    const queued = parent && this.store.pending(parent.id)?.items?.find(item => item.key === key)
    const submissionSequence = input.session ? queued?.sequence ?? (s.submissions ?? 0) + 1 : undefined
    const run = this.store.create(key, input, {
      hostSessionId: s.id,
      parentId: parent?.id,
      turn: input.session ? (parent?.turn ?? 0) + 1 : 1,
      instructionVersion: input.session ? (parent?.instructionVersion ?? parent?.turn ?? 0) + 1 : 1,
      submissionSequence,
      replacesActive: replacing ? true : undefined,
      route: context.route,
      contextHash: hashBody(stored),
      delivery: 'queued',
    })
    if (parent && input.session && (replacing || ['waiting_approval', 'review_blocked'].includes(parent.state))) {
      const close = {
        supersededBy: run.id,
        generation: (parent.generation ?? 0) + 1,
        review: undefined, decisionHash: undefined, tool: undefined, hookRequest: undefined,
      }
      // Commit the child and revoke all outstanding decisions together. The
      // engine drains the old checker before it starts the new model request.
      if (replacing) this.store.step(parent.id, { ...close, state: 'cancelling', phase: 'rework_draining' })
      else this.store.revise(parent.id, { ...close, state: 'superseded', phase: 'superseded' })
    }
    this.store.save('context', run.id, stored)
    this.store.save('session', s.id, { ...s, head: run.id, revision: s.revision + 1,
      submissions: Math.max(s.submissions ?? 0, submissionSequence ?? 0) })
    return run
  }
  validateDispatch(run: Run, resources?: Resources) {
    const context = this.context(run)
    if (
      hashBody(context) !== run.contextHash ||
      (resources && resources.fingerprint !== context.resourceHash)
    )
      fail('RESOURCE_CHANGED')
    this.checkSources(run.input.dir,run.hostSessionId,context)
    if (this.grant(context).epoch !== context.grantEpoch) fail('HOOK_REVOKED')
    const s = this.assertOpen(run.hostSessionId!)
    if (s.head !== run.id || s.paused) fail('STALE_SESSION')
    return context
  }
}
export type Plan = Awaited<ReturnType<Sessions['plan']>>

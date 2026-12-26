import { lastReply } from './run-evidence.ts'
import { lifecycleEnabled,pcLifecycle } from './lifecycle.ts'
import Fastify, { type FastifyRequest } from 'fastify'
import { createRequire } from 'node:module'
import { features, supported, isolation } from './edition.ts'
const optionalModule = createRequire(import.meta.url)
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { arch, release, tmpdir } from 'node:os'
import {
  cancel,
  paidProviders,
  probeInput,
  prepareInput,
  approveInput,
  undoInput,
  recoverInput,
  cleanupInput,
  active,
  decision,
  exportInput,
  id,
  port,
  Problem,
  selection,
  version,
  view,
} from '../shared/contracts.ts'
import { readPrepared, checkDisk, policy } from './review.ts'
import { prepareEffects } from './effects.ts'
import { registryPath } from './ownership.ts'
import { cleanAttempts, previewCleanup } from './gc.ts'
import { fileURLToPath } from 'node:url'
import { directEnabled, registerKeyReferences } from './direct-api.ts'
import { registerOutbox } from './pc-outbox.ts'
import { registerFileOperations } from './file-operations.ts'
import { heldWorktrees, releaseWorktree } from './private-worktree.ts'
import { z as leaseSchema } from 'zod'
import { registerPc, publicPcRequest } from './pc-controls.ts'
import { registerLiveControl } from './live-control.ts'
import { registerStudio } from './studio.ts'
import { registerProjectBoard } from './project-board.ts'
import { registerProjectWorkspace } from './project-workspace.ts'
import { registerUsageReport,projectUsageTotals } from './usage-report.ts'
import { registerUsageConnections } from './usage-connections.ts'
import { registerUpdates } from './updates.ts'
import { registerReviewSeries } from './review-series.ts'
import { registerWorkflowTTY } from './workflow-tty.ts'
import { steerNative } from './native-session.ts'
import { choice, ensure } from './team-plan.ts'
import { previewSelection } from './candidate-selection.ts'
import { challenge } from '../shared/local.ts'
import { diagnostics } from './providers.ts'
import { scanResources } from './resources.ts'
import { projectFor } from './project-policy.ts'
import { memoryRoutes } from './flow-memory.ts'
import { registerSubflows } from './subflows.ts'
import { registerAutomations } from './automations.ts'
import { registerFlowLibrary } from './flow-library.ts'
import { canvasRoutes, verifyResources } from './flow-plan.ts'
import { paymentPreview, confirmPayment } from './canvas-consent.ts'
import { assertCanvas } from './flow-guard.ts'
import { conversation } from './conversation.ts'
import { prepareRunner } from './runner.ts'
import { exportFile } from './export.ts'
import { inspectProject, selectedGitDiff } from './workspace.ts'
import { codeOf, Engine, inspectInput } from './engine.ts'

function param(req: FastifyRequest) {
  return id.parse((req.params as { id: string }).id)
}
function key(req: FastifyRequest) {
  return id.parse(req.headers['idempotency-key'])
}
function equal(a: string, b: string) {
  const bytes = Buffer.from(a)
  return bytes.length === Buffer.byteLength(b) && timingSafeEqual(bytes, Buffer.from(b))
}
function boundary(req: FastifyRequest) {
  const h = req.headers
  if (!['127.0.0.1:' + port, 'localhost:' + port].includes(h.host ?? '')) return false
  if (h.origin !== undefined || h['sec-fetch-site'] !== undefined) {
    if (h.origin !== undefined && h.origin !== 'http://' + h.host) return false
    if (h['sec-fetch-site'] !== 'same-origin' || (req.method !== 'GET' && !h.origin)) return false
  }
  if (req.method === 'GET') return true
  return (
    (req.method === 'POST' ||
      (req.method === 'PUT' &&
        ['/api/bots/:id', '/api/bot-automations/:id'].includes(req.routeOptions.url ?? '')) ||
      (req.method === 'PATCH' && req.routeOptions.url === '/api/bot-automations/:id/toggle')) &&
    /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'] ?? '')
  )
}
export async function diagnose(
  dir?: string,
  options: ReturnType<typeof probeInput.parse> = {},
  store?: import('./store.ts').Store,
) {
  let git = 'GIT_NOT_FOUND'
  try {
    git = execFileSync(
      join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'cmd', 'git.exe'),
      ['--version'],
      { encoding: 'utf8', windowsHide: true, timeout: 4000 },
    ).trim()
  } catch {
    /* optional diagnostic */
  }
  const job = await prepareRunner().then(() => 'ready', codeOf)
  const project = dir ? await inspectProject(dir) : undefined
  const profiles = await diagnostics(options.provider, options.localOnly)
  const readings = profiles.map((p) => ({
    ...p,
    lastReply: store ? lastReply(store, p.profileId) : undefined,
  }))
  const resources = options.skills && dir ? await scanResources(dir, options.provider, store) : undefined
  return {
    version,
    os: release(),
    arch: arch(),
    node: process.version,
    git,
    job,
    project,
    isolation,
    edition: features.edition,
    profiles: readings,
    resources,
    // Configuration presence only. Never send executable paths, image
    // identifiers, credentials, or launch an external test to populate this.
    ...(features.pc && !options.provider ? { optionalRunners: {
      pytest: !!process.env.DAYDREAM_PYTEST_PYTHON?.trim(),
      vitest: !!process.env.DAYDREAM_VITEST_CLI?.trim(),
      docker: !!process.env.DAYDREAM_OFFLINE_DOCKER_EXE?.trim(),
      pytestImage: !!process.env.DAYDREAM_OFFLINE_PYTEST_IMAGE?.trim(),
      vitestImage: !!process.env.DAYDREAM_OFFLINE_VITEST_IMAGE?.trim(),
    } } : {}),
    codex: readings.find((p) => p.provider === 'codex'),
    scopes: ['proposal_only', 'applicable', 'read_only'],
    effects: await prepareEffects().then(() => 'compiled', codeOf),
    sandbox: 'read-only',
    directWorkspaceAccess: false,
    tools: 'disabled_by_flags',
    tests:
      'Node permission model for node:test. Registered pytest and Vitest run with user permissions after PC approval. Trusted projects only.',
    strongIsolation: 'unverified',
  }
}

export function createServer(engine: Engine, token: string, shutdown: () => void) {
  const app = Fastify({
    logger: false,
    bodyLimit: 128 * 1024,
    requestTimeout: 15000,
    forceCloseConnections: 'idle',
  })
  const { store, home } = engine
  const security: { at: string; reason: string }[] = []
  const headers = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy':
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  }
  app.addHook('onRequest', async (req, reply) => {
    reply.headers(headers)
    const reject = (status: number, reason: string) => {
      security.push({ at: new Date().toISOString(), reason })
      if (security.length > 30) security.shift()
      throw new Problem(status, reason)
    }
    if (
      Object.keys(req.headers).some(
        (k) => k === 'forwarded' || k.startsWith('x-forwarded-') || k.startsWith('tailscale-'),
      )
    )
      reject(403, 'BOUNDARY_DENIED')
    if (features.pc && publicPcRequest(req)) return
    if (!boundary(req)) reject(403, 'BOUNDARY_DENIED')
    if (req.routeOptions.url === '/api/hello/:nonce') return
    const credential = req.headers['x-canvas']
    if (typeof credential !== 'string' || !equal(credential, token)) reject(401, 'LOCAL_AUTH_REQUIRED')
  })
  app.addHook('preValidation', async (req) => {
    if (!features.teams) {
      const route = req.routeOptions.url ?? ''
      const input = req.body as Record<string, unknown> | undefined
      if (
        route.startsWith('/api/sessions/') ||
        route.startsWith('/api/questions/') ||
        /\/(?:retry|comments|hooks|proceed|pause|resume|open|handoff|takeover)(?:\/|$)/.test(route)
      )
        throw new Problem(403, 'EDITION_UNAVAILABLE')
      if (
        ['/api/runs', '/api/plan'].includes(route) &&
        input &&
        (input.recipe !== 'single' ||
          input.session ||
          input.nativeCodex ||
          input.checkpoint ||
          input.localOnly ||
          (input.skills as string[] | undefined)?.length ||
          (input.hooks as string[] | undefined)?.length)
      )
        throw new Problem(403, 'EDITION_UNAVAILABLE')
    }
    if (req.method !== 'GET' && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)))
      throw new Problem(403, 'JSON_OBJECT_REQUIRED')
  })
  if (features.pc) {
    registerOutbox(app, store)
    registerUpdates(app)
  }
  if (features.pc) {
    registerFileOperations(app, engine, key)
    const ownerOnly=(req:FastifyRequest)=>{
      if(req.headers.origin!==undefined||req.headers['sec-fetch-site']!==undefined)
        throw new Problem(403,'PC_CLI_ONLY')
    }
    app.get('/api/worktrees',async req=>{ownerOnly(req);return heldWorktrees(store)})
    app.post('/api/worktrees/:id/release',async req=>{
      ownerOnly(req)
      const runId=param(req)
      if(engine.stopped||engine.slots.has(runId))throw new Problem(409,'PROJECT_BUSY')
      const {confirm}=leaseSchema.strictObject({confirm:leaseSchema.string().regex(/^[a-f0-9]{64}$/).optional()}).parse(req.body)
      engine.writer.registry.check(store.get(runId).input.dir)
      return releaseWorktree(store,runId,confirm,confirm?key(req):undefined)
    })
  }
  app.setErrorHandler((error, _, reply) => {
    if (error instanceof Problem) return reply.code(error.status).send({ error: error.message })
    if (error instanceof Error && error.name === 'ZodError')
      return reply.code(400).send({ error: 'INVALID_INPUT' })
    const code = codeOf(error)
    if (code.startsWith('FST_ERR_CTP')) return reply.code(403).send({ error: 'INVALID_JSON' })
    const status = code.startsWith('ERR_SQLITE') || code === 'INTERNAL_ERROR' ? 500 : 400
    return reply.code(status).send({ error: code })
  })
  app.setNotFoundHandler((req, reply) =>
    reply.code(req.method === 'POST' ? 403 : 404).send({ error: 'ACTION_NOT_AVAILABLE' }),
  )
  app.get('/api/hello/:nonce', async (req) => {
    const { nonce } = req.params as { nonce: string }
    if (!/^[a-f0-9]{64}$/.test(nonce)) throw new Problem(400, 'INVALID_NONCE')
    return { proof: challenge(token, nonce) }
  })
  app.get('/api/health', async () => ({
    version,
    pid: process.pid,
    ready: !engine.stopped,
    scopes: ['proposal_only', 'applicable', 'read_only'],
    edition: features.edition,
    isolation,
    features: [
      'single',
      'diff',
      'node:test',
      'export',
      'cancel',
      'gc_preview',
      'prepare',
      'apply',
      'backup',
      'undo',
      'recover',
      'profiles',
      ...(features.pc ? ['web_outbox'] : []),
      ...(features.pc && lifecycleEnabled ? ['pc_lifecycle'] : []),
      'skills',
      'hooks',
      'context',
      'sessions',
      'checkpoint',
      'manual_handoff',
      'local_only',
      'focus',
      'canvas',
      'flow_versions',
      'typed_ports',
      'fix-and-test',
      'best-of-n',
      'local-to-review',
      'plan-and-code',
      'mobile_remote',
      'personal_bots',
      'bot_automations',
      'terminal',
      'skill_management',
      ...paidProviders.filter((p) => directEnabled(p)).map((p) => p.replace('-api', '_direct')),
      'role_retry',
      'comments',
    ].filter(supported),
    active: engine.slots.size,
    security,
  }))
  app.get('/api/providers', async () => diagnose(undefined, {}, store))
  if (features.pc) registerKeyReferences(app)
  app.post('/api/providers/probe', async (req) => {
    const options = probeInput.parse(req.body)
    return diagnose(options.dir, options, store)
  })
  registerPc(app, engine, token, key, param)
  if (features.pc && features.teams) registerWorkflowTTY(app, engine)
  if (features.pc) registerStudio(app, tmpdir(), undefined, features.teams ? engine : undefined)
  if (features.pc && features.teams) registerLiveControl(app, engine, key)
  if (features.pc && features.teams) {
    registerProjectBoard(app,engine)
    registerProjectWorkspace(app,engine)
    registerUsageReport(app,engine)
    registerUsageConnections(app)
    registerReviewSeries(app,engine)
  }
  if (features.bots) {
    const { bot, itemKind, itemState } = optionalModule('./bot-state.ts') as typeof import('./bot-state.ts')
    app.get('/api/ui/questions', async () =>
      store.keys(itemKind).flatMap((key) => {
        const item = store.read<import('./bot-state.ts').Item>(itemKind, key)
        if (itemState(store, item) !== 'needs_response') return []
        return [
          {
            id: item.id,
            botId: item.botId,
            name: bot(store, item.botId).name,
            runId: item.runId,
            createdAt: item.createdAt,
            version: item.version,
            hasQuestion: !!item.question,
            deadline: item.question?.deadline,
          },
        ]
      }),
    )
  }
  if (features.skills)
    (optionalModule('./skills.ts') as typeof import('./skills.ts')).registerSkills(app, engine, key)
  if (features.canvas) {
    registerFlowLibrary(app, engine, key, param)
    canvasRoutes(app, engine, key)
    registerSubflows(app, engine, key)
    memoryRoutes(app, store, key)
    registerAutomations(app, engine, key)
  }
  if (features.pc)
    app.get('/api/ui/defaults', async () => ({
      dir: fileURLToPath(new URL('../templates/금액 계산', import.meta.url)),
      files: ['total.mjs'],
      tests: ['total.test.mjs'],
      goal: '배송비가 수량에 곱해지지 않도록 고치고 수량이 3일 때 배송비가 한 번만 더해지는 회귀 테스트를 추가해 주세요.',
    }))
  conversation(app, engine, key, param)
  app.post('/api/project', async (req) => {
    const project=await inspectProject(probeInput.pick({ dir: true }).required().parse(req.body).dir)
    return {...project,registration:features.pc?projectFor(project.root,store)?.revision??0:undefined}
  })
  app.post('/api/preview', async (req) => inspectInput(home, selection.parse(req.body)))
  const displayRun=(run:Parameters<typeof view>[0])=>view(projectUsageTotals(store,run))
  app.get('/api/runs', async () => store.list().map(displayRun))
  if(features.pc)app.get('/api/lifecycle',async()=>pcLifecycle(store))
  // A new server always invalidates incremental reads, even after restoring an
  // older database whose global cursor happens to match a tab's previous one.
  const snapshotEpoch = randomUUID()
  app.get('/api/runs/snapshot', async (req) => {
    const { since, epoch } = req.query as { since?: unknown; epoch?: unknown }
    const cursor = store.eventHighWater()
    const at = Date.now()
    if (typeof since === 'string' && /^(0|[1-9]\d{0,15})$/.test(since) && epoch === snapshotEpoch) {
      const base = Number(since)
      if (Number.isSafeInteger(base) && base <= cursor) {
        // Every run mutation appends an event in the same transaction. One
        // bounded page is enough for a delta or we send a complete snapshot.
        const events = base === cursor ? [] : store.events(undefined, base)
        if (base === cursor || events.at(-1)?.globalId === cursor) {
          const ids = new Set(events.map((row) => row.runId))
          const created = events.filter((row) => row.seq === 1).map((row) => row.runId).reverse()
          const changes = [...ids].map((id) => displayRun(store.get(id)))
          return { cursor, at, epoch: snapshotEpoch, base, created, changes }
        }
      }
    }
    return { runs: store.list().map(displayRun), cursor, at, epoch: snapshotEpoch }
  })
  app.get('/api/runs/:id', async (req) => displayRun(store.get(param(req))))
  // Keep an open confirmation current without re-sending the user's patch or
  // polling the filesystem. The mutation still checks all of its own bindings.
  app.get('/api/runs/:id/decision-state', async (req) => {
    const r = view(store.get(param(req)))
    return {id:r.id, stateVersion:r.stateVersion, attemptId:r.attemptId,
      receiptId:r.receiptId, receiptVersion:r.receiptId ? engine.writer.receipt(r.receiptId).version : undefined,
      allowedActions:r.allowedActions, state:r.state, generation:r.review?.generation,
      reviewHash:r.review?.reviewHash, tool:r.tool?.id, hook:r.hookRequest?.id}
  })
  if (features.pc)
    app.post('/api/runs/:id/steer', async (req) =>
      view(await steerNative(store, param(req), key(req), req.body)),
    )
  app.get('/api/runs/:id/diff', async (req) => ({
    patch: store.patch(param(req)),
    patchHash: store.get(param(req)).patchHash,
  }))
  app.get('/api/runs/:id/checks', async (req) => store.get(param(req)).check)
  app.get('/api/runs/:id/git/:mode', async (req) => {
    const { mode } = req.params as { mode: string }
    return selectedGitDiff(store.get(param(req)).input, mode, home)
  })
  app.get('/api/requests/:id', async (req) => {
    const receipt = store.receipt(param(req))
    if (!receipt) throw new Problem(404, 'REQUEST_NOT_FOUND')
    return { receipt, run: receipt.runId ? view(store.get(receipt.runId)) : undefined }
  })
  app.post('/api/runs/:id/cancel', async (req) => {
    const body = cancel.parse(req.body)
    const runId = param(req)
    const { fresh } = store.claim(key(req), 'cancel', runId, body, () =>
      engine.cancel(runId, body.stateVersion),
    )
    if (fresh) engine.signalCancel(runId)
    return view(store.get(runId))
  })
  if (features.pc && features.canvas) app.post('/api/runs/:id/selection-replan', async req => {
    const runId=param(req),body=cancel.extend({attempt:id}).parse(req.body)
    const slot=engine.slots.get(runId)
    const {fresh}=store.claim(key(req),'selection-replan',runId,body,()=>{
      const run=store.get(runId)
      const selection=run.manualSelection
      if (!slot?.team || engine.stopped || slot.controller.signal.aborted ||
          !selection || body.attempt!==selection.attempt || run.stateVersion!==body.stateVersion ||
          !view(run).allowedActions.includes('selection-replan')) throw new Problem(409,'STALE_RUN')
      const live=slot.team.live.view(run)
      if (!live.controllable || live.paused || live.pausing || live.consulting ||
          live.console.armed.length || live.console.pendingNative.length ||
          live.console.turns.some(turn=>turn.interactive||turn.editing||turn.changing||turn.steering))
        throw new Problem(409,'LIVE_CONTROL_DENIED')
      return store.step(runId,{
        state:'cancelling',phase:'selection_replan_requested',
        manualSelection:{...selection,requested:true},generation:(run.generation??0)+1,
        tool:undefined,hookRequest:undefined,review:undefined,decisionHash:undefined,
      })
    })
    if (fresh) engine.signalCancel(runId)
    await slot?.done
    const stopped=view(store.get(runId))
    if (engine.stopped || !stopped.allowedActions.includes('selection-draft'))
      throw new Problem(409,'REWORK_BLOCKED')
    return stopped
  })
  app.get('/api/tool-requests/:id', async (req) => {
    const toolId = param(req)
    const r = store.list().find((r) => r.tool?.id === toolId || r.hookRequest?.id === toolId)
    if (!r) throw new Problem(404, 'TOOL_NOT_FOUND')
    return view(r)
  })
  if (features.pc) app.get('/api/tool-requests/:id/paid-preview',async(req,reply)=>{
    if(req.headers['sec-fetch-site']!=='same-origin') throw new Problem(403,'DIRECT_SCOPE_DENIED')
    reply.header('Cache-Control','no-store, private')
    return paymentPreview(store,param(req))
  })
  app.post('/api/tool-requests/:id/decision', async (req) => {
    const body = decision.parse(req.body)
    const toolId = param(req)
    const { fresh, receipt } = store.claim(key(req), 'decide', toolId, body, () => {
      const tool = store.list().find((r) => r.tool?.id === toolId)?.tool
      if (
        tool?.sensitive &&
        body.decision === 'allow_once' &&
        (!tool.binding || tool.binding !== body.acceptedChanges)
      )
        throw new Problem(409, 'REVIEW_REQUIRED')
      if (tool?.command[0]==='paid.node' && body.decision==='allow_once') {
        if (!features.pc || req.headers['sec-fetch-site']!=='same-origin' || !req.headers.origin)
          throw new Problem(403,'DIRECT_SCOPE_DENIED')
        confirmPayment(store,tool.binding,body.paidConsent)
      } else if (body.paidConsent) throw new Problem(409,'STALE_DECISION')
      return engine.decide(toolId, body.stateVersion, body.fingerprint, body.decision)
    })
    if (fresh) engine.signalDecision(receipt.runId, body.decision)
    return view(store.get(receipt.runId))
  })
  app.get('/api/runs/:id/final', async (req) => {
    const run = store.get(param(req))
    const p = readPrepared(store, run)
    let staleReason: string | undefined
    if (Date.now() >= Date.parse(p.review.expiresAt)) staleReason = 'APPROVAL_EXPIRED'
    else if (p.review.policyHash !== policy()) staleReason = 'POLICY_CHANGED'
    else if (run.state === 'waiting_approval') {
      try {
        await checkDisk(p.root, p.ours, p.repository)
      } catch (e) {
        staleReason = codeOf(e)
      }
    }
    return {
      ...p.review,
      patch: p.patch,
      state: run.state,
      stateVersion: run.stateVersion,
      root: p.root,
      staleReason,
    }
  })
  // Final selection can be visible while the origin check is still closing
  // the previous slot. Wait only for that exact version, outside the claim
  // transaction. Re-read the run and enforce all normal checks afterwards.
  const settleBeforePrepare = async (runId: string, version: number) => {
    const slot = engine.slots.get(runId)
    if (!slot || slot.decide || engine.stopped) return
    const run = store.get(runId)
    if (run.stateVersion === version && !run.receiptId &&
        ['waiting_selection', 'waiting_approval', 'review_blocked'].includes(run.state))
      await slot.done
  }
  const prepareTarget = (runId: string, body: ReturnType<typeof prepareInput.parse>) => {
    const r = store.get(runId)
    if (r.team) {
      ensure(
        !r.collected && !engine.stopped && !engine.slots.has(runId) && engine.slots.size < 4,
        'PREPARE_NOT_AVAILABLE',
      )
      assertCanvas(store, r, policy())
    } else {
      ensure(!body.candidate && !body.groupIds && !body.allGroups, 'TEAM_REQUIRED', 400)
      if (r.input.scope !== 'applicable') throw new Problem(403, 'PROPOSAL_ONLY')
      if (
        r.stateVersion !== body.stateVersion ||
        !['waiting_approval', 'review_blocked'].includes(r.state) ||
        engine.stopped ||
        engine.slots.has(runId) ||
        r.question ||
        !r.patchHash ||
        r.collected
      )
        throw new Problem(409, 'PREPARE_NOT_AVAILABLE')
    }
    return r
  }
  app.post('/api/runs/:id/prepare/preview', async (req) => {
    const body = prepareInput.parse(req.body)
    const runId = param(req)
    await settleBeforePrepare(runId, body.stateVersion)
    const run = prepareTarget(runId, body)
    if (run.team) return previewSelection(store, run, body)
    return {
      ...body, selectionAllowed: true, candidatePatchHash: run.patchHash,
      includedPaths: run.changed ?? [], excludedPaths: [], requiredPaths: run.changed ?? [],
      missingGroupIds: [], missingPaths: [], groups: [],
    }
  })
  app.post('/api/runs/:id/prepare', async (req) => {
    const body = prepareInput.parse(req.body)
    const runId = param(req)
    await settleBeforePrepare(runId, body.stateVersion)
    let selectionForTeam: ReturnType<typeof choice> | undefined
    const { fresh } = store.claim(key(req), 'prepare', runId, body, () => {
      const r = prepareTarget(runId, body)
      if (r.team) {
        selectionForTeam = choice(r, body)
        if (r.input.scope === 'applicable') engine.writer.registry.check(r.input.dir)
        return store.updateTeam(runId, {
          team: r.team,
          manualSelection:{
            candidate:selectionForTeam.candidate.id,attempt:selectionForTeam.candidate.attemptId,
            canDraft:!!features.canvas,
          },
          state: 'preparing',
          phase: 'prepare_requested',
          review: undefined,
          decisionHash: undefined,
          reason: undefined,
        })
      }
      engine.writer.registry.check(r.input.dir)
      return store.revise(runId, {
        state: 'preparing',
        phase: 'prepare_requested',
        review: undefined,
        decisionHash: undefined,
        reason: undefined,
      })
    })
    const run = store.get(runId)
    if (fresh && selectionForTeam)
      engine.start(run, undefined, undefined, { selection: { ...selectionForTeam, full: body.full } })
    else if (fresh) engine.start(run, { full: body.full })
    return view(run)
  })
  app.post('/api/runs/:id/apply', async (req) => {
    const runId = param(req)
    if (store.get(runId).input.scope !== 'applicable') throw new Problem(403, 'PROPOSAL_ONLY')
    if (engine.stopped) throw new Problem(409, 'STOPPING')
    const r = store.get(runId)
    if (r.team && r.state === 'waiting_approval') {
      assertCanvas(store, r, policy())
      await verifyResources(r, store)
    }
    return engine.writer.apply(key(req), runId, approveInput.parse(req.body))
  })
  app.get('/api/writes', async () => engine.writer.writes.list())
  app.post('/api/writes/:id/stop', async (req) => {
    leaseSchema.strictObject({}).parse(req.body)
    return engine.writer.writes.cancel(key(req), param(req))
  })
  app.get('/api/receipts/:id', async (req) => engine.writer.receipt(param(req)))
  app.get('/api/receipts/:id/inspect', async (req) => engine.writer.observe(param(req)))
  for (const action of ['undo', 'recover', 'confirm-kept'] as const) {
    app.post('/api/receipts/:id/' + action, async (req) => {
      if (engine.stopped) throw new Problem(409, 'STOPPING')
      const body = (action === 'undo' ? undoInput : recoverInput).parse(req.body)
      return engine.writer.restore(key(req), param(req), action, body)
    })
  }
  app.post('/api/runs/:id/exports', async (req) => {
    const body = exportInput.parse(req.body)
    const runId = param(req)
    const r = store.get(runId)
    const requestKey = key(req)
    const { fresh, receipt } = store.claim(requestKey, 'export', runId, body, () => {
      if (
        active.includes(r.state) ||
        !r.patchHash ||
        r.stateVersion !== body.stateVersion ||
        r.patchHash !== body.patchHash
      )
        throw new Problem(409, 'PROPOSAL_REQUIRED')
      return r
    })
    if (!fresh) return receipt
    try {
      const backup =
        body.kind === 'backup' && body.receiptId ? engine.writer.journal(body.receiptId) : undefined
      if (
        body.kind === 'backup' &&
        (!backup || backup.runId !== runId || !backup.backupHash || backup.backupHash !== body.backupHash)
      )
        throw new Problem(409, 'BACKUP_NOT_CONFIRMED')
      const data = backup
        ? await engine.writer.backupData(backup)
        : body.kind === 'patch'
          ? 'Base SHA-256 ' +
            r.input.expectedHash +
            '\nPatch SHA-256 ' +
            r.patchHash +
            '\n\n' +
            store.patch(runId)
          : JSON.stringify(
              {
                runId,
                route: r.route,
                actualModel: r.actualModel,
                session: r.hostSessionId,
                parent: r.parentId,
                delivery: r.delivery,
                contextHash: r.contextHash,
                scope: r.input.scope,
                base: r.input.expectedHash,
                patch: r.patchHash,
                candidate: r.candidateHash,
                files: r.changed,
                state: r.state,
                stateVersion: r.stateVersion,
                check: r.check,
                review: r.review,
                receiptId: r.receiptId,
                postTest: r.postTest,
                receipt: r.receiptId ? engine.writer.receipt(r.receiptId) : undefined,
                postReport:
                  r.receiptId && store.keys('post').includes(r.receiptId)
                    ? store.read('post', r.receiptId)
                    : undefined,
                original: r.original,
                reason: r.reason,
              },
              null,
              2,
            ) + '\n'
      const result = await exportFile({
        ...body,
        data,
        roots: [registryPath, ...store.list().map((r) => r.input.dir)],
        home,
      })
      return store.finishExport(requestKey, 'completed', result)
    } catch (e) {
      return store.finishExport(requestKey, 'failed', { error: codeOf(e) })
    }
  })
  for (const path of ['/api/events', '/api/runs/:id/events']) {
    app.get(path, async (req, reply) => {
      const runId = path.includes(':id') ? param(req) : undefined
      let after = Number((req.query as { after?: string }).after ?? 0)
      if (!Number.isSafeInteger(after) || after < 0) throw new Problem(400, 'INVALID_CURSOR')
      if (after > (runId ? store.get(runId).latestCursor : store.eventHighWater()))
        throw new Problem(409, 'STALE_CURSOR')
      if (req.headers.accept !== 'text/event-stream') return store.events(runId, after)
      reply.hijack()
      const stream = reply.raw
      stream.writeHead(200, { ...headers, 'content-type': 'text/event-stream' })
      stream.flushHeaders()
      let heartbeat = Date.now()
      const tick = () => {
        if (stream.destroyed || engine.stopped) return stream.end()
        if (stream.writableNeedDrain) return
        try {
          if (Date.now() - heartbeat >= 6000) {
            heartbeat = Date.now()
            if (!stream.write(': ping\n\n')) return
          }
          for (const e of store.events(runId, after)) {
            after = runId ? e.seq : e.globalId
            if (!stream.write('id: ' + after + '\ndata: ' + JSON.stringify(e) + '\n\n')) break
          }
        } catch {
          stream.end()
        }
      }
      const timer = setInterval(tick, 500)
      stream.once('close', () => clearInterval(timer))
      tick()
    })
  }
  app.get('/api/gc/preview', async (req) => {
    const days = Number((req.query as { days?: string }).days ?? 3)
    if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Problem(400, 'INVALID_DAYS')
    return previewCleanup(store, days, engine.writer.registry)
  })
  app.post('/api/gc', async (req) => {
    const body = cleanupInput.parse(req.body),
      requestKey = key(req)
    const { fresh, receipt } = store.claim(requestKey, 'gc', 'attempts', body, () => ({ id: '' }))
    if (!fresh) return receipt
    try {
      const result = await cleanAttempts(store, body.days, body.previewHash, engine.writer.registry)
      return store.finishExport(requestKey, 'completed', result)
    } catch (err) {
      return store.finishExport(requestKey, 'failed', { error: codeOf(err) })
    }
  })
  app.post('/api/shutdown', async (req) => {
    if (Object.keys(req.body as object).length) throw new Problem(400, 'INVALID_INPUT')
    engine.stopped = true
    setImmediate(shutdown)
    return { stopping: true }
  })
  const bots = features.bots
    ? new (optionalModule('./bots.ts') as typeof import('./bots.ts')).BotService(engine)
    : undefined
  bots?.register(app)
  const remote =
    features.remote && bots
      ? new (optionalModule('./remote.ts') as typeof import('./remote.ts')).Remote(app, engine, token, bots)
      : undefined
  if (remote && bots) bots.prune = () => remote.scope.prune()
  return Object.defineProperties(app, {
    remote: {
      get: () => {
        ensure(remote, 'EDITION_UNAVAILABLE', 403)
        return remote
      },
    },
    bots: {
      get: () => {
        ensure(bots, 'EDITION_UNAVAILABLE', 403)
        return bots
      },
    },
  }) as typeof app & {
    readonly remote: import('./remote.ts').Remote
    readonly bots: import('./bots.ts').BotService
  }
}

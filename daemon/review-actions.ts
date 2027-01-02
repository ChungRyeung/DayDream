// Shared after authentication. The local server and the native window use
// identical selection, final checks, write claims and recovery boundaries.
import { approveInput, Problem, recoverInput, undoInput, view, type Prepare } from '../shared/contracts.ts'
import { readPrepared, checkDisk, policy } from './review.ts'
import { features } from './edition.ts'
import { choice, ensure } from './team-plan.ts'
import { previewSelection } from './candidate-selection.ts'
import { verifyResources } from './flow-plan.ts'
import { assertCanvas } from './flow-guard.ts'
import { codeOf, type Engine } from './engine.ts'

export function reviewActions(engine: Engine) {
  const { store } = engine
  async function final(runId: string) {
    const run = store.get(runId)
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
  }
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
  const prepareTarget = (runId: string, body: Prepare) => {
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
  async function preview(runId: string, body: Prepare) {
    await settleBeforePrepare(runId, body.stateVersion)
    const run = prepareTarget(runId, body)
    if (run.team) return previewSelection(store, run, body)
    return {
      ...body, selectionAllowed: true, candidatePatchHash: run.patchHash,
      includedPaths: run.changed ?? [], excludedPaths: [], requiredPaths: run.changed ?? [],
      missingGroupIds: [], missingPaths: [], groups: [],
    }
  }
  async function prepare(runId: string, body: Prepare, key: string) {
    await settleBeforePrepare(runId, body.stateVersion)
    let selectionForTeam: ReturnType<typeof choice> | undefined
    const { fresh } = store.claim(key, 'prepare', runId, body, () => {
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
  }
  async function apply(runId: string, input: unknown, key: string) {
    if (store.get(runId).input.scope !== 'applicable') throw new Problem(403, 'PROPOSAL_ONLY')
    if (engine.stopped) throw new Problem(409, 'STOPPING')
    const r = store.get(runId)
    if (r.team && r.state === 'waiting_approval') {
      assertCanvas(store, r, policy())
      await verifyResources(r, store)
    }
    return engine.writer.apply(key, runId, approveInput.parse(input))
  }
  async function restore(id: string, action: 'undo' | 'recover' | 'confirm-kept', input: unknown, key: string) {
    if (engine.stopped) throw new Problem(409, 'STOPPING')
    const body = (action === 'undo' ? undoInput : recoverInput).parse(input)
    return engine.writer.restore(key, id, action, body)
  }
  return { final, preview, prepare, apply, restore }
}

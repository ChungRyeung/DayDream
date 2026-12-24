import { z } from '../shared/flow.ts'
import { Problem, type Run, looksSecret } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { requiresLocalInference } from './provider-policy.ts'
import type { Store } from './store.ts'
export type NativeTurn = {
  thread: string
  turn: string
  account: string
  steer: (text: string) => Promise<void>
}
type Binding = Omit<NativeTurn, 'steer'> & { scope: string }
type Active = { turn: string; steer: NativeTurn['steer']; busy: boolean }
const active = new WeakMap<Store, Map<string, Active>>()
function scope(run: Run) {
  const { dir, files, tests, scope, model } = run.input
  return hashBody([run.hostSessionId, run.route?.identity, dir, files, tests, scope, model])
}
export function nativeSession(store: Store, run: Run, signal: AbortSignal, validate: () => void) {
  if (
    !run.input.nativeCodex ||
    !run.hostSessionId ||
    run.route?.provider !== 'codex' ||
    !run.input.model ||
    requiresLocalInference(run.input) ||
    run.input.localOnly ||
    run.team ||
    process.env.DAYDREAM_CODEX_LIVE !== '1'
  )
    throw new Problem(403, 'NATIVE_SCOPE_DENIED')
  const pin = scope(run)
  const previous = run.parentId ? store.find<Binding>('native-binding', run.parentId) : undefined
  if (run.parentId) {
    const parent = store.get(run.parentId)
    if (
      !previous ||
      previous.scope !== pin ||
      previous.thread !== parent.sessionId ||
      parent.delivery !== 'completed' ||
      parent.state === 'failed' ||
      parent.state === 'cancelled' ||
      parent.steering?.some((x) => x.status !== 'accepted')
    )
      throw new Problem(409, 'NATIVE_RESUME_BLOCKED')
  }
  const turns = active.get(store) ?? new Map<string, Active>()
  active.set(store, turns)
  const close = () => turns.delete(run.id)
  signal.addEventListener('abort', close, { once: true })
  return {
    resume: previous?.thread,
    expectedAccount: previous?.account,
    expectedPreviousTurn: previous?.turn,
    onStart: ({ account, turn, thread, steer }: NativeTurn) => {
      signal.throwIfAborted()
      if (previous && (previous.thread !== thread || previous.account !== account))
        throw new Problem(409, 'NATIVE_RESUME_BLOCKED')
      store.save('native-binding', run.id, { account, thread, turn, scope: pin })
      turns.set(run.id, {
        turn,
        busy: false,
        steer: async (text) => {
          signal.throwIfAborted()
          validate()
          await steer(text)
        },
      })
    },
    close: () => {
      signal.removeEventListener('abort', close)
      close()
    },
  }
}
const change = z.strictObject({
  stateVersion: z.number().int().positive(),
  text: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine(
      (s) =>
        s.isWellFormed() &&
        !looksSecret(s) &&
        !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(s),
    ),
})
export async function steerNative(store: Store, id: string, key: string, raw: unknown) {
  const input = change.parse(raw)
  const turn = active.get(store)?.get(id)
  if (requiresLocalInference()) throw new Problem(403, 'LOCAL_INFERENCE_REQUIRED')
  const claim = store.claim(key, 'codex-steer', id, input, () => {
    const r = store.get(id)
    if (
      !turn ||
      turn.busy ||
      !r.input.nativeCodex ||
      r.state !== 'running' ||
      r.paused ||
      r.editLease ||
      r.delivery !== 'accepted' ||
      r.stateVersion !== input.stateVersion ||
      (r.steering?.length ?? 0) >= 8 ||
      r.steering?.some((x) => x.status !== 'accepted') ||
      store.find<Binding>('native-binding', id)?.turn !== turn.turn
    )
      throw new Problem(409, 'STALE_TURN')
    return { id }
  })
  if (!claim.fresh) return store.get(id)
  if (!turn) throw new Problem(409, 'STALE_TURN')
  turn.busy = true
  const row = { key, hash: hashBody(input.text), at: new Date().toISOString() }
  const update = (status: 'sending' | 'accepted' | 'unknown') => {
    const r = store.get(id)
    const steering = [...(r.steering ?? []).filter((v) => v.key !== key), { ...row, status }]
    store.advance(id, { steering })
  }
  try {
    update('sending')
    await turn.steer(input.text)
    update('accepted')
  } catch {
    update('unknown')
    throw new Problem(409, 'STEER_UNKNOWN')
  } finally {
    turn.busy = false
  }
  return store.get(id)
}

import type { Store } from './store.ts'
import { looksSecret, type Run } from '../shared/contracts.ts'
import type { Profile } from './provider-types.ts'
import type { resolveResources } from './resources.ts'
type Resources = Awaited<ReturnType<typeof resolveResources>>
type Binding = { resources: Resources }
export function resourceProof(r: Resources) {
  return {
    fingerprint: r.fingerprint,
    skills: r.skills.map(({ id, name, source, version, compatibility, fingerprint }) => ({
      id,
      name,
      source,
      version,
      compatibility,
      fingerprint,
    })),
    hooks: r.hooks.map(({ id, name, event, source, policy, order, fingerprint }) => ({
      id,
      name,
      event,
      source,
      policy,
      order,
      fingerprint,
    })),
  }
}
type Evidence = Record<string, ReturnType<typeof resourceProof>>
export function roleProof(store: Store, id: string) {
  return store.find<Evidence>('role-resources', id) ?? {}
}
export function rememberBindings(store: Store, r: Run, bindings: Record<string, Binding>) {
  const prior = r.parentId ? roleProof(store, r.parentId) : {}
  const proof: Evidence = Object.create(null)
  for (const role of Object.values(r.team?.roles ?? {})) {
    const binding = Object.hasOwn(bindings, role.id) ? bindings[role.id] : undefined
    const p = binding
      ? resourceProof(binding.resources)
      : role.sourceAttempt && Object.hasOwn(prior, role.id)
        ? prior[role.id]
        : undefined
    if (p && p.fingerprint === role.resourceHash) proof[role.id] = p
  }
  store.save('role-resources', r.id, proof)
}

type Success = {
  at: string
  model?: string
  version: string | null
  kind: string
  localOnly: boolean
  auth: string
}
// This is historical evidence of a reply, never a grant or eligibility check.
export function recordReply(
  store: Store,
  p: Profile,
  model: string | undefined,
  kind: string,
  localOnly = false,
) {
  if (p.version === 'fixture' || p.provider === 'manual') return
  const data: Success = {
    at: new Date().toISOString(),
    version: p.version,
    kind,
    auth: p.auth,
    localOnly,
    model: model && model.length < 256 && !looksSecret(model) ? model : undefined,
  }
  store.save('provider-reply', p.profileId, data)
}
export function lastReply(store: Store, id: string) {
  return store.find<Success>('provider-reply', id)
}

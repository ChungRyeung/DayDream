import {execution,m6} from './rust-host.ts'
import { features } from './edition.ts'
import {
  researchModel,
  requiresLocalInference,
  requireLocalModel,
  requireVerifiedLocal,
  guardClaudeWorkspace,
} from './provider-policy.ts'
import { isPaid, paidProfiles, Problem, looksSecret, type RunInput, type Run } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { directProfile, directEnabled, requestDirect } from './direct-api.ts'
import { doctorCodex, requestCodex } from './codex.ts'
import { probeCloud, requestCloud } from './cloud.ts'
import { probeLocal, requestLocal } from './local-models.ts'
import { isolatedEnabled, isolatedProfile, requestIsolated } from './isolated-provider.ts'
import type { Profile, Provider, ProviderRequest, Proposal } from './provider-types.ts'

export const ids: Record<Provider, string> = {
  codex: 'codex.chatgpt.text.v1',
  ...paidProfiles,
  claude: 'claude.login.text.v1',
  gemini: 'gemini.login.text.v1',
  ollama: 'ollama.local.v1',
  lmstudio: 'lmstudio.local.v1',
  isolated: 'isolated.docker.v1',
  manual: 'manual.handoff.v1',
  antigravity: 'antigravity.manual.v1',
}
const names = Object.keys(ids) as Provider[]
export const isLocal = (name: Provider) => name === 'ollama' || name === 'lmstudio' || name === 'isolated'
export function recipient(input: Pick<RunInput, 'provider' | 'profile' | 'localOnly'>) {
  const provider = input.provider ?? (input.profile ? names.find((p) => ids[p] === input.profile) : 'codex')
  if (!provider || (input.profile && input.profile !== ids[provider]))
    throw new Problem(400, 'PROFILE_MISMATCH')
  if (!features.teams && provider !== 'codex') throw new Problem(403, 'EDITION_UNAVAILABLE')
  if (input.localOnly && !isLocal(provider)) throw new Problem(403, 'LOCAL_ONLY_REQUIRED')
  return provider
}
async function probe(provider: Provider): Promise<Profile> {
  const common = {
    provider,
    profileId: ids[provider],
    version: null,
    local: isLocal(provider),
    models: [],
    auth: 'unknown',
  }
  try {
    switch (provider) {
      case 'anthropic-api':
      case 'gemini-api':
      case 'xai-api':
      case 'openai-api':
        return directProfile(provider)
      case 'codex': {
        const cli = await doctorCodex()
        const requested = features.pc && process.env.DAYDREAM_CODEX_LIVE === '1' && cli.available
        const stamp = requested
          ? await (await import('./codex-live.ts')).checkLiveHome(process.env).catch(() => undefined)
          : undefined
        return {
          ...common,
          ...cli,
          nativeSession: !!stamp,
          ...(stamp ? { nativeStamp: stamp } : requested ? { nativeReason: 'CODEX_LIVE_CONFIG' } : {}),
        }
      }
      case 'claude':
      case 'gemini':
        return await probeCloud(provider)
      case 'ollama':
      case 'lmstudio':
        return await probeLocal(provider)
      case 'isolated':
        return await isolatedProfile()
      case 'manual':
        return { ...common, mode: 'manual_handoff', auth: 'pc', available: true, reasons: [] }
      case 'antigravity':
        return { ...common, mode: 'manual_only', available: false, reasons: ['ANTIGRAVITY_MANUAL_ONLY'] }
    }
  } catch (e) {
    const code = (e as Error)?.message
    return { ...common, available: false, reasons: [/^[A-Z0-9_]{1,64}$/.test(code) ? code : 'PROBE_FAILED'] }
  }
}
export async function diagnostics(provider?: Provider, localOnly = false) {
  if (requiresLocalInference()) {
    if (provider && (!isLocal(provider)||provider==='isolated')) throw new Problem(403, 'LOCAL_INFERENCE_REQUIRED')
    localOnly = true
  }
  if (provider) recipient({ provider, localOnly })
  return Promise.all(
    (provider
      ? [provider]
      : names.filter(
          (p) =>
            (features.teams || p === 'codex') &&
            (p!=='isolated'||(features.pc&&isolatedEnabled()&&!requiresLocalInference())) &&
            (!isPaid(p) || directEnabled(p)) &&
            (!localOnly || isLocal(p)),
        )
    ).map(async (p) => {
      const profile = await probe(p)
      if (isLocal(p)) {
        const blocked = new Set([
          ...profile.models.filter(researchModel),
          ...(Array.isArray(profile.researchModels) ? profile.researchModels : []),
        ])
        if (blocked.size) {
          profile.researchModels = [...blocked]
          profile.models = profile.models.filter((model) => !blocked.has(model))
          if (Array.isArray(profile.verifiedModels))
            profile.verifiedModels = profile.verifiedModels.filter((model) => !blocked.has(model))
          if (!profile.models.length) {
            profile.available = false
            profile.reasons = ['RESEARCH_MODEL_RESTRICTED', ...profile.reasons]
          }
        }
      }
      if (localOnly && !profile.localOnlyVerified) profile.available = false
      return {
        ...profile,
        support: profile.available
          ? p === 'manual'
            ? 'manual'
            : 'proposal'
          : profile.reasons.some((r) => r.endsWith('_NOT_FOUND'))
            ? 'missing'
            : profile.mode === 'manual_only'
              ? 'manual_only'
              : 'blocked',
        resume: profile.nativeSession ? 'codex_opt_in' : 'host_checkpoint',
        currentTurnSteering: !!profile.nativeSession,
      }
    }),
  )
}
export async function resolveRoute(input: RunInput, simulation = false) {
  const provider = recipient(input)
  const restricted = requiresLocalInference(input)
  if (restricted) requireLocalModel(provider, input.model)
  if (provider==='isolated' && (!features.pc || !input.localOnly || input.hooks?.length ||
      input.localSteps || input.nativeCodex || ('outputTokens' in input && input.outputTokens) ||
      ('effort' in input && input.effort))) throw new Problem(403,'ISOLATED_SCOPE_DENIED')
  if (provider === 'claude') guardClaudeWorkspace(input)
  if (isLocal(provider) && researchModel(input.model)) throw new Problem(403, 'RESEARCH_MODEL_RESTRICTED')
  if (provider === 'antigravity') throw new Problem(409, 'ANTIGRAVITY_MANUAL_ONLY')
  const { model } = input
  if (isPaid(provider)) {
    if (!directEnabled()) throw new Problem(403, 'DIRECT_API_DISABLED')
    const canvas = input.recipe==='canvas' && features.pc && process.env.DAYDREAM_CANVAS_API==='1' &&
      !restricted && !input.localOnly && !input.hooks?.length && !input.localSteps &&
      !!input.graph?.costPlan && input.graph.nodes.some(n=>n.kind==='Agent' &&
        n.config.provider===provider && n.config.model===model)
    if ((!canvas && input.recipe !== 'single') || input.team || input.session || input.automation || !model)
      throw new Problem(403, 'DIRECT_SCOPE_DENIED')
  }
  if (model && looksSecret(model)) throw new Problem(400, 'SECRET_DETECTED')
  if (isLocal(provider) && !model) throw new Problem(400, 'MODEL_REQUIRED')
  if (provider === 'manual' && (model || input.skills?.length || input.hooks?.length))
    throw new Problem(400, 'MANUAL_FILES_ONLY')
  const profile: Profile =
    simulation && provider !== 'manual' && !isPaid(provider)
      ? {
          provider,
          profileId: ids[provider],
          local: isLocal(provider),
          available: true,
          version: 'fixture',
          auth: 'fixture',
          localOnlyVerified: isLocal(provider),
          verifiedModels: model ? [model] : [],
          models: model ? [model] : [],
          reasons: [],
        }
      : await probe(provider)
  if (!profile.available) throw new Problem(409, profile.reasons[0] ?? 'PROFILE_UNAVAILABLE')
  if (input.nativeCodex && !simulation && !profile.nativeSession)
    throw new Problem(409, profile.nativeReason ? 'CODEX_LIVE_CONFIG' : 'NATIVE_SCOPE_DENIED')
  if (restricted) requireVerifiedLocal(profile, model)
  if (Array.isArray(profile.researchModels) && profile.researchModels.includes(model))
    throw new Problem(403, 'RESEARCH_MODEL_RESTRICTED')
  if (profile.provider !== provider || profile.profileId !== ids[provider])
    throw new Problem(409, 'PROFILE_CHANGED')
  if (model && !profile.models.includes(model)) throw new Problem(409, 'UNSUPPORTED_MODEL')
  if (
    input.localOnly &&
    (!profile.localOnlyVerified ||
      !Array.isArray(profile.verifiedModels) ||
      !profile.verifiedModels.includes(model))
  )
    throw new Problem(409, 'LOCAL_ONLY_UNVERIFIED')
  const { profileId, auth, version, executable, fingerprint } = profile
  const identity = hashBody({ provider, profileId, auth, version, executable, model, fingerprint,
    ...(input.nativeCodex ? { nativeStamp: profile.nativeStamp } : {}) })
  const route: NonNullable<Run['route']> = {
    provider,
    profile: profileId,
    auth,
    version,
    identity,
    model,
    localOnly: !!input.localOnly,
    mode: profile.mode ?? 'text_proposal',
  }
  return { profile, route }
}
export async function dispatch(profile: Profile, request: ProviderRequest): Promise<Proposal> {
  request.signal.throwIfAborted()
  const restricted = requiresLocalInference() || ['bot-chat', 'bot-memory'].includes(request.task ?? '')
  if (restricted) {
    requireVerifiedLocal(profile, request.model)
    request = { ...request, localOnly: true }
  }
  if (
    isLocal(profile.provider) &&
    (researchModel(request.model) ||
      (Array.isArray(profile.researchModels) && profile.researchModels.includes(request.model)))
  )
    throw new Problem(403, 'RESEARCH_MODEL_RESTRICTED')
  if (request.localOnly && (!isLocal(profile.provider) || !profile.localOnlyVerified))
    throw new Problem(403, 'LOCAL_ONLY_REQUIRED')
  if(m6&&!isPaid(profile.provider)){
    const chosen=await execution<string>('provider',{provider:profile.provider,auth:profile.auth,available:profile.available,
      localOnly:!!request.localOnly,verified:!!profile.localOnlyVerified,direct:false,authorized:false,unattended:restricted})
    if(chosen!==profile.provider)throw new Problem(409,'PROFILE_CHANGED')
    request.signal.throwIfAborted()
  }
  switch (profile.provider) {
    case 'anthropic-api':
    case 'gemini-api':
    case 'xai-api':
    case 'openai-api':
      return requestDirect(profile, request)
    case 'codex':
      return requestCodex({ ...request, expectedProfile: profile })
    case 'claude':
    case 'gemini':
      return requestCloud(profile, request)
    case 'ollama':
    case 'lmstudio':
      return requestLocal(profile, request)
    case 'isolated':
      return requestIsolated(profile, request)
    default:
      throw new Problem(409, 'MANUAL_HANDOFF_REQUIRED')
  }
}

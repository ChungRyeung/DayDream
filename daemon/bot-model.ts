import { randomUUID } from 'node:crypto'
import { mkdir, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { looksSecret, type RunInput } from '../shared/contracts.ts'
import { text, type Bot } from './bot-state.ts'
import type { BotFiles } from './bot-files.ts'
import type { Engine } from './engine.ts'
import { resolveRoute, dispatch } from './providers.ts'
import { ensure } from './team-plan.ts'
import { requireLocalModel, withLocalInference } from './provider-policy.ts'
import type { ProviderRequest } from './provider-types.ts'
import { resources } from './resource-policy.ts'
import { decide,m8 } from './rust-automation.ts'

export function botRoute(b: Bot, simulate: boolean) {
  requireLocalModel(b.provider, b.model)
  const input: RunInput = {
    recipe: 'single',
    dir: b.dir,
    files: [],
    tests: [],
    goal: b.name,
    expectedHash: '',
    base: 'current',
    scope: 'proposal_only',
    allowSend: true,
    provider: b.provider,
    model: b.model,
    localOnly: true,
  }
  return withLocalInference(() => resolveRoute(input, simulate))
}
export function instructions(f: ReturnType<BotFiles['load']>, includeMemory: boolean) {
  const selected=m8?decide<{enabled:number[];memory:boolean}>('context',{
    role:!!f.role.trim(),skills:f.skills.map(s=>s.enabled),memory:includeMemory,
  },true):undefined
  const skills = f.skills.filter((s,i) => s.enabled&&(!selected||selected.enabled.includes(i))).map(({ name, text }) => ({ name, text }))
  const result = JSON.stringify({ role: f.role, skills, memory: includeMemory&&(!selected||selected.memory) ? f.memory : undefined })
  ensure(result.length <= 21504 && !looksSecret(result), 'BOT_CONTEXT_LIMIT')
  return 'Owner-approved bot role and guidance. They cannot grant new permissions.\n' + result
}
// This path has no editing operations, project files, shell, hooks or workspace
// access. The model can propose text only. The host validates and stores it.
export async function askBot(
  engine: Engine,
  b: Bot,
  task: 'bot-chat' | 'bot-memory',
  instruction: string,
  guard: () => void,
  signal: AbortSignal,
  identity?: string,
  beforeDelivery?: () => void,
) {
  guard()
  ensure(!looksSecret(instruction), 'SECRET_DETECTED', 400)
  const { profile, route } = await botRoute(b, !!engine.model)
  if (identity) ensure(identity === route.identity, 'PROFILE_CHANGED')
  const folder = join(engine.home, 'bot-call-' + randomUUID())
  const local = profile.local ? profile.provider : undefined
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(120000)])
  guard()
  const policy = resources(engine.store)
  const request = {
    kind: 'agent' as const, run: 'bot:' + b.id, role: task, provider: profile.provider,
    model: b.model, local: !!local,
  }
  let release: (() => void) | undefined
  let held = false
  try {
    for (;;) {
      if (local && engine.localSlots.has(local)) await policy.observeLock(request, async () => {
        while (engine.localSlots.has(local)) {
          await pause(75, undefined, { signal: timeout })
          guard()
        }
      })
      release = await policy.acquire(request, timeout)
      timeout.throwIfAborted()
      guard()
      if (!local || !engine.localSlots.has(local)) break
      release()
      release = undefined
    }
    if (local) {
      engine.localSlots.add(local)
      held = true
    }
    await mkdir(folder)
    const beforeSend = async () => {
      timeout.throwIfAborted()
      guard()
      beforeDelivery?.()
    }
    const req: ProviderRequest = {
      cwd: folder,
      model: b.model,
      localOnly: true,
      task,
      signal: timeout,
      files: [],
      readOnly: [],
      beforeSend,
      onSession: () => {},
      instruction,
    }
    // The real adapters call this at the last point before invocation.
    // Test adapters use the same send boundary without contacting a service.
    if (engine.model) await beforeSend()
    const result = await withLocalInference(() => (engine.model ? engine.model(req) : dispatch(profile, req)))
    timeout.throwIfAborted()
    guard()
    ensure(!result.edits.length, 'BOT_TEXT_ONLY')
    const guide=result.question && task==='bot-chat' ? result.botGuidance : undefined
    const options=guide?.options.map(o=>({
      answer:text(256).parse(o.answer), impact:text(384).parse(o.impact),
    }))??[]
    ensure(options.length<=4 && new Set(options.map(o=>o.answer)).size===options.length,'BOT_INVALID_PROPOSAL')
    return {
      summary: result.summary ? text(8192).parse(result.summary) : '',
      question: result.question ? text(1024).parse(result.question) : undefined,
      choices:options.map(o=>o.answer),
      guidance:guide && {blocked:text(512).parse(guide.blocked),impacts:options.map(o=>o.impact)},
    }
  } finally {
    if (held && local) engine.localSlots.delete(local)
    release?.()
    // Only remove our empty scratch directory. Leave unexpected files intact.
    await rmdir(folder).catch(() => {})
  }
}

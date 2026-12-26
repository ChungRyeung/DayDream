import { randomUUID } from 'node:crypto'
import { z } from '../shared/flow.ts'
import { id } from '../shared/contracts.ts'
import type { Store } from './store.ts'
import { bot, rule, text, positive, item, itemState, type Item } from './bot-state.ts'
import { ensure } from './team-plan.ts'

const bucket = 'personal-bot-goals-v1'
const change = z.strictObject({
  revision: z.number().int().nonnegative(),
  generation: positive,
  action: z.enum([
    'new',
    'add',
    'remove',
    'up',
    'down',
    'dispatch',
    'archive',
    'restore',
    'retry',
    'reconfirm',
    'assign',
  ]),
  goal: id.optional(),
  step: id.optional(),
  title: text(128).optional(),
  criteria: text(400).optional(),
  due: z.iso.date().optional(),
  ruleId: id.optional(),
  ruleVersion: positive.optional(),
})
type Step = {
  id: string
  title: string
  ruleId?: string
  ruleVersion?: number
  sent?: string
  previous?: string[]
}
type Goal = {
  id: string
  title: string
  criteria: string
  due?: string
  generation: number
  steps: Step[]
  archived: boolean
  createdAt: string
}
type Plan = { revision: number; goals: Goal[] }
export function botRoadmap(s: Store, key: string): Plan {
  return s.find<Plan>(bucket, key) ?? { revision: 0, goals: [] }
}
// Called only inside the existing PC bot mutation receipt. Plans never authorize
// inference. Each dispatch reuses the existing local queue / rule checks.
export function reviseRoadmap(s: Store, key: string, raw: unknown, submit: (input: unknown) => Item) {
  const x = change.parse(raw),
    b = bot(s, key),
    p = botRoadmap(s, key)
  ensure(p.revision === x.revision && b.generation === x.generation, 'STALE_VERSION')
  if (x.action === 'new') {
    ensure(x.title && x.criteria && p.goals.length < 80, 'INVALID_BOT_TASK', 400)
    p.goals.unshift({
      id: randomUUID(),
      title: x.title,
      criteria: x.criteria,
      generation: b.generation,
      due: x.due,
      steps: [],
      archived: false,
      createdAt: new Date().toISOString(),
    })
  } else {
    const g = p.goals.find((v) => v.id === x.goal)
    ensure(g, 'INVALID_BOT_TASK', 400)
    if (x.action === 'archive' || x.action === 'restore') g.archived = x.action === 'archive'
    else {
      ensure(!g.archived, 'INVALID_BOT_TASK', 400)
      if (x.action === 'reconfirm') {
        ensure(!b.paused && g.generation !== b.generation, 'STALE_VERSION')
        g.generation = b.generation
      } else if (x.action === 'add' || x.action === 'assign') {
        ensure(g.generation === b.generation, 'BOT_PROJECT_CHANGED')
        let r
        if (x.ruleId) {
          r = rule(s, x.ruleId)
          ensure(
            r.botId === key &&
              r.version === x.ruleVersion &&
              r.enabled &&
              !['event', 'memory'].includes(r.config.kind),
            'BOT_RULE_UNAVAILABLE',
          )
        }
        if (x.action === 'add') {
          ensure(x.title && g.steps.length < 60, 'INVALID_BOT_TASK', 400)
          g.steps.push({ id: randomUUID(), title: x.title, ruleId: r?.id, ruleVersion: r?.version })
        } else {
          const pending = g.steps.find((v) => v.id === x.step)
          ensure(pending && !pending.sent, 'STALE_VERSION')
          pending.ruleId = r?.id
          pending.ruleVersion = r?.version
        }
      } else {
        const i = g.steps.findIndex((step) => step.id === x.step)
        const step = g.steps[i]
        ensure(step, 'INVALID_BOT_TASK', 400)
        if (x.action === 'retry') {
          ensure(step.sent && itemState(s, item(s, key, step.sent)) === 'waiting', 'INVALID_BOT_TASK')
          ensure((step.previous?.length ?? 0) < 12, 'BOT_QUEUE_LIMIT')
          ;(step.previous ??= []).push(step.sent)
          delete step.sent
        } else {
          ensure(!step.sent, 'STALE_VERSION')
          if (x.action === 'remove') g.steps.splice(i, 1)
          else if (x.action === 'dispatch') {
            ensure(g.generation === b.generation, 'BOT_PROJECT_CHANGED')
            ensure(g.steps.find((v) => !v.sent)?.id === step.id, 'INVALID_BOT_TASK', 400)
            if (step.ruleId) {
              const r = rule(s, step.ruleId)
              ensure(
                r.botId === key && r.version === step.ruleVersion && r.version === x.ruleVersion,
                'BOT_RULE_UNAVAILABLE',
              )
            }
            step.sent = submit({
              title: step.title,
              text: g.title + '\n' + step.title,
              criteria: g.criteria,
              ruleId: step.ruleId,
              askModel: !step.ruleId,
            }).id
          } else {
            const next = i + (x.action === 'up' ? -1 : 1)
            ensure(g.steps[next] && !g.steps[next].sent, 'INVALID_BOT_TASK', 400)
            ;[g.steps[i], g.steps[next]] = [g.steps[next], g.steps[i]]
          }
        }
      }
    }
  }
  p.revision++
  s.save(bucket, key, p)
  return { revision: p.revision }
}

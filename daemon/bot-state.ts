import { protectedWorkRoot } from './attempt-space.ts'
import { m8,decide,notify } from './rust-automation.ts'
import { isolateProject } from './rust-host.ts'
import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { relative, isAbsolute } from 'node:path'
import { active, assignment, clean, looksSecret, type Run } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { z } from '../shared/flow.ts'
import { registryPath } from './ownership.ts'
import { checkedDirectory } from './workspace.ts'
import { ensure } from './team-plan.ts'
import { getFlow } from './flow-library.ts'
import { requireLocalGraph, requireLocalModel } from './provider-policy.ts'
import type { Store } from './store.ts'
import type { BotEvent, GithubSource } from './bot-events.ts'

export const positive = z.number().int().positive()
export const text = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine((v) => !looksSecret(v) && clean(v) === v, 'UNSAFE_TEXT')
export const identity = z.strictObject({
  name: text(64),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  dir: z.string().min(1).max(2048),
  provider: assignment.shape.provider,
  model: assignment.shape.model,
})
export const settings = identity.extend({
  mode: z.enum(['ask', 'allow_bot_edit']).default('ask'),
  localOnly: z.boolean().default(false),
  shared: z.boolean().default(false),
})
export type Bot = z.infer<typeof settings> & {
  id: string
  version: number
  generation: number
  paused: boolean
  project: string
  createdAt: string
  sequence: number
}
export const botKind = 'personal-bot',
  ruleKind = 'bot-rule',
  itemKind = 'bot-item'
export const iso = (at = Date.now()) => new Date(at).toISOString()
export type Question = {
  text: string
  choices: string[]
  guidance?: { blocked: string; impacts: string[] }
  node?: string
  deadline?: string
  decisionId?: string
  device?: string
}
export function reopenQuestion(q:Question):Question {
  return {text:q.text,choices:q.choices,node:q.node,guidance:q.guidance}
}
export type Item = {
  id: string
  botId: string
  version: number
  createdAt: string
  private: boolean
  title: string
  text: string
  criteria: string
  status: 'needs_response' | 'running' | 'waiting' | 'done'
  runId?: string
  ruleId?: string
  ruleVersion?: number
  reason?: string
  response?: string
  question?: Question
  answer?: string
  turns?: { question: string; answer: string }[]
  lastDecision?: string
  answers?: Record<string, string>
  generation: number
  type: 'task' | 'chat' | 'flow' | 'memory'
  proposal?: string
  proposalThroughSeq?: number
  conversationIds?: string[]
  filesVersion?: number
  event?: BotEvent
  seq?: number
  recordedAt?: string
  source?: string
  pending?: boolean
  files?: string[]
}
export type Config = {
  kind: 'cron' | 'interval' | 'checkup' | 'event' | 'memory'
  flowId?: string
  version?: number
  timeZone: string
  dailyLimit: number
  precheck: 'always' | 'changed' | 'tests' | 'failed_tests' | 'registered'
  condition?:string
  dailyCalls?:number
  wonPerHour?:number
  eventType?: BotEvent['eventType']
  cron?: string
  minutes?: number
  repo?: string
  useMemory: boolean
}
export type Entry = {
  id: string
  version: number
  generation: number
  source: string
  at: string
  scheduledAt: string
  status: 'queued' | 'pending' | 'skipped' | 'launched' | 'failed' | 'unknown' | 'success' | 'needs_response'
  runId?: string
  itemId?: string
  reason?: string
  event?: BotEvent
  replayOf?: string
  reservedCalls?:number
  startedAt?:string
  elapsedMs?:number
  wonPerHour?:number
  launchKey?: string
  definition?: number
}
export type Rule = {
  tzdb?:string
  id: string
  botId: string
  config: Config
  version: number
  enabled: boolean
  name: string
  pin: string
  digest: string
  localOnly: boolean
  start: number
  nextAt: number
  day: string
  count: number
  reservedCalls?:number
  logs: Entry[]
  reason?: string
  lastRun?: string
  waiting?: string
  source?: GithubSource
  cursor?: string
  memorySeq?: number
  definition: number
}
export const bot = (s: Store, key: string) => s.read<Bot>(botKind, key)
export const rule = (s: Store, key: string) => s.read<Rule>(ruleKind, key)
export function item(s: Store, botId: string, key: string) {
  const i = s.read<Item>(itemKind, key)
  ensure(i.botId === botId, 'BOT_ITEM_NOT_FOUND', 404)
  return i
}
export const bots = (s: Store) => s.keys(botKind).map((k) => bot(s, k))
export const rules = (s: Store, botId: string) =>
  s
    .keys(ruleKind)
    .map((k) => rule(s, k))
    .filter((r) => r.botId === botId)
export const items = (s: Store, botId: string) =>
  s
    .keys(itemKind)
    .map((k) => s.read<Item>(itemKind, k))
    .filter((i) => i.botId === botId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
export function saveRule(s: Store,r: Rule){
  s.save(ruleKind,r.id,r)
  if(m8)notify(s,'bot')
}
export function saveBot(s: Store,b: Bot){
  s.save(botKind,b.id,b)
  if(m8)notify(s,'bot')
}
export function saveItem(s: Store, i: Item, conversation = false) {
  if (conversation) {
    const b = bot(s, i.botId)
    i.seq = ++b.sequence
    i.recordedAt = iso()
    saveBot(s, b)
  }
  i.version++
  s.save(itemKind, i.id, i)
  if(m8)notify(s,'bot')
  return i
}
export function newItem(
  b: Bot,
  fields: Pick<Item, 'type' | 'title' | 'text' | 'criteria'> & Partial<Item>,
): Item {
  return {
    id: randomUUID(),
    botId: b.id,
    version: 0,
    private: b.localOnly,
    generation: b.generation,
    createdAt: iso(),
    status: 'waiting',
    ...fields,
  }
}
export function projectPin(path: string) {
  ensure(!protectedWorkRoot(path),'BOT_PROJECT_PRIVATE',403)
  if(m8)isolateProject(path)
  const st = lstatSync(path, { bigint: true })
  ensure(st.isDirectory() && !st.isSymbolicLink(), 'BOT_PROJECT_CHANGED')
  return hashBody([path, st.dev.toString(), st.ino.toString(), st.birthtimeNs.toString()])
}
export async function projectRoot(home: string, path: string) {
  ensure(isAbsolute(path), 'BOT_PROJECT_REQUIRED', 400)
  const root = await checkedDirectory(path)
  ensure(!protectedWorkRoot(root),'BOT_PROJECT_PRIVATE',403)
  if(m8)isolateProject(root)
  for (const rel of [
    relative(home, root),
    relative(root, home),
    relative(registryPath, root),
    relative(root, registryPath),
  ])
    ensure(rel === '..' || /^\.\.[\\/]/.test(rel) || isAbsolute(rel), 'BOT_PROJECT_PRIVATE', 403)
  return root
}
// localOnly also controls phone sharing and event sources. Model traffic has
// the narrower local-inference policy even when the owner enables sharing.
export function assertRuleModels(s: Store, b: Bot, c: Config) {
  requireLocalModel(b.provider, b.model)
  if (c.kind === 'memory') return
  const { graph } = getFlow(s, c.flowId!, c.version!)
  requireLocalGraph(graph)
  ensure(!b.localOnly || graph.localOnly, 'LOCAL_ONLY')
  ensure(c.kind !== 'event' || !graph.localOnly, 'LOCAL_ONLY')
}
export function assertBot(s: Store, botId: string, generation: number, ruleId?: string, version?: number) {
  const b = bot(s, botId)
  if(m8){
    // Re-read both records at every barrier, including after awaited model
    // work. The pure decision key includes the generation and both revisions.
    const r=ruleId?rule(s,ruleId):undefined
    decide('access',{bot:botId,paused:b.paused,generation:b.generation,expected:generation,
      rule:r&&{bot:r.botId,version:r.version,expected:version,enabled:r.enabled}},true)
  }else ensure(!b.paused && b.generation === generation, 'BOT_PAUSED')
  requireLocalModel(b.provider, b.model)
  ensure(projectPin(b.dir) === b.project, 'BOT_PROJECT_CHANGED')
  if (ruleId) {
    const r = rule(s, ruleId)
    ensure(r.botId === botId && r.version === version && r.enabled, 'BOT_RULE_PAUSED')
    assertRuleModels(s, b, r.config)
  }
  return b
}
export function guardTrigger(s: Store, t: NonNullable<Run['input']['automation']>) {
  if (t.botId) assertBot(s, t.botId, t.generation!, t.id, t.revision)
}
export const busy = (r: Run) =>
  active.includes(r.state) ||
  ['applying', 'waiting_selection', 'waiting_approval', 'reject_pending', 'recovery_required'].includes(
    r.state,
  )
// Keep the queue entry, identifiers and report. Only suppress a routine
// read-only completion when there is positive evidence of no new findings.
export function quietReport(r:Run){
  if(!r.input.automation?.checkup||!r.input.automation.botId||r.input.scope!=='read_only'||
    r.state!=='report_ready'||r.question||r.reason||!r.team)return false
  const roles=Object.values(r.team.roles).filter(x=>x.reason!=='BRANCH_NOT_SELECTED')
  if(!roles.length || roles.some(x=>x.state!=='completed'||x.question||x.reason))return false
  const reports=r.team.reviews
  if(reports.some(x=>x.findings.length||x.verdict!=='approved'||x.reason))return false
  if(reports.length&&roles.every(x=>x.nodeRole==='review'&&reports.some(v=>v.roleId===x.id)))return true
  return !!r.summary&&hashBody(r.summary.trim().replace(/\s+/g,' '))===r.input.automation.previousReport
}
export function visibleItem(s:Store,i:Item){
  if(!i.runId||i.question||i.pending||i.answer||i.proposal)return true
  const run=s.get(i.runId)
  return !quietReport(run)
}
export function itemState(s: Store, i: Item) {
  if (!i.runId || i.status === 'done') return i.status
  const r = s.get(i.runId)
  if (
    [
      'waiting_selection',
      'waiting_approval',
      'waiting_tool_approval',
      'waiting_hook_approval',
      'review_blocked',
      'recovery_required',
      'waiting_handoff',
    ].includes(r.state)
  )
    return 'needs_response'
  if (busy(r)) return 'running'
  return ['applied', 'undone', 'proposal_ready', 'report_ready', 'recovered_with_changes'].includes(r.state)
    ? 'done'
    : 'waiting'
}

import { clean, id } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import type { connect } from './client.ts'
import type { Bot, Entry, Rule } from '../daemon/bot-state.ts'

type Summary = Pick<Bot, 'id' | 'name' | 'slug' | 'version' | 'paused'> & {
  active: number
  pending: number
  inferenceBlocked?: boolean
}
type RuleView = Pick<Rule, 'id' | 'name' | 'version'> & {
  botId?: string
  logs: (Pick<Entry, 'id' | 'at' | 'event' | 'replayOf'> & { replayable?: boolean })[]
}
type Detail = Summary & { rules: RuleView[] }
type Options = { json?: boolean; 'cancel-runs'?: boolean; preview?: boolean; confirm?: string }
type Controller = { print: (result: unknown) => void; confirm: (question: string) => Promise<boolean> }

export async function executeBot(
  command: string | undefined,
  args: string[],
  options: Options,
  getClient: typeof connect,
  { print, confirm }: Controller,
) {
  const [target, ruleId, action, logId] = args
  const pause = command === 'state' && args[1] === 'pause'
  const replay = command === 'auto' && action === 'replay'
  const protectedAction = replay || (pause && options['cancel-runs'])
  const allowed = [
    'json',
    ...(pause ? ['cancel-runs'] : []),
    ...(protectedAction ? ['preview', 'confirm'] : []),
  ]
  const valid =
    command === 'ls'
      ? args.length === 0
      : command === 'show'
        ? args.length === 1
        : command === 'state'
          ? args.length === 2 && ['pause', 'resume'].includes(args[1])
          : command === 'auto' &&
            id.safeParse(ruleId).success &&
            (replay
              ? args.length === 4 && id.safeParse(logId).success
              : args.length === 3 && ['pause', 'resume', 'run'].includes(action))
  if (
    !valid ||
    (command !== 'ls' && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(target)) ||
    Object.keys(options).some((k) => !allowed.includes(k)) ||
    (options.confirm !== undefined && (options.preview || !/^[0-9a-f]{64}$/.test(options.confirm)))
  )
    throw Error('INVALID_COMMAND')

  const { api, send } = await getClient()
  const list = await api<{ bots: Summary[] }>('/bots')
  if (command === 'ls') return print(list)
  const matches = list.bots.filter((b) => b.id === target || b.slug === target)
  if (matches.length !== 1 || !id.safeParse(matches[0].id).success) throw Error('BOT_NOT_FOUND')
  const bot = matches[0]
  if (bot.inferenceBlocked && ((command === 'state' && !pause) || (command === 'auto' && action !== 'pause')))
    throw Error('LOCAL_INFERENCE_REQUIRED')
  const base = '/bots/' + bot.id
  async function approve(question: string, details: object) {
    const preview = { botId: bot.id, slug: bot.slug, version: bot.version, ...details }
    const fingerprint = hashBody(preview)
    if (options.preview) {
      print({ ...preview, confirm: fingerprint })
      return false
    }
    if (options.confirm !== undefined) {
      if (options.confirm !== fingerprint) throw Error('STALE_CONFIRMATION')
      return true
    }
    return confirm(clean(JSON.stringify(preview)) + '\n' + question)
  }
  if (command === 'state') {
    const cancelRuns = !!options['cancel-runs']
    if (
      cancelRuns &&
      !(await approve('봇을 중지하면서 진행 중인 연결 실행의 취소도 요청할까요?', {
        action: 'pause',
        cancelRuns,
        active: bot.active,
      }))
    )
      return
    return print(
      await send(
        base + '/' + args[1],
        pause ? { version: bot.version, cancelRuns } : { version: bot.version },
      ),
    )
  }
  const detail = await api<Detail>(base)
  if (detail.id !== bot.id || detail.slug !== bot.slug || detail.version !== bot.version)
    throw Error('STALE_BOT')
  if (command === 'show') return print(detail)
  const rule = detail.rules.find((r) => r.id === ruleId)
  if (!rule || (rule.botId !== undefined && rule.botId !== bot.id)) throw Error('BOT_RULE_NOT_FOUND')
  const path = '/bot-automations/' + rule.id
  const version = rule.version
  if (action === 'run') return print(await send(path + '/run', { botId: bot.id, version }))
  if (replay) {
    const original = rule.logs.find((row) => row.id === logId)
    if (!original?.event || original.replayOf || original.replayable === false)
      throw Error('BOT_EVENT_NOT_FOUND')
    if (
      !(await approve('이 회차의 이벤트를 다시 확인하고 검증된 로컬 모델로 한 번 실행할까요?', {
        action: 'replay',
        ruleId,
        ruleName: rule.name,
        ruleVersion: version,
        original: original.id,
        at: original.at,
        event: original.event.id,
        url: original.event.url,
      }))
    )
      return
    return print(await send(path + '/replay', { botId: bot.id, version, eventId: logId, confirmed: true }))
  }
  return print(await send(path + '/toggle', { version, enabled: action === 'resume' }))
}

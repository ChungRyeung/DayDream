import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { clean, id, type Run } from '../shared/contracts.ts'
import { graphSchema } from '../shared/flow.ts'
import { analyze, semantic } from '../web/graph.js'
import { hashBody } from '../shared/local.ts'
import type { FlowRecord } from '../daemon/flow-library.ts'
import type { connect } from './client.ts'

type Options = {
  id?: string
  name?: string
  version?: string
  from?: string
  to?: string
  preview?: boolean
  confirm?: string
  watch?: boolean
  send?: boolean
  json?: boolean
}
type Controller = {
  print: (result: unknown) => void
  confirm: (question: string) => Promise<boolean>
  started: (run: Run, api: Awaited<ReturnType<typeof connect>>['api']) => Promise<void>
}
const switches: Record<string, string[]> = {
  list: [],
  load: ['version'],
  history: [],
  compare: ['from', 'to'],
  save: ['id', 'version', 'name'],
  copy: ['name', 'version'],
  validate: ['version'],
  plan: ['version'],
  run: ['version', 'preview', 'send', 'watch', 'confirm'],
}
function positive(value?: string) {
  if (!value || !/^[1-9][0-9]{0,9}$/.test(value)) throw Error('INVALID_FLOW_VERSION')
  return Number(value)
}
export function parseFlowCommand(command: string | undefined, args: string[], options: Options) {
  if (!command || !Object.hasOwn(switches, command) || args.length !== (command === 'list' ? 0 : 1))
    throw Error('INVALID_COMMAND')
  if (Object.keys(options).some((k) => k !== 'json' && !switches[command].includes(k)))
    throw Error('INVALID_COMMAND')
  const target = args[0]
  const flowId =
    command === 'save'
      ? options.id === undefined
        ? undefined
        : id.parse(options.id)
      : id.safeParse(target).success
        ? target
        : undefined
  if (!flowId && !['list', 'save', 'validate', 'plan', 'run'].includes(command))
    throw Error('INVALID_FLOW_ID')
  const version = options.version === undefined ? undefined : positive(options.version)
  if ((version && !flowId) || (command === 'save' && flowId && !version)) throw Error('INVALID_FLOW_VERSION')
  if (options.name !== undefined && !options.name.trim()) throw Error('INVALID_FLOW_NAME')
  if (options.confirm !== undefined && !/^[0-9a-f]{64}$/.test(options.confirm))
    throw Error('INVALID_CONFIRMATION')
  if (
    [options.preview, options.send, options.confirm].filter(Boolean).length > 1 ||
    (options.preview && options.watch)
  )
    throw Error('INVALID_COMMAND')
  const range = command === 'compare' ? '?from=' + positive(options.from) + '&to=' + positive(options.to) : ''
  return { command, target, flowId, version, range, options }
}
// Only an explicitly named graph document is read by the client. No daemon
// API accepts an arbitrary path to a document, and loading never sends a prompt.
function readGraph(file: string): unknown {
  let raw: unknown
  try {
    const full = resolve(file)
    if (full.startsWith('\\\\')) throw Error()
    const stat = lstatSync(full)
    if (!stat.isFile() || stat.size > 1024 * 1024 || relative(full, realpathSync.native(full))) throw Error()
    const data = readFileSync(full)
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
  } catch {
    throw Error('INVALID_FLOW_FILE')
  }
  return raw
}

export async function executeFlow(
  action: ReturnType<typeof parseFlowCommand>,
  getClient: typeof connect,
  { print, confirm, started }: Controller,
) {
  const { command, target, flowId, version, range, options } = action
  const document = command === 'save' || (!flowId && command !== 'list') ? readGraph(target) : undefined
  // Validate a file locally so an offline user gets the same port errors as the editor.
  if (document !== undefined && command !== 'save') {
    const result = analyze(document)
    if (!result.allowed || command === 'validate') {
      if (!result.allowed) process.exitCode = 2
      const parsed = graphSchema.safeParse(document)
      if (!parsed.success && result.allowed) throw Error('INVALID_INPUT')
      return print({ ...result, graphHash: parsed.success ? hashBody(semantic(parsed.data)) : undefined })
    }
  }
  const file = document === undefined ? undefined : graphSchema.parse(document)
  const { api, send } = await getClient()
  const root = '/flows',
    path = root + '/' + flowId
  if (command === 'list') return print(await api(root))
  if (command === 'history') return print(await api(path + '/versions'))
  if (command === 'compare') return print(await api(path + '/compare' + range))
  if (command === 'save') {
    const graph = options.name ? { ...file!, name: options.name.trim() } : file!
    return print(await send(root, { graph, id: flowId, expectedVersion: version }))
  }
  const saved = flowId ? await api<FlowRecord>(path + (version ? '/versions/' + version : '')) : undefined
  const graph = saved?.graph ?? file!
  if (command === 'load') return print(graph)
  if (command === 'copy')
    return print(await send(root, { graph: { ...graph, name: options.name?.trim() ?? graph.name } }))
  const validation = await api<{ allowed: boolean; graphHash: string }>('/flows/validate', { graph })
  if (!validation.allowed || command === 'validate') {
    if (!validation.allowed) process.exitCode = 2
    return print(validation)
  }
  const body = { graph, flowId: saved?.id, version: saved?.version }
  const plan = await api<{ planHash: string; graphHash: string }>('/flows/plan', body)
  if (!/^[0-9a-f]{64}$/.test(plan.planHash) || plan.graphHash !== validation.graphHash)
    throw Error('INVALID_PLAN')
  if (command === 'plan' || options.preview) return print(plan)
  if (options.confirm !== undefined && options.confirm !== plan.planHash) throw Error('STALE_CONFIRMATION')
  console.error(clean(JSON.stringify(plan, null, 2)))
  if (!options.send && !options.confirm && !(await confirm('위 역할과 전송 범위로 이 캔버스를 실행할까요?')))
    return
  return started(await send<Run>('/flows/run', { ...body, planHash: plan.planHash, allowSend: true }), api)
}

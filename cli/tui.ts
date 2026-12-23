import { StringDecoder } from 'node:string_decoder'
import { version, type Event } from '../shared/contracts.ts'
import { openLease } from './manual.ts'
import { action, answerText, type Client, type External } from './tui-actions.ts'
import {
  initial,
  render,
  plain,
  botEntries,
  panelCount,
  type Hooks,
  type RunView,
  type BotSummary,
  type BotView,
  type State,
} from './tui-view.ts'

const arrows: Record<string, string> = {
  '\x1b[A': 'up',
  '\x1b[B': 'down',
  '\x1b[C': 'right',
  '\x1b[D': 'left',
  '\x1b[5~': 'pgup',
  '\x1b[6~': 'pgdn',
  '\x1b[H': 'home',
  '\x1b[F': 'end',
  '\x1bOA': 'up',
  '\x1bOB': 'down',
  '\x1bOC': 'right',
  '\x1bOD': 'left',
  '\x02': 'prefix',
  '\x1b': 'escape',
  '\x03': 'interrupt',
  '\r': 'enter',
  '\n': 'enter',
  '\x7f': 'delete',
  '\x08': 'delete',
}
const rotate = (v: number, n: number) => (n ? (v + n) % n : 0)
const error = (e: unknown) => (e instanceof Error ? plain(e.message) : '처리 상태를 다시 확인하세요.')
export async function summary(client: Client) {
  const health = await client.api<{ version: string; active: number; ready: boolean; features: string[] }>(
    '/health',
  )
  const [runs, bots] = await Promise.all([
    client.api<RunView[]>('/runs'),
    health.features.includes('personal_bots') ? listBots(client) : [],
  ])
  return {
    version: health.version,
    ready: health.ready,
    active: health.active,
    runs: runs.length,
    needsResponse: runs.filter(
      (r) => r.state.startsWith('waiting_') || r.questionId || r.state === 'recovery_required',
    ).length,
    bots: bots.length,
    botQuestions: bots.reduce((n, b) => n + b.pending, 0),
  }
}
async function listBots({ api }: Client) {
  try {
    return (await api<{ bots: BotSummary[] }>('/bots')).bots
  } catch (err) {
    if ((err as { status?: number }).status === 404) return []
    throw err
  }
}
export class Dashboard {
  client: Client
  external: External
  s: State = initial()
  after = 0
  generation = 0
  private reading = false
  private current?: string
  private hookId = ''
  private patchId = ''
  private keyUntil = 0
  private pasted = false
  constructor(client: Client, external: External) {
    this.client = client
    this.external = external
  }
  async refresh(force = false) {
    const s = this.s,
      api = this.client.api
    if (!force && (this.reading || s.busy || s.draft || s.choice)) return
    this.reading = true
    const generation = ++this.generation
    try {
      s.features ??= (await api<{ features: string[] }>('/health')).features
      const [events, bots] = await Promise.all([
        api<Event[]>('/events?after=' + this.after),
        s.features.includes('personal_bots') ? listBots(this.client) : [],
      ])
      const runs =
        force || events.length || !s.rows.length || s.offline
          ? await api<RunView[]>('/runs')
          : s.rows.flatMap((row) => (row.run ? [row.run] : []))
      const rows = [
        ...runs.map((run) => ({ id: run.id, name: run.input.goal, dir: run.input.dir, run })),
        ...bots.map((bot) => ({ id: bot.id, name: bot.name, dir: bot.dir, bot })),
      ]
      const id = rows.find((r) => r.id === s.id)?.id ?? rows[0]?.id,
        r = runs.find((r) => r.id === id)
      const bot = !r && id ? await api<BotView>('/bots/' + id) : undefined
      const code = r?.id + '/' + r?.stateVersion
      const changed = this.current !== id
      const prevEvent = changed ? 0 : (s.events[0]?.seq ?? 0)
      const latest =
        r && (force || changed || prevEvent < r.stateVersion)
          ? await api<Event[]>('/runs/' + id + '/events?after=' + Math.max(prevEvent, r.stateVersion - 200))
          : []
      let hooks: Hooks | undefined, patch: string | undefined
      if (r && s.panel === 2 && s.features.includes('hooks') && r.allowedActions.includes('hooks'))
        hooks = code === this.hookId && !force ? s.hooks : await api<Hooks>('/runs/' + r.id + '/hooks')
      if (r && s.panel === 1 && r.patchHash) {
        if (code === this.patchId && !force) patch = s.patch
        else patch = (await api<{ patch: string }>('/runs/' + r.id + (r.review ? '/final' : '/diff'))).patch
      }
      if (generation !== this.generation) return
      this.current = id
      const previous = s.bot && botEntries(s.bot)[s.column]?.id
      if (s.id !== id) s.column = s.scroll = 0
      if (bot && previous)
        s.column = Math.max(
          0,
          botEntries(bot).findIndex((e) => e.id === previous),
        )
      if (s.offline) s.message = '다시 연결했습니다.'
      this.after = events.at(-1)?.globalId ?? this.after
      s.events = r ? [...latest.reverse(), ...(changed ? [] : s.events)].slice(0, 200) : []
      this.hookId = hooks ? code : ''
      this.patchId = patch !== undefined ? code : ''
      Object.assign(s, { rows, id, bot, hooks, patch, offline: false })
      s.column = Math.min(s.column, panelCount(s) - 1)
    } catch (err) {
      if (generation !== this.generation) return
      s.features = undefined
      s.offline = true
      s.message = error(err) + ' · 자동 재전송하지 않습니다.'
      s.patch = s.hooks = undefined
      this.patchId = this.hookId = ''
    } finally {
      if (generation === this.generation) this.reading = false
    }
  }
  async input(raw: string, page = 12): Promise<'quit' | void> {
    const s = this.s
    if (raw.includes('\x1b[200~')) this.pasted = true
    if (this.pasted) {
      if (raw.includes('\x1b[201~')) this.pasted = false
      return
    }
    // A PC terminal may coalesce the prefix and one key in a single read.
    // Confirmation always requires a separate input after the preview.
    if (!s.draft && !s.choice && !s.busy && raw.startsWith('\x02') && raw.length > 1) {
      s.prefix = true
      this.keyUntil = Date.now() + 5000
      raw = raw.slice(1)
    }
    const key = Object.hasOwn(arrows, raw) ? arrows[raw] : raw
    if (key === 'interrupt' || (key === 'q' && !s.draft)) return 'quit'
    if (s.busy) return
    if (key === 'escape' || (key === 'n' && s.choice)) {
      s.choice = s.draft = undefined
      s.prefix = s.help = false
      s.scroll = 0
      s.message = ''
      return
    }
    if (['pgup', 'pgdn', 'home', 'end'].includes(key)) {
      s.scroll =
        key === 'home'
          ? 0
          : key === 'end'
            ? Number.MAX_SAFE_INTEGER
            : Math.max(0, s.scroll + (key === 'pgup' ? -page : page))
      return
    }
    if (s.draft) {
      if (key === 'delete') {
        s.draft.text = Array.from(s.draft.text).slice(0, -1).join('')
        return
      }
      if (key !== 'enter') {
        if (plain(raw) === raw && !/[\p{Cc}\p{Cf}]/u.test(raw) && s.draft.text.length + raw.length <= 2048)
          s.draft.text += raw
        return
      }
    } else if (s.choice) {
      if (key !== 'y') return
      if (s.choice.additional) {
        s.choice.confirm = s.choice.additional
        s.choice.additional = undefined
        return
      }
    } else {
      if (key === '?') {
        s.help = !s.help
        s.prefix = false
        s.scroll = 0
        return
      }
      if (s.help) return
      if (key === 'prefix') {
        s.prefix = true
        this.keyUntil = Date.now() + 5000
        return
      }
      const armed = s.prefix && Date.now() < this.keyUntil
      s.prefix = false
      if (['1', '2', '3'].includes(key)) s.panel = Number(key) - 1
      else if (['up', 'down', 'k', 'j'].includes(key)) {
        const pos = s.rows.findIndex((r) => r.id === s.id)
        s.id = s.rows[rotate(pos + (['up', 'k'].includes(key) ? -1 : 1), s.rows.length)]?.id
        s.column = s.panel = 0
      } else if (['left', 'right'].includes(key)) {
        s.column = rotate(s.column + (key === 'left' ? -1 : 1), panelCount(s))
        s.scroll = 0
        return
      } else if (
        !armed ||
        s.offline ||
        !['a', 'b', 'x', 'u', 'z', 'c', 'f', 'p', 'r', 'e', 'h', 'o', 'enter', 't', 'g', 'd', 'n'].includes(
          key,
        )
      )
        return
    }
    const updating = s.choice || s.draft
    s.busy = true
    s.scroll = 0
    s.message = ''
    this.generation++
    this.reading = false
    try {
      if (s.choice) {
        const choice = s.choice
        s.choice = undefined
        await choice.commit()
      } else if (s.draft) {
        s.choice = await s.draft.submit(answerText(s.draft.text))
        s.draft = undefined
      } else if (!['1', '2', '3', 'up', 'down', 'k', 'j'].includes(key)) {
        const result = await action(s, key, this.client, this.external)
        if (result) {
          if ('submit' in result) s.draft = result
          else s.choice = result
        } else if (key !== 'g') s.message = '지금은 사용할 수 없는 동작입니다.'
      }
      if (!s.choice && !s.draft) await this.refresh(true)
    } catch (err) {
      s.message = error(err) + (updating && s.request ? ' · 요청 ' + s.request : '')
      if (!s.draft) await this.refresh(true)
    } finally {
      s.busy = false
    }
  }
}

type Tty = Pick<
  NodeJS.ReadStream,
  'setRawMode' | 'isRaw' | 'on' | 'off' | 'isPaused' | 'pause' | 'resume' | 'isTTY'
>
type Screen = Pick<NodeJS.WriteStream, 'write' | 'columns' | 'rows' | 'on' | 'off' | 'isTTY'>
const start = '\x1b[?1049h\x1b[?25l\x1b[?2004h'
const stop = '\x1b[0m\x1b[?2004l\x1b[?25h\x1b[?1049l'
export async function tui(client: Client, input: Tty = process.stdin, output: Screen = process.stdout) {
  if (!input.isTTY || !output.isTTY) throw Error('TUI_TTY_REQUIRED')
  const initialRaw = input.isRaw,
    paused = input.isPaused(),
    decoder = new StringDecoder('utf8')
  const done = Promise.withResolvers<void>()
  let open = false,
    closed = false,
    last = ''
  const close = () => {
    closed = true
    done.resolve()
  }
  const fail = (e: unknown) => {
    closed = true
    done.reject(e)
  }
  function leave() {
    if (!open) return
    open = false
    input.off('data', data)
    try {
      input.setRawMode(initialRaw)
      if (paused || !initialRaw) input.pause()
    } finally {
      output.write(stop)
    }
  }
  function enter() {
    if (closed) return
    open = true
    last = ''
    input.setRawMode(true)
    output.write(start)
    input.on('data', data)
    input.resume()
  }
  const board = new Dashboard(client, async (r, kind) => {
    if (closed) return
    try {
      leave()
      await openLease(client.api, r, kind)
    } finally {
      enter()
    }
  })
  function paint() {
    if (!open || closed) return
    const s = board.s
    const page = render(s, output.columns ?? 80, output.rows ?? 24, !('NO_COLOR' in process.env))
    if (last === page) return
    output.write('\x1b[H\x1b[2J' + page)
    last = page
  }
  const resize = () => {
    try {
      paint()
    } catch (err) {
      fail(err)
    }
  }
  function data(chunk: Buffer | string) {
    const key = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    if (!key || !open || closed) return
    if ((output.columns < 40 || output.rows < 10) && !['q', '\x03', '\x1b'].includes(key)) return
    const update = board.input(key, Math.max(1, output.rows - 6))
    resize()
    void update.then((result) => (result === 'quit' ? close() : resize())).catch(fail)
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const
  const tick = () => void board.refresh().then(paint).catch(fail)
  const timer = setInterval(tick, 1100)
  try {
    for (const signal of signals) process.on(signal, close)
    process.on('exit', leave)
    input.on('end', close).on('close', close).on('error', fail)
    output.on('resize', resize).on('error', fail)
    enter()
    board.s.message = 'DayDream ' + version + ' · 데몬에 연결했습니다.'
    paint()
    tick()
    await done.promise
  } finally {
    closed = true
    clearInterval(timer)
    for (const signal of signals) process.off(signal, close)
    process.off('exit', leave)
    input.off('end', close).off('close', close).off('error', fail)
    output.off('resize', resize).off('error', fail)
    leave()
  }
}

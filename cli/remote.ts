import { setTimeout as pause } from 'node:timers/promises'
import { createInterface } from 'node:readline/promises'
import { clean } from '../shared/contracts.ts'
import type { connect } from './client.ts'
import {executionSync,m8} from '../daemon/rust-host.ts'

type Api = Awaited<ReturnType<typeof connect>>['api']
export type RemoteOptions = { origin: string; port: number }
export function remoteOptions(origin?: string, port?: string): RemoteOptions | undefined {
  if (origin === undefined && port === undefined) return
  if (!origin || !/^https:\/\/[^\s\/?#@\\]+\/?$/i.test(origin) || !URL.canParse(origin))
    throw new Error('REMOTE_ORIGIN_INVALID')
  const value = port ?? '8766'
  if (!/^\d{4,5}$/.test(value) || +value < 1024 || +value > 65535 || [8765, 8767].includes(+value))
    throw new Error('REMOTE_PORT_INVALID')
  const url=new URL(origin)
  if(m8){
    const secure=url.protocol==='https:'&&!url.username&&!url.password&&url.pathname==='/'&&!url.hash&&!url.search
    try{executionSync('commands.remote',{secure,port:Number(value)})}
    catch(e){throw Error((e as Error).message)}
  }
  return { origin:url.origin, port:Number(value) }
}

export async function enableRemote(api: Api, options: RemoteOptions) {
  const current = await api<RemoteOptions & { enabled: boolean }>('/remote')
  if (!current.enabled) await api('/remote', { enabled: true, ...options })
  else if (current.origin !== options.origin || current.port !== options.port)
    throw new Error('REMOTE_ALREADY_ENABLED')
}

// Half blocks let a QR fit in a typical terminal. Keep all four white modules on every edge.
export function qrText(matrix: boolean[][]) {
  const rows: string[] = []
  for (let y = -4; y < matrix.length + 4; y += 2) {
    let line = ''
    for (let x = -4; x < matrix.length + 4; x++) {
      const top = matrix[y]?.[x]
      const bottom = matrix[y + 1]?.[x]
      line += top ? (bottom ? '█' : '▀') : bottom ? '▄' : ' '
    }
    rows.push('\x1b[38;2;0;0;0;48;2;255;255;255m' + line + '\x1b[0m')
  }
  return rows.join('\n')
}

type Pairing = { id: string; status: string; name?: string; code?: string; expiresAt: string }
type Terminal = {
  interactive: boolean
  write: (text: string) => void
  prompt: (question: string, expiresAt?: string) => Promise<string>
  wait: () => Promise<void>
  columns?: number
  rows?: number
}
export function terminal(): Terminal {
  return {
    interactive: !!(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY),
    columns: process.stderr.columns,
    rows: process.stderr.rows,
    write: (text) => process.stderr.write(text),
    async prompt(question, expiresAt) {
      const reader = createInterface({ input: process.stdin, output: process.stderr })
      const controller = new AbortController()
      const cancel = () => controller.abort()
      reader.once('SIGINT', cancel)
      reader.once('close', cancel)
      const timer = expiresAt
        ? setTimeout(cancel, Math.max(0, Date.parse(expiresAt) - Date.now()))
        : undefined
      try {
        return (await reader.question(question, { signal: controller.signal })).trim()
      } catch (error) {
        if (controller.signal.aborted) return ''
        throw error
      } finally {
        clearTimeout(timer)
        reader.close()
      }
    },
    wait: () => pause(1000),
  }
}

export async function pair(getClient: typeof connect, tty: Terminal) {
  if (!tty.interactive) throw new Error('PAIR_TTY_REQUIRED')
  const { api } = await getClient()
  const { id, matrix, expiresAt } = await api<Pairing & { matrix: boolean[][] }>('/pairing', {})
  const path = '/pairing/' + encodeURIComponent(id)
  if (
    (tty.columns && tty.columns <= matrix.length + 8) ||
    (tty.rows && tty.rows < Math.ceil((matrix.length + 8) / 2) + 2)
  ) {
    await api(path + '/deny', {})
    throw new Error('PAIR_WIDER_TERMINAL_REQUIRED')
  }
  const restore = () => tty.write('\x1b[?1049l')
  let cancelled = false
  const cancel = () => {
    cancelled = true
    restore()
    void api(path + '/deny', {})
      .catch(() => {})
      .finally(() => process.exit(130))
  }
  process.once('SIGINT', cancel)
  let approvedCode: string | undefined
  try {
    tty.write(
      '\x1b[?1049h\x1b[H화면 공유 주의 · ' +
        new Date(expiresAt).toLocaleTimeString('ko-KR') +
        ' 만료\n' +
        qrText(matrix) +
        '\n',
    )
    for (;;) {
      await tty.wait()
      if (cancelled) return
      const { pairing } = await api<{ pairing?: Pairing }>('/devices')
      if (cancelled) return
      if (!pairing || pairing.id !== id || Date.now() >= Date.parse(expiresAt))
        throw new Error('PAIRING_EXPIRED')
      if (pairing.status === 'pending') continue
      if (pairing.status !== 'awaiting_pc' || !pairing.code || !/^\d{6}$/.test(pairing.code))
        throw new Error('PAIRING_EXPIRED')
      tty.write('\x1b[2J\x1b[H')
      const name = clean(pairing.name ?? '').replace(/[\r\n\u2028\u2029]/g, ' ')
      const answer = await tty.prompt(
        '요청 기기  ' +
          name +
          '\n대조 번호  ' +
          pairing.code +
          '\n공개한 실행의 코드 검토와 적용 권한을 부여합니다.\n휴대폰의 6자리 번호가 같으면 입력하세요. Enter는 거부합니다. ',
        expiresAt,
      )
      if (cancelled) return
      if (Date.now() >= Date.parse(expiresAt)) throw new Error('PAIRING_EXPIRED')
      if (answer === pairing.code) approvedCode = pairing.code
      break
    }
  } finally {
    process.removeListener('SIGINT', cancel)
    if (!cancelled) restore()
  }
  if (!approvedCode) {
    await api(path + '/deny', {})
    tty.write('연결을 거부했습니다.\n')
    return
  }
  await api(path + '/approve', { code: approvedCode })
  tty.write('연결을 허용했습니다. 휴대폰에서 등록 완료를 확인하세요.\n')
}

export async function rotate(getClient: typeof connect, tty: Terminal) {
  if (!tty.interactive) throw new Error('PAIR_TTY_REQUIRED')
  if (
    (await tty.prompt('모든 휴대폰의 연결을 해제하고 대기 중인 QR도 폐기할까요? [y/N] ')).toLowerCase() !==
    'y'
  )
    return
  await (await getClient()).api('/tokens/rotate', {})
  tty.write('모든 원격 연결을 해제했습니다. 다시 등록하려면 새 QR을 발급하세요.\n')
}

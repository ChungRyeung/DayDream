import { BlockList, isIPv4, isIP } from 'node:net'
import { request } from 'node:https'
import { resolve4 } from 'node:dns'
import { notificationChanges, notificationView, notices } from '../web/mobile/state.js'
import type { snapshot } from './remote-view.ts'

const excluded = new BlockList()
for (const cidr of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
]) {
  const [base, prefix] = cidr.split('/')
  excluded.addSubnet(base, Number(prefix))
}
export const publicAddress = (ip: string) => isIPv4(ip) && !excluded.check(ip)

export function notifyTarget(value?: string) {
  if (!value || value.length > 2048) return
  try {
    const u = new URL(value)
    if (
      u.protocol === 'https:' &&
      !u.port &&
      !u.username &&
      !u.password &&
      !u.hash &&
      !isIP(u.hostname) &&
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(u.hostname) &&
      !/\.(?:localhost|local|internal|home|lan)$/i.test(u.hostname)
    )
      return u
  } catch {
    // Never include the configured URL or secret in errors or logs.
  }
}

function send(target: URL, body: string, signal: AbortSignal) {
  // Validate the actual address used on this socket. Do not follow redirects,
  // reuse connections or forward any credentials from PC or mobile requests.
  const req = request(
    target,
    {
      method: 'POST',
      agent: false,
      family: 4,
      rejectUnauthorized: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      lookup(host, _, cb) {
        resolve4(host, (err, addresses) => {
          if (err || !addresses.length || !addresses.every(publicAddress))
            return cb(new Error('NOTIFY_DENIED'), '', 4)
          cb(null, addresses[0], 4)
        })
      },
    },
    (response) => response.destroy(),
  )
  req.on('error', () => {})
  req.end(body)
}

type State = ReturnType<typeof snapshot>
type NoticeView = ReturnType<typeof notificationView>
export function notificationBodies(previous: NoticeView | undefined, next: NoticeView, origin: string) {
  // The waiting topic also covers PC-only agent answers. Identifiers and
  // question digests are for local deduplication only.
  return notificationChanges(previous, next).map((status) =>
    JSON.stringify({ title: notices[status], status, link: new URL(origin).origin + '/' }),
  )
}

export function startNotifications(origin: string, read: () => State) {
  const target = notifyTarget(process.env.CANVAS_NOTIFY_WEBHOOK)
  if (!target) return
  const selected = process.env.DAYDREAM_WEBHOOK_TOPICS?.split(',').map(s=>s.trim())
  const stop = new AbortController()
  let previous: NoticeView | undefined
  const tick = () => {
    try {
      const next = notificationView(read())
      const messages = notificationBodies(previous, next, origin)
      previous = next
      for (const body of messages)
        if (!selected || selected.includes(JSON.parse(body).status))send(target, body, stop.signal)
    } catch {
      previous = undefined
    }
  }
  tick()
  const timer = setInterval(tick, 2000)
  timer.unref()
  return () => {
    clearInterval(timer)
    stop.abort()
  }
}

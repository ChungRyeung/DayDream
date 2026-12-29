import type { FastifyInstance } from 'fastify'
import { version } from '../shared/contracts.ts'
import { requiresLocalInference } from './provider-policy.ts'

const source = 'https://api.github.com/repos/ChungRyeung/DayDream/releases/tags/v1.0.0'
const pattern = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/

// A stable version number is the only value returned from the remote JSON.
// Download URLs, commands, HTML, release titles and assets never enter the UI.
export function updateStatus(data: unknown, installed = version) {
  const item = data as { tag_name?: unknown; draft?: unknown; prerelease?: unknown }
  if (
    !pattern.test(installed) ||
    item?.draft !== false ||
    item.prerelease !== false ||
    typeof item.tag_name !== 'string' ||
    !item.tag_name.startsWith('v') ||
    !pattern.test(item.tag_name.slice(1))
  )
    throw Error('INVALID_VERSION')
  const latest = item.tag_name.slice(1)
  const current = installed.split('.').map(Number),
    target = latest.split('.').map(Number)
  const delta = target.findIndex((value, i) => value !== current[i])
  return {
    installed,
    latest,
    status: delta < 0 ? 'current' : target[delta] > current[delta] ? 'available' : 'ahead',
  }
}

export async function latestVersion(read: typeof fetch = fetch) {
  const response = await read(source, {
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(7500),
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'DayDream-Version-Check' },
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw Error('UNAVAILABLE')
  }
  const reader = response.body.getReader(),
    parts: Uint8Array[] = []
  let bytes = 0
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    bytes += part.value.byteLength
    if (bytes > 512 * 1024) {
      await reader.cancel()
      throw Error('TOO_LARGE')
    }
    parts.push(part.value)
  }
  return updateStatus(JSON.parse(Buffer.concat(parts).toString('utf8')))
}

export function registerUpdates(app: FastifyInstance, lookup = latestVersion) {
  let pending: Promise<Awaited<ReturnType<typeof latestVersion>>> | undefined
  let cache: { at: number; result: Awaited<ReturnType<typeof latestVersion>> } | undefined
  app.post('/api/updates/check', async (req, res) => {
    res.header('Cache-Control', 'no-store')
    if (requiresLocalInference() || !req.headers.origin || req.headers['sec-fetch-site'] !== 'same-origin')
      return res.code(403).send({ error: 'PC_UI_ONLY' })
    const input = req.body as { consent?: unknown; localOnly?: unknown }
    if (
      !input ||
      Object.keys(input).length !== 2 ||
      input.consent !== 'github-latest-once' ||
      input.localOnly !== false
    )
      return res.code(400).send({ error: 'INVALID_INPUT' })
    if (cache && Date.now() >= cache.at && Date.now() - cache.at < 10 * 60 * 1000)
      return { ...cache.result, at: cache.at, cached: true }
    try {
      pending ??= lookup().finally(() => {
        pending = undefined
      })
      const result = await pending
      const at = Date.now()
      cache = { at, result }
      return { ...result, at, cached: false }
    } catch {
      return { installed: version, status: 'unavailable' }
    }
  })
}

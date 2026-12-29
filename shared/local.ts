import { createHash, createHmac } from 'node:crypto'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
export const home = resolve(
  process.env.AC_HOME || join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ac'),
)
export const tokenPath = join(home, 'local.token')
export function sha(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}
export function challenge(token: string, nonce: string) {
  return createHmac('sha256', token)
    .update(process.env.DAYDREAM_M9==='1'
      ? 'DayDream M9 '+process.env.DAYDREAM_M9_GENERATION+' '+nonce
      : 'Agent Canvas PC ' + nonce)
    .digest('hex')
}
export function hashBody(value: unknown) {
  return sha(
    JSON.stringify(value, (_, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    ),
  )
}

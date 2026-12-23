import { randomBytes } from 'node:crypto'
import { renameSync, writeFileSync, unlinkSync, readFileSync } from 'node:fs'
import { host, port } from '../shared/contracts.ts'
import { home, tokenPath } from '../shared/local.ts'
import { secureHome } from './profile.ts'
import { Store } from './store.ts'
import { codeOf, Engine } from './engine.ts'
import { createServer } from './server.ts'

async function serve() {
  secureHome(home)
  const store = new Store(home)
  const token = randomBytes(32).toString('hex')
  const engine = new Engine(store, home)
  void engine.writer
  const app = createServer(engine, token, () => void stop())
  let closing = false
  async function stop() {
    if (closing) return
    closing = true
    await engine.stop()
    await app.close()
    try {
      if (readFileSync(tokenPath, 'utf8') === token) unlinkSync(tokenPath)
    } catch {}
    engine.close()
    store.close()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    if (process.env.AC_BOT_WEBHOOK === '1') await app.bots.hooks.start()
    if (process.env.AC_REMOTE_ORIGIN) {
      const remotePort = Number(process.env.AC_REMOTE_PORT ?? 8766)
      if (!remotePort) throw new Error('REMOTE_PORT_INVALID')
      await app.remote.enable(process.env.AC_REMOTE_ORIGIN, remotePort)
    }
    await app.listen({ host, port })
    const tmp = tokenPath + '.' + process.pid
    writeFileSync(tmp, token, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, tokenPath)
    process.send?.({ ready: true })
    if (process.connected) process.disconnect?.()
  } catch (err) {
    await stop()
    throw err
  }
}
serve().catch((err) => {
  const code = codeOf(err)
  console.error(code)
  process.send?.({ error: code })
  if (process.connected) process.disconnect?.()
  process.exitCode = 1
})

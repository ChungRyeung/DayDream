import { randomBytes } from 'node:crypto'
import { renameSync, writeFileSync, unlinkSync, readFileSync, realpathSync } from 'node:fs'
import { host, port } from '../shared/contracts.ts'
import { home, tokenPath } from '../shared/local.ts'
import { secureHome } from './profile.ts'
import { Store } from './store.ts'
import { codeOf, Engine } from './engine.ts'
import { createServer } from './server.ts'
import {executionPin,m6,m8,m9,milestone,requireM7Profile} from './rust-host.ts'
import {automationEnabled} from './native-cutover.ts'
import {basename,dirname,join,relative} from 'node:path'

async function serve() {
  requireM7Profile(home)
  if(m6&&!m9){
    const parent=dirname(home),root=process.env.DAYDREAM_M6_ROOT
    if(!process.env.AC_HOME||process.env.AC_STUDIO_PREVIEW!=='1'||!root||
      basename(home)!=='profile'||basename(parent)!=='DayDream-'+milestone||
      relative(realpathSync.native(root),join(parent,'projects'))||
      (!m8&&(process.env.AC_REMOTE_ORIGIN||process.env.AC_BOT_WEBHOOK==='1')))
      throw Error(milestone+'_PROFILE_REQUIRED')
  }
  if(m6)executionPin()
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
    if (automationEnabled&&process.env.AC_BOT_WEBHOOK === '1') await app.bots.hooks.start()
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

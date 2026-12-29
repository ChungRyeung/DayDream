import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { host, port } from '../shared/contracts.ts'
import { connect, up } from './client.ts'

export async function launchUi(noOpen = false, json = false, view?:'usage'|'swarm') {
  await up()
  const { api } = await connect()
  const launch = await api<{ url: string }>('/ui', {})
  let url=launch.url
  const prefix = 'http://' + host + ':' + port + '/#'
  if (typeof url !== 'string' || !url.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(url.slice(prefix.length)))
    throw new Error('INVALID_UI_URL')
  if(view==='usage'||view==='swarm')url=url.replace('/#','/?view='+view+'#')
  console.log(json ? JSON.stringify({ url }) : url)
  if (noOpen) return
  return openPcTicket(url)
}
export async function openPcTicket(url:string,run?:string) {
  const base='http://' + host + ':' + port + '/'
  if(!url.startsWith(base)||!/^([?]view=(?:usage|swarm))?#[a-f0-9]{64}$/.test(url.slice(base.length)))
    throw new Error('INVALID_UI_URL')
  if(run&&/^[a-f0-9-]{36}$/.test(run))url=url.replace('/#','/?nativeRun='+run+'#')
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  // Pass only a validated numeric loopback URL to the Windows URL handler.
  // There is no shell and no model key or daemon credential in this child.
  await new Promise<void>((resolve, reject) => {
    const child = spawn(join(root, 'explorer.exe'), [url], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      shell: false,
      env: {
        SystemRoot: root,
        WINDIR: root,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
      },
    })
    child.once('error', () => reject(new Error('UI_OPEN_FAILED')))
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

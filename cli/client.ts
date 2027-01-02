import { randomBytes, randomUUID } from 'node:crypto'
import { fork } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { host, port, version } from '../shared/contracts.ts'
import { challenge, hashBody, home, sha, tokenPath } from '../shared/local.ts'
import { enableRemote, type RemoteOptions } from './remote.ts'
import {m8} from '../daemon/rust-host.ts'
import {automationEnabled,m9} from '../daemon/native-cutover.ts'
import {policy,reconcile,retryPermitted,routeTemplate,type ApiPlan} from './rust-cli.ts'

const origin = 'http://' + host + ':' + port + '/api'
const journal = join(home, 'outbox')
const options = { redirect: 'error' as const, signal: () => AbortSignal.timeout(10_000) }
export async function connect() {
  const nonce = randomBytes(32).toString('hex')
  const hello = await fetch(origin + '/hello/' + nonce, {
    redirect: options.redirect,
    signal: options.signal(),
  }).catch((e) => {
    throw new Error(e.cause?.code === 'ECONNREFUSED' ? 'DAEMON_OFFLINE' : 'PORT_UNAVAILABLE')
  })
  if (!hello.ok || !existsSync(tokenPath)) throw new Error('PORT_IN_USE')
  const token = readFileSync(tokenPath, 'utf8')
  const proof = await hello.json().catch(() => null)
  if (!/^[0-9a-f]{64}$/.test(token) || proof?.proof !== challenge(token, nonce))
    throw new Error('WRONG_DAEMON')
  const policies=new Map<string,ApiPlan>()
  async function plan(path:string,post:boolean){
    const key=(post?'POST ':'GET ')+routeTemplate(path)
    let value=policies.get(key)
    if(!value){
      value=await policy(path,post)
      if(policies.size>=128)policies.clear()
      policies.set(key,value)
    }
    return value
  }
  async function api<T>(path: string, body?: object, key?: string, recorded?:{nonce?:string}): Promise<T> {
    const headers: Record<string, string> = { 'X-Canvas': token }
    if (body) headers['Content-Type'] = 'application/json'
    if (key) headers['Idempotency-Key'] = key
    if(recorded)headers['X-Canvas-Recorded']='1'
    if(recorded?.nonce)headers['X-Canvas-Retry']=recorded.nonce
    const res = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers,
      signal:m8?AbortSignal.timeout((await plan(path,!!body)).timeout):
        /^\/(?:providers|flows\/(?:plan|run)$|runs$|runs\/[^/]+\/(?:prepare|retry|withdraw)|bots\/[^/]+\/resume$|bot-automations\/[^/]+\/toggle$|plan|sessions|questions|preview)/.test(
          path,
        )
          ? AbortSignal.timeout(90000)
          : path.endsWith('/advice/send') ? AbortSignal.timeout(130000)
          : body && (/\/(apply|recover|undo|exports|gc|release)$/.test(path) || path==='/files/preview'||path==='/file-groups/preview')
            ? AbortSignal.timeout(1100000)
            : options.signal(),
      redirect: options.redirect,
    })
    const value = await res.json()
    if (!res.ok) throw Object.assign(new Error(value.error ?? 'HTTP_' + res.status), { status: res.status })
    return value as T
  }
  async function send<T>(path: string, body: object, onJournal?: (key: string) => void,
    consentRetry?:(message:string)=>Promise<boolean>): Promise<T> {
    const key = randomUUID()
    const route=m8?await plan(path,true):undefined
    mkdirSync(journal, { recursive: true })
    const entry = { key, owner: 'pc', path, hash: hashBody(body), time: new Date().toISOString() }
    const receipt = join(journal, key)
    writeFileSync(receipt, JSON.stringify(entry), { flag: 'wx', flush: true })
    if (onJournal) onJournal(key)
    else console.error('요청 키 ' + key)
    const raw=JSON.stringify(body)
    const intent={key,path,hash:sha(raw)}
    const record=!!consentRetry && (route?route.record:/^\/(runs|sessions\/[a-f0-9-]+\/messages|runs\/[a-f0-9-]+\/retry)$/.test(path))
      && (await api<{features:string[]}>('/health')).features.includes('web_outbox')
    if(record)await api('/ui/outbox',intent)
    const ack=async()=>{if(record)await api('/ui/outbox/ack',{key,hash:intent.hash}).catch(()=>{})}
    const deliver=async()=>{
      try{return await api<T>(path,JSON.parse(raw),key,record?{}:undefined)}
      catch(error){
        const status=(error as {status?:number}).status
        if(route?.action&&(!status||status>=500)){
          const settled=await reconcile<T>(api,path,key,entry.hash).catch(()=>undefined)
          if(settled!==undefined)return settled
          // Keep the local request key outstanding. No blind retransmission.
          throw error
        }
        if(!record||!consentRetry||(error as {status?:number}).status)throw error
        const rows=await api<{key:string;path:string;hash:string;unreceived?:boolean}[]>('/ui/outbox')
        if(!rows.some(r=>r.key===key&&r.hash===intent.hash&&r.path===path&&r.unreceived)||
          !await consentRetry('데몬에 미접수된 요청입니다. 같은 키와 내용으로 한 번만 다시 전송할까요?\n'+key+' · '+path+' · '+intent.hash))throw error
        if(m8&&!await retryPermitted(path,record,true,rows,intent))throw error
        const {nonce}=await api<{nonce:string}>('/ui/outbox/retry',{...intent,confirm:true})
        return api<T>(path,JSON.parse(raw),key,{nonce})
      }
    }
    const result = await deliver().catch(async (e) => {
      if(record&&(e.status===409&&e.message==='RETRY_UNPROVEN'))throw e
      if (e.status >= 400 && e.status < 500)
        writeFileSync(receipt + '.ok', 'rejected ' + e.status, { flag: 'wx' })
      if(e.status>=400&&e.status<500)await ack()
      throw e
    })
    writeFileSync(receipt + '.ok', 'ack', { flag: 'wx' })
    await ack()
    return result
  }
  return { api, send }
}
export function pending() {
  if (!existsSync(journal)) return []
  return readdirSync(journal).filter(
    (k) => /^[0-9a-f-]{36}$/.test(k) && !existsSync(join(journal, k + '.ok')),
  )
}
export function acknowledge(key: string) {
  if (pending().includes(key)) writeFileSync(join(journal, key + '.ok'), 'confirmed', { flag: 'wx' })
}
export async function up(remote?: RemoteOptions) {
  try {
    const { api } = await connect()
    const info = await api<{ version: string;engine?:string;schedulerActive?:boolean }>('/health')
    if (info.version !== version||m9&&info.engine!=='M9') throw new Error('VERSION_MISMATCH')
    if(m9&&automationEnabled&&!info.schedulerActive)throw new Error('M9_SCHEDULER_RESTART')
    if (remote) await enableRemote(api, remote)
    return remote ? { ...info, remote } : info
  } catch (e) {
    if ((e as Error).message !== 'DAEMON_OFFLINE') throw e
  }
  await new Promise<void>((resolve, reject) => {
    const child = fork(fileURLToPath(new URL('../daemon/main.ts', import.meta.url)), [], {
      detached: true,
      windowsHide: true,
      env: remote
        ? { ...process.env, AC_REMOTE_ORIGIN: remote.origin, AC_REMOTE_PORT: String(remote.port) }
        : process.env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
    })
    const timer = setTimeout(() => reject(new Error('STARTUP_TIMEOUT')), 20_000)
    child.once('message', (msg: { ready?: boolean; error?: string }) => {
      clearTimeout(timer)
      child.unref()
      if (msg.ready) resolve()
      else reject(new Error(msg.error ?? 'STARTUP_FAILED'))
    })
    child.once('exit', () => {
      clearTimeout(timer)
      reject(new Error('STARTUP_FAILED'))
    })
    child.once('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
  })
  const info = await (await connect()).api<{ version: string }>('/health')
  return remote ? { ...info, remote } : info
}

import type { FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
import { id, Problem } from '../shared/contracts.ts'
import { z } from '../shared/flow.ts'
import { sha } from '../shared/local.ts'
import type { Store } from './store.ts'
import { executionSync, m8 } from './rust-host.ts'

const kind = 'pc-web-outbox'
const schema = z.strictObject({
  key: id,
  path: z
    .string()
    .max(300)
    .regex(/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.%-]+)*$/),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
})
type Intent = z.infer<typeof schema> & { at: string; entered?: true; retry?: string }
function list(s: Store) {
  return s.find<Intent[]>(kind, 'pending') ?? []
}
export function readOutbox(s: Store, reserved?: Set<string>) {
  return list(s).map((row) => {
    const receipt = s.receipt(row.key)
    const {retry, entered, ...publicRow} = row
    // Expose references and status in the inbox, never raw settings, file
    // snapshots, command text or tool inputs. The original result can be
    // opened separately with the owner's PC credential.
    const result=receipt?.result as {id?:string;group?:string;receiptId?:string;version?:number;
      snapshot?:{state?:string;version?:number;undo?:{state:string}}}|undefined
    const file=receipt?.action==='local-files'?result?.receiptId:undefined
    const group=receipt&&['pc-file-group','pc-group-resume','pc-group-undo','pc-group-stop'].includes(receipt.action)
      ?result?.group:undefined
    const setting=receipt?.action==='setting-version'?result?.id:undefined
    type Latest={state:string;version:number;undo?:{state:string}}
    const latest=file?s.find<Latest>('file-receipt',file)
      :group?s.find<Latest>('file-group',group):undefined
    const target=file||group||setting?{
      file,group,setting,version:result?.snapshot?.version??result?.version,
      latestVersion:setting?s.find<number>('shared-setting-head',setting):latest?.version,
      latestState:latest?.undo?'undo '+latest.undo.state:latest?.state
    }:undefined
    return { ...publicRow, status: receipt?.status ?? 'unknown', runId: receipt?.runId || undefined,
      target,hasOriginal:!!target||!!receipt&&(receipt.action==='origin-ack'||['/project/index/register','/setting-defaults/bind'].includes(row.path)),
      unreceived: !receipt && !entered && reserved?.has(row.key) === true }
  })
}
// Store only a digest, a PC route and an opaque ID. Reserving an intent
// never grants an action and never posts the original request on recovery.
export function registerOutbox(app: FastifyInstance, s: Store) {
  // Only this live instance can prove that a reserved request never reached
  // the handler. An empty receipt table alone cannot prove non-delivery.
  const reserved = new Set<string>()
  app.get('/api/ui/outbox', async () => readOutbox(s, reserved))
  app.post('/api/ui/outbox', async (req) => {
    const row = schema.parse(req.body)
    const saved = s.tx(() => {
      const pending = list(s)
      const receipt=!!s.receipt(row.key),found=pending.some(p=>p.key===row.key)
      if(m8)executionSync('access.reserve',{receipt,found,pending:pending.length})
      else if (receipt || found)
        throw new Problem(409, 'REQUEST_KEY_CONFLICT')
      if (!m8 && pending.length >= 256) throw new Problem(409, 'OUTBOX_FULL')
      const intent = { ...row, at: new Date().toISOString() }
      s.save(kind, 'pending', [...pending, intent])
      return intent
    })
    reserved.add(row.key)
    return saved
  })
  app.post('/api/ui/outbox/retry', async req => {
    const row = schema.extend({confirm:z.literal(true)}).parse(req.body)
    return s.tx(()=>{
      const pending = list(s)
      const original = pending.find(p=>p.key===row.key)
      if(m8&&original)executionSync('access.retry',{
        live:reserved.has(row.key),found:true,entered:!!original.entered,receipt:!!s.receipt(row.key),
        expectedHash:original.hash,hash:row.hash,expectedPath:original.path,path:row.path,
      })
      else if(!reserved.has(row.key)||!original||original.entered||s.receipt(row.key)||
        original.hash!==row.hash||original.path!==row.path)
        throw new Problem(409,'RETRY_UNPROVEN')
      // Invalidate an original request still in transit before allowing
      // the confirmed copy to enter, including a previous retry in transit.
      const nonce = randomUUID()
      original.retry = sha(nonce)
      s.save(kind,'pending',pending)
      return {nonce}
    })
  })
  app.post('/api/ui/outbox/ack', async (req) => {
    const { key, hash } = schema.pick({ key: true, hash: true }).parse(req.body)
    return s.tx(() => {
      const pending = list(s)
      const row = pending.find((x) => x.key === key)
      if(m8)executionSync('access.ack',{found:!!row,hash,expectedHash:row?.hash})
      else if (row && hash !== row.hash) throw new Problem(409, 'REQUEST_KEY_CONFLICT')
      reserved.delete(key)
      if (row)
        s.save(
          kind,
          'pending',
          pending.filter((p) => p.key !== key),
        )
      return { acknowledged: true }
    })
  })
  app.addHook('preHandler', async (req) => {
    if (req.method !== 'POST') return
    const key = req.headers['idempotency-key']
    if (!key && !req.headers['x-canvas-recorded']) return
    const pending=list(s)
    const intent = pending.find((row) => row.key === key)
    if (!intent && !req.headers['x-canvas-recorded']) return
    if(!intent||!req.body)throw new Problem(409,'REQUEST_KEY_CONFLICT')
    const hash=sha(JSON.stringify(req.body))
    const nonce=req.headers['x-canvas-retry']
    if(m8){
      executionSync('access.enter',{
        found:true,live:reserved.has(intent.key),entered:!!intent.entered,receipt:!!s.receipt(intent.key),
        expectedHash:intent.hash,hash,expectedPath:'/api'+intent.path,path:req.url,
        expectedNonce:intent.retry,nonce:nonce===undefined?undefined:typeof nonce==='string'?sha(nonce):'',
      })
    }else{
      if(req.url!=='/api'+intent.path||intent.hash!==hash)throw new Problem(409,'REQUEST_KEY_CONFLICT')
      if (intent.entered || !reserved.has(intent.key) ||
          (intent.retry ? typeof nonce!=='string'||sha(nonce)!==intent.retry : nonce!==undefined))
        throw new Problem(409,'RETRY_UNPROVEN')
    }
    // Persist before any handler, even ones that may fail before claim().
    // A crash from here on leaves an unknown, never a retryable request.
    intent.entered=true
    s.save(kind,'pending',pending)
    reserved.delete(intent.key)
  })
}

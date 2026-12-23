import type { FastifyInstance } from 'fastify'
import { id, Problem } from '../shared/contracts.ts'
import { z } from '../shared/flow.ts'
import { sha } from '../shared/local.ts'
import type { Store } from './store.ts'

const kind = 'pc-web-outbox'
const schema = z.strictObject({
  key: id,
  path: z
    .string()
    .max(300)
    .regex(/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.%-]+)*$/),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
})
type Intent = z.infer<typeof schema> & { at: string }
function list(s: Store) {
  return s.find<Intent[]>(kind, 'pending') ?? []
}
export function readOutbox(s: Store) {
  return list(s).map((row) => {
    const receipt = s.receipt(row.key)
    return { ...row, status: receipt?.status ?? 'unknown', runId: receipt?.runId || undefined }
  })
}
// Store only a digest, a PC route and an opaque ID. Reserving an intent
// never grants an action and never posts the original request on recovery.
export function registerOutbox(app: FastifyInstance, s: Store) {
  app.get('/api/ui/outbox', async () => readOutbox(s))
  app.post('/api/ui/outbox', async (req) => {
    const row = schema.parse(req.body)
    return s.tx(() => {
      const pending = list(s)
      if (s.receipt(row.key) || pending.some((p) => p.key === row.key))
        throw new Problem(409, 'REQUEST_KEY_CONFLICT')
      if (pending.length >= 256) throw new Problem(409, 'OUTBOX_FULL')
      const intent = { ...row, at: new Date().toISOString() }
      s.save(kind, 'pending', [...pending, intent])
      return intent
    })
  })
  app.post('/api/ui/outbox/ack', async (req) => {
    const { key, hash } = schema.pick({ key: true, hash: true }).parse(req.body)
    return s.tx(() => {
      const pending = list(s)
      const row = pending.find((x) => x.key === key)
      if (row && hash !== row.hash) throw new Problem(409, 'REQUEST_KEY_CONFLICT')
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
    const intent = list(s).find((row) => row.key === key)
    if (!intent && !req.headers['x-canvas-recorded']) return
    if (
      !intent ||
      req.url !== '/api' + intent.path ||
      !req.body ||
      intent.hash !== sha(JSON.stringify(req.body))
    )
      throw new Problem(409, 'REQUEST_KEY_CONFLICT')
  })
}

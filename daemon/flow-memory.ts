import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from '../shared/flow.ts'
import { looksSecret, type AgentRole } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { ensure } from './team-plan.ts'
import type { Store } from './store.ts'
import { checkedDirectory } from './workspace.ts'
import {evidence,memoryOrigin} from './memory-evidence.ts'

const dir = z.strictObject({ dir: z.string().min(1).max(2048) })
const pin = dir.extend({
  text: z.string().trim().min(1).max(2048),
  source: z.string().trim().min(1).max(512),
  link:z.strictObject({path:z.string().min(1).max(512),from:z.number().int().positive(),
    to:z.number().int().positive(),session:z.uuid().optional()}).optional(),
  roles: z
    .array(z.enum(['plan', 'code', 'test', 'review']))
    .min(1)
    .max(4),
  expiresAt: z.iso.datetime({ offset: true }),
})
const forget = dir.extend({ id: z.uuid() })
type Item = NonNullable<AgentRole['memories']>[number]
export const space = (root: string) => 'project-memory-' + hashBody(root)
function lookup(store: Store, root: string, id: string) {
  const m = store.find<Item>(space(root), id)
  return m && Date.parse(m.expiresAt) > Date.now() ? m : undefined
}
function allowed(store:Store,root:string,m:Item){
  if(!m.evidence)return true
  const {path,from,to,session,sourceRun}=m.evidence
  // Older session evidence cannot prove which run was pinned. Re-pin it.
  if(session&&!sourceRun)return false
  try{return hashBody(evidence(store,root,{path,from,to,session},sourceRun))===hashBody(m.evidence)}
  catch{return false}
}
export function memoryRef(m:Item){return {id:m.id,digest:hashBody(m)}}
// Fast permission check for remote snapshots. Launch additionally rechecks
// the file and excerpt hashes in memoriesFor. Never include memory text in ACLs.
export function memorySources(store:Store,root:string,refs:ReturnType<typeof memoryRef>[]){
  const runs=new Set<string>()
  for(const ref of refs){
    const m=lookup(store,root,ref.id)
    ensure(m&&m.id===ref.id&&hashBody(m)===ref.digest,'MEMORY_UNAVAILABLE')
    if(/^[\da-f-]{36}$/i.test(m.source))runs.add(m.source)
    if(m.evidence?.session){
      const e=m.evidence
      ensure(e.sourceRun&&memoryOrigin(store,root,e,e.sourceRun).epoch===e.epoch,'MEMORY_SOURCE_CHANGED')
      runs.add(e.sourceRun)
    }
  }
  return [...runs]
}
export function memoriesFor(store: Store, root: string, role: string, ids: string[]) {
  return ids.map((id) => {
    const m = lookup(store, root, id)
    ensure(m && m.id === id && m.roles.includes(role), 'MEMORY_UNAVAILABLE')
    ensure(allowed(store,root,m),'MEMORY_SOURCE_CHANGED')
    return m
  })
}
export function checkMemory(store: Store, root: string, r: AgentRole) {
  if (!r.memories?.length) return
  ensure(
    hashBody(
      memoriesFor(
        store,
        root,
        r.nodeRole!,
        r.memories.map((x) => x.id),
      ),
    ) === hashBody(r.memories),
    'MEMORY_CHANGED',
  )
}
export function memoryRoutes(app: FastifyInstance, store: Store, key: (req: FastifyRequest) => string) {
  app.post('/api/flows/memory/list', async (req) => {
    const root = await checkedDirectory(dir.parse(req.body).dir)
    return {
      items: store
        .keys(space(root))
        .map((id) => lookup(store, root, id))
        .flatMap(m=>!m?[]:[allowed(store,root,m)?m:{...m,text:'근거가 변경되거나 권한이 만료됨 · 재등록 필요',source:'사용 보류',unavailable:true}]),
    }
  })
  app.post('/api/flows/memory/pin', async (req) => {
    const { dir, ...fields } = pin.parse(req.body)
    const root = await checkedDirectory(dir)
    ensure(
      !looksSecret(JSON.stringify(fields)) &&
        !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(fields.text + fields.source),
      'SECRET_DETECTED',
    )
    ensure(Date.parse(fields.expiresAt) > Date.now(), 'MEMORY_EXPIRED')
    const claim = store.claim(key(req), 'pin-project-memory', root, fields, () => {
      const id = randomUUID()
      const {link,...data}=fields
      store.save(space(root), id, { id, ...data, ...(link?{evidence:evidence(store,root,link)}:{}) })
      return { id: '', actionResult: { id } }
    })
    const result = lookup(store, root, (claim.receipt.result as { id: string }).id)
    ensure(result, 'MEMORY_UNAVAILABLE')
    ensure(allowed(store,root,result),'MEMORY_SOURCE_CHANGED')
    return result
  })
  app.post('/api/flows/memory/forget', async (req) => {
    const { dir, id } = forget.parse(req.body),
      root = await checkedDirectory(dir)
    store.claim(key(req), 'forget-project-memory', root, { id }, () => {
      ensure(store.find(space(root), id), 'MEMORY_UNAVAILABLE')
      store.save(space(root), id, { id, forgotten: true })
      return { id: '', actionResult: { id } }
    })
    return { id }
  })
}

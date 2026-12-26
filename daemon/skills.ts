import {effectiveSettings} from './setting-sources.ts'
import {defaultSkillUsers} from './setting-versions.ts'
import { dirname,isAbsolute, relative } from 'node:path'
import { homedir } from 'node:os'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { isPaid, paidProviders, clean, looksSecret, Problem } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { z } from '../shared/flow.ts'
import { directEnabled } from './direct-api.ts'
import { projectRoot } from './bot-state.ts'
import type { Engine } from './engine.ts'
import type { Store } from './store.ts'
import type { FlowRecord } from './flow-library.ts'
import { nativeSkills, readSkillFolder, type SkillInfo } from './resources.ts'
import { profileMatrix, skillDelta } from './skill-delta.ts'
import {
  skillScope,
  skillRoots,
  skillHistory,
  catalog,
  activeSkill,
  type SkillRelease,
  type SkillLink,
  type DefinitionCopy,
} from './skills-catalog.ts'

const providers = z.enum(['codex', 'claude', 'gemini', 'ollama', 'lmstudio', 'isolated', ...paidProviders])
const availableProviders = () => providers.options.filter((k) => k==='isolated' ? process.env.DAYDREAM_ISOLATED_ROLES==='1' : !isPaid(k) || directEnabled(k))
const providerLinks = z
  .array(
    z.strictObject({
      provider: providers,
      instruction: z
        .string()
        .trim()
        .max(2048)
        .refine((s) => s.isWellFormed() && clean(s) === s && !looksSecret(s))
        .default(''),
    }),
  )
  .min(1)
  .max(providers.options.length)
  .refine((v) => new Set(v.map((i) => i.provider)).size === v.length)
const path = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((s) => isAbsolute(s) && clean(s) === s && !looksSecret(s))
const resourceId = z.string().regex(/^skill-[0-9a-f]{24}$/)
const scanInput = z.strictObject({ dir: path })
const revision = z.number().int().positive()
const prior = scanInput.extend({ id: resourceId, revision })
const change = z.discriminatedUnion('action', [
  scanInput.extend({
    action: z.literal('install'),
    source: path.optional(),
    sourceId: resourceId.optional(),
    links: providerLinks,
  }),
  prior.extend({ action: z.literal('link'), links: providerLinks }),
  prior.extend({ action: z.literal('disconnect'), provider: providers }),
  prior.extend({ action: z.literal('update'), links: providerLinks, sourceHash:z.string().regex(/^[a-f0-9]{64}$/).optional() }),
  prior.extend({ action: z.literal('remove') }),
  prior.extend({ action: z.literal('restore'), target: revision }),
])
type Change = z.infer<typeof change>
const commit = z.strictObject({
  change,
  consentHash: z.string().regex(/^[a-f0-9]{64}$/),
  confirmed: z.literal(true),
  acceptConflict: z.boolean().optional(),
})
function need(ok: unknown, code: string, status = 409): asserts ok {
  if (!ok) throw new Problem(status, code)
}
const fold = (s: string) => s.normalize('NFC').toLowerCase()
const same = (a: string, b: string) => !relative(a, b)
const grants = (i: SkillInfo) => [
  ...i.tools.map((s) => '도구 · ' + s),
  ...i.permissions.map((s) => '권한 · ' + s),
  ...i.mcp.map((s) => 'MCP · ' + s),
]
function linkDelta(previous: SkillRelease|undefined, next: SkillRelease) {
  const before=previous?.links??[]
  const after=next.links
  const keys=new Set([...before,...after].map(link=>link.provider))
  return [...keys].map(provider=>{
    const oldLink=before.find(link=>link.provider===provider)
    const newLink=after.find(link=>link.provider===provider)
    const prior=oldLink && previous ? grants(previous.definition.info) : []
    const current=newLink ? grants(next.definition.info) : []
    return {
      provider,
      state:!oldLink?'connect':!newLink?'disconnect':'keep',
      instructionChanged:(oldLink?.instruction??'')!==(newLink?.instruction??''),
      added:current.filter(g=>!prior.includes(g)),
      removed:prior.filter(g=>!current.includes(g)),
    }
  })
}
function validateLinks(links: SkillLink[], d: DefinitionCopy) {
  for (const l of links) {
    need(!isPaid(l.provider) || directEnabled(l.provider), 'SKILL_PROVIDER_DISABLED')
    need(l.provider!=='isolated'||process.env.DAYDREAM_ISOLATED_ROLES==='1','SKILL_PROVIDER_DISABLED')
    need(!d.info.providers?.length || d.info.providers.includes(l.provider), 'SKILL_PROVIDER_MISMATCH')
    need(
      Buffer.byteLength(d.instructions) + Buffer.byteLength(l.instruction) + 256 <= 128 * 1024,
      'RESOURCE_LIMIT',
    )
  }
}
function card(r: SkillRelease) {
  return {
    id: r.id,
    revision: r.revision,
    action: r.action,
    at: r.at,
    removed: r.removed,
    links: r.links,
    source: r.definition.root,
    info: r.definition.info,
    matrix: profileMatrix(r.definition.info,availableProviders(),r.links),
  }
}
function history(s: Store, scope: string, r: SkillRelease) {
  const items = []
  for (let revision = r.revision - 1; revision > 0 && revision >= r.revision - 50; revision--) {
    const old = s.read<SkillRelease>(skillHistory(scope, r.id), String(revision))
    items.push({
      revision,
      at: old.at,
      action: old.action,
      version: old.definition.info.version,
      removed: old.removed,
    })
  }
  return items
}

// Impact is computed from the exact immutable workflow versions, including
// settings edges, and from run inputs. It is part of the confirmation digest.
function affected(s: Store, dir: string, id: string, name: string) {
  const entries: { kind: string; subject: string; role: string; provider: string; state?: string }[] = []
  const touches = (tokens?: string[]) => tokens?.some((t) => t === id || fold(t) === fold(name))
  entries.push(...defaultSkillUsers(s,dir,touches))
  const runs=s.list().filter(run=>same(dir,run.input.dir) && run.sessionState!=='deleted')
  const direct=new Set<string>()
  const sources=new Set<string>()
  const branches:{runId:string;lineage:{session:string;originRun?:string}[]}[]=[]
  for (const run of runs) {
    const ref = { kind: '실행', subject: run.id, state: run.state }
    const ctx=run.hostSessionId?s.find<{skills:{id:string}[];lineage:{session:string;originRun?:string}[]}>('context',run.id):undefined
    if (ctx ? ctx.skills.some(skill=>skill.id===id) : touches(run.input.skills)) {
      entries.push({ ...ref, role: 'single', provider: run.route?.provider ?? run.input.provider ?? '' })
      direct.add(run.id)
      if (run.hostSessionId) sources.add(run.hostSessionId)
    } else if (ctx && ctx.lineage.length>1)
      branches.push({runId:run.id,lineage:ctx.lineage.filter(src=>src.session!==run.hostSessionId)})
    for (const r of Object.values(run.team?.roles ?? {}))
      if (touches(r.skills)) entries.push({ ...ref, role: r.id, provider: r.provider })
  }
  const byId=new Map(runs.map(r=>[r.id,r]))
  for (const branch of branches) {
    if (!branch.lineage.some(src=>src.originRun?direct.has(src.originRun):sources.has(src.session))) continue
    const run=byId.get(branch.runId)!
    entries.push({kind:'연결된 분기',subject:run.id,role:'상위 스킬에 의존',provider:run.route?.provider??'',state:run.state})
  }
  const rules = ['automation-v1', 'bot-rule'].flatMap((kind) =>
    s.keys(kind).map((k) =>
      s.read<{
        botId?: string
        name: string
        enabled: boolean
        config: { flowId?: string; version?: number }
      }>(kind, k),
    ),
  )
  for (const key of s.keys('flow-version')) {
    const { id: flowId, name, version, graph } = s.read<FlowRecord>('flow-version', key)
    const root = graph.nodes.find((n) => n.kind === 'Workspace')?.config.dir
    if (!root || !same(dir, root)) continue
    for (const agent of graph.nodes.filter((n) => n.kind === 'Agent')) {
      if (!touches(effectiveSettings(graph,agent).shared('skills'))) continue
      const row = { role: agent.id, provider: agent.config.provider ?? '' }
      entries.push({ kind: '흐름', subject: name + ' v' + version, ...row })
      for (const r of rules.filter((r) => r.config.flowId === flowId && r.config.version === version)) {
        entries.push({
          kind: r.botId ? '봇 자동화' : '자동화',
          subject: r.name,
          state: r.enabled ? '활성' : '꺼짐',
          ...row,
        })
      }
    }
  }
  return entries
}

async function scan(engine: Engine, input: z.infer<typeof scanInput>) {
  const s = engine.store,
    dir = await projectRoot(engine.home, input.dir),
    scope = skillScope(dir)
  const native = await nativeSkills(dir,s)
  const rows = catalog(s, scope)
  const observed = await Promise.all(
    rows.map(async (r) => {
      if (r.removed) return {state:'removed'}
      try {
        const live = await readSkillFolder(r.definition.root)
        if (live.info.fingerprint === r.definition.info.fingerprint)
          return { state:'current', hash:live.info.fingerprint }
        return { state:'changed',hash:live.info.fingerprint,delta:skillDelta(r.definition,live),
          matrix:profileMatrix(live.info,availableProviders(),r.links) }
      } catch {
        return {state:'unavailable'}
      }
    }),
  )
  need(skillScope(dir) === scope, 'SKILL_PROJECT_CHANGED')
  const available = native.skills.filter(
    (i) => !rows.some((r) => r.id === i.id || same(r.definition.root, native.origins.get(i.id)!)),
  )
  const managed = rows.map((r, index) => {
    const data = card(r)
    return {
      ...data,
      history: history(s, scope, r),
      observation: observed[index].state,
      sourceUpdate:observed[index],
      conflict: [
        ...available,
        ...rows.filter((x) => x.id !== r.id && activeSkill(x)).map((x) => x.definition.info),
      ].some((i) => fold(i.name) === fold(data.info.name)),
    }
  })
  return { dir, roots:skillRoots(s,scope), managed, available:available.map(item=>({
    ...item,matrix:profileMatrix(item,availableProviders(),[]),
  })), warnings: native.warnings, providers: availableProviders() }
}

async function plan(engine: Engine, input: Change) {
  const s = engine.store,
    dir = await projectRoot(engine.home, input.dir),
    scope = skillScope(dir)
  const native = await nativeSkills(dir,s)
  let incoming: DefinitionCopy | undefined
  if (input.action === 'install') {
    need(!!input.source !== !!input.sourceId, 'SKILL_SOURCE_REQUIRED', 400)
    const root = input.source ?? native.origins.get(input.sourceId!)
    need(root, 'SKILL_NOT_FOUND', 404)
    incoming = await readSkillFolder(await projectRoot(engine.home, root))
  } else if (input.action === 'update') {
    const current = s.read<SkillRelease>(scope, input.id)
    incoming = await readSkillFolder(await projectRoot(engine.home, current.definition.root))
  }
  // Resolve the current revision after the final async filesystem read.
  need(skillScope(dir) === scope, 'SKILL_PROJECT_CHANGED')
  const rows = catalog(s, scope)
  let id: string,
    definition: DefinitionCopy,
    links: SkillLink[],
    removed = false,
    old: SkillRelease | undefined
  if (input.action === 'install') {
    definition = incoming!
    const root = definition.root
    const nativeId = [...native.origins].find(([, path]) => same(path, root))?.[0]
    id = nativeId ?? definition.info.id
    need(!rows.some((r) => r.id === id || same(root, r.definition.root)), 'SKILL_ALREADY_MANAGED')
    need(rows.length < 256, 'RESOURCE_LIMIT')
    links = input.links
  } else {
    id = input.id
    old = s.read<SkillRelease>(scope, id)
    need(old.id === id && old.revision === input.revision, 'SKILL_CHANGED')
    need(!old.removed || input.action === 'restore', 'SKILL_REMOVED')
    definition = old.definition
    links = old.links
    switch (input.action) {
      case 'update':
        definition = incoming!
        if(input.sourceHash)need(input.sourceHash===definition.info.fingerprint,'SKILL_CHANGED')
        need(
          same(old.definition.root, definition.root) &&
            fold(definition.info.name) === fold(old.definition.info.name),
          'SKILL_IDENTITY_CHANGED',
        )
        links = input.links
        break
      case 'link':
        links = input.links
        break
      case 'disconnect':
        need(
          links.some((l) => l.provider === input.provider),
          'SKILL_LINK_MISSING',
        )
        links = links.filter((l) => l.provider !== input.provider)
        break
      case 'remove':
        links = []
        removed = true
        break
      case 'restore': {
        need(input.target < old.revision, 'SKILL_HISTORY_REQUIRED', 400)
        const target = s.read<SkillRelease>(skillHistory(scope, id), String(input.target))
        need(
          target.id === id && target.revision === input.target && !target.removed,
          'SKILL_HISTORY_REQUIRED',
        )
        definition = target.definition
        links = target.links
        break
      }
    }
  }
  validateLinks(links, definition)
  const previous = old && !old.removed && old.links.length ? grants(old.definition.info) : []
  const added = links.length ? grants(definition.info).filter((g) => !previous.includes(g)) : []
  const conflicts = [
    ...rows
      .filter((r) => r.id !== id && activeSkill(r))
      .map((r) => ({ id: r.id, source: r.definition.root, name: r.definition.info.name })),
    ...native.skills
      .filter(
        (i) =>
          i.id !== id &&
          !rows.some((r) => r.id === i.id || same(r.definition.root, native.origins.get(i.id)!)),
      )
      .map(({ id, source, name }) => ({ id, source, name })),
  ].filter((i) => fold(i.name) === fold(definition.info.name))
  const next: SkillRelease = {
    id,
    definition,
    links,
    removed,
    action: input.action,
    revision: (old?.revision ?? 0) + 1,
    at: '',
  }
  const summary = {
    dir,
    id,
    action: input.action,
    previous: old ? { ...card(old), instructions: old.definition.instructions } : undefined,
    proposed: { ...card(next), instructions: definition.instructions },
    added,
    linkDelta:linkDelta(old,next),
    conflicts,
    impact: affected(s, dir, id, definition.info.name),
    restorePoint: old?.revision ?? 0,
    delta:old?skillDelta(old.definition,definition):undefined,
  }
  return { scope, next, preview: { ...summary, consentHash: hashBody([scope, input, summary]) } }
}

export function registerSkills(app: FastifyInstance, engine: Engine, key: (req: FastifyRequest) => string) {
  const s = engine.store
  const rootInput=scanInput.extend({
    action:z.enum(['list','add','remove']),
    path:path.optional(),
    confirm:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  app.post('/api/skills/roots',async req=>{
    const input=rootInput.parse(req.body)
    const dir=await projectRoot(engine.home,input.dir),scope=skillScope(dir)
    const previous=skillRoots(s,scope)
    if(input.action==='list')return {dir,...previous}
    need(input.path,'SKILL_SOURCE_REQUIRED',400)
    const k=input.confirm?key(req):undefined
    if(k&&s.receipt(k))
      return s.claim(k,'skill-roots',scope,input,()=>{throw new Problem(409,'SKILL_CHANGED')}).receipt.result
    const next={revision:previous.revision+1,items:[...previous.items]}
    if(input.action==='remove'){
      next.items=next.items.filter(x=>!same(x.path,input.path!))
      need(next.items.length!==previous.items.length,'SKILL_ROOT_MISSING')
    }else{
      const root=await projectRoot(engine.home,input.path)
      need(!same(root,homedir())&&!same(root,dirname(root))&&!same(root,dir),'SKILL_ROOT_TOO_BROAD')
      const identity=skillScope(root)
      need(!previous.items.some(x=>same(x.path,root)||x.identity===identity),'SKILL_ROOT_DUPLICATE')
      need(next.items.length<12,'RESOURCE_LIMIT')
      next.items.push({path:root,identity,id:hashBody([scope,identity,next.revision]).slice(0,16)})
    }
    const fingerprint=hashBody([scope,input.action,previous,next])
    if(!k)return {dir,previous,next,fingerprint}
    return s.claim(k,'skill-roots',scope,input,()=>{
      need(!engine.stopped&&scope===skillScope(dir)&&input.confirm===fingerprint&&
        skillRoots(s,scope).revision===previous.revision,'SKILL_ROOT_CHANGED')
      if(input.action==='add')need(skillScope(next.items.at(-1)!.path)===next.items.at(-1)!.identity,'SKILL_ROOT_CHANGED')
      s.save('skill-search-roots',scope,next)
      return {id:'',actionResult:{dir,...next}}
    }).receipt.result
  })
  app.post('/api/skills/scan', async (req) => scan(engine, scanInput.parse(req.body)))
  app.post('/api/skills/preview', async (req) => (await plan(engine, change.parse(req.body))).preview)
  const confirm = async (req: FastifyRequest) => {
    const request = commit.parse(req.body),
      k = key(req)
    const expected = (req.params as { id?: string }).id
    if (expected) {
      const x = request.change
      need(
        (x.action === 'install' && x.sourceId === expected) || (x.action === 'link' && x.id === expected),
        'SKILL_IDENTITY_CHANGED',
        400,
      )
    }
    const p = s.receipt(k) ? undefined : await plan(engine, request.change)
    const claim = s.claim(k, 'skill-change', expected ?? 'catalog', request, () => {
      need(p && !engine.stopped, 'STOPPING')
      const { scope, next, preview } = p
      need(preview.consentHash === request.consentHash && scope === skillScope(preview.dir), 'SKILL_CHANGED')
      if (preview.conflicts.length && ['install', 'link', 'update', 'restore'].includes(next.action))
        need(request.acceptConflict, 'SKILL_CONFLICT')
      const existing = s.find<SkillRelease>(scope, next.id)
      need((existing?.revision ?? 0) === preview.restorePoint, 'SKILL_CHANGED')
      // Immutable installation, history pointer and receipt commit together.
      // A crash between writes rolls back all three via SQLite.
      const historyKey = skillHistory(scope, next.id)
      need(!s.find(historyKey, String(next.revision)), 'SKILL_CHANGED')
      next.at = new Date().toISOString()
      s.save(historyKey, String(next.revision), next)
      s.save(scope, next.id, next)
      return { id: '', actionResult: { id: next.id, revision: next.revision, removed: next.removed } }
    })
    return claim.receipt.result
  }
  app.post('/api/skills/confirm', confirm)
  app.post('/api/skills/:id/link', confirm)
}

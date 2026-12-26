import { lstatSync } from 'node:fs'
import { hostname } from 'node:os'
import { relative } from 'node:path'
import { hashBody } from '../shared/local.ts'
import { Problem } from '../shared/contracts.ts'
import type { SkillInfo } from './resources.ts'
import type { Store } from './store.ts'

export type DefinitionCopy = { root: string; info: SkillInfo; instructions: string }
export type SkillLink = { provider: string; instruction: string }
export type SkillRoot = {path:string;identity:string;id:string}
export type SkillRoots = {revision:number;items:SkillRoot[]}
export const skillRoots=(store:Store,scope:string):SkillRoots=>
  store.find<SkillRoots>('skill-search-roots',scope)??{revision:0,items:[]}
export type SkillRelease = {
  id: string
  revision: number
  action: string
  at: string
  definition: DefinitionCopy
  links: SkillLink[]
  removed: boolean
}
export const skillScope = (dir: string) => {
  const st = lstatSync(dir, { bigint: true })
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Problem(409, 'SKILL_PROJECT_CHANGED')
  return (
    'skills-' + hashBody([hostname(), dir, st.dev.toString(), st.ino.toString(), st.birthtimeNs.toString()])
  )
}
export const skillHistory = (scope: string, id: string) => scope + '/' + id
export function catalog(store: Store, scope: string) {
  return store.keys(scope).map((id) => {
    const row = store.read<SkillRelease>(scope, id)
    if (row.id !== id) throw new Problem(503, 'DAMAGED_RECORD')
    return row
  })
}
export const activeSkill = (row: SkillRelease) => !row.removed && row.links.length > 0
const linkedFingerprint = (row:SkillRelease, provider:string, link?:SkillLink) =>
  hashBody([row.id,row.revision,row.definition.info.fingerprint,provider,link])

// Check the DayDream-controlled grants synchronously at the last dispatch
// boundary as well as when a checkpoint is used. An earlier inventory may
// have finished before the user disconnected a provider or removed a root.
export function checkSkillLinks(store:Store,dir:string,provider:string,
  skills:readonly Pick<SkillInfo,'id'|'source'|'fingerprint'>[]) {
  if (!skills.length) return
  const scope=skillScope(dir)
  for (const skill of skills) {
    const managed=store.find<SkillRelease>(scope,skill.id)
    if (managed || skill.source.startsWith('managed/')) {
      const link=managed?.links.find(item=>item.provider===provider)
      if (!managed || managed.id!==skill.id || !activeSkill(managed) || !link ||
          linkedFingerprint(managed,provider,link)!==skill.fingerprint)
        throw new Problem(409,'RESOURCE_CHANGED')
    } else if (skill.source.startsWith('custom/')) {
      const [,id]=skill.source.split('/')
      if (!id || !skillRoots(store,scope).items.some(item=>item.id===id))
        throw new Problem(409,'CONTEXT_REVOKED')
    }
  }
}

// An installation shadows the native definition at this source inside this
// project. Removing a link must never silently fall back to that definition.
export function mergeManaged(
  store: Store,
  dir: string,
  provider: string,
  scan: {
    skills: SkillInfo[]
    origins: Map<string, string>
    content: Map<string, string>
  },
) {
  const rows = catalog(store, skillScope(dir))
  if (!rows.length) return
  scan.skills = scan.skills.filter((item) => {
    const root = scan.origins.get(item.id)
    if (!rows.some((r) => r.id === item.id || (root && !relative(root, r.definition.root)))) return true
    scan.content.delete(item.id)
    return false
  })
  for (const row of rows) {
    if (!activeSkill(row)) continue
    const {
      definition: { info, instructions },
      id,
      links,
      revision,
    } = row
    const link = links.find((item) => item.provider === provider)
    const blocked = !!provider && !link
    const text = instructions + (link?.instruction ? '\n\n[' + provider + ']\n' + link.instruction : '')
    const entry: SkillInfo = {
      ...info,
      id,
      scope: 'managed',
      provider: links.length === 1 ? links[0].provider : 'shared',
      providers: links.map((l) => l.provider),
      duplicate: false,
      source: 'managed/' + id + '/r' + revision + '/SKILL.md',
      preview: text.slice(0, 512),
      compatibility: blocked ? 'blocked' : info.compatibility,
      issues: blocked ? ['SKILL_PROVIDER_MISMATCH'] : [],
      // A disconnect and subsequent restore cannot revive an old authorization.
      fingerprint: linkedFingerprint(row,provider,link),
    }
    scan.skills.push(entry)
    if (!blocked) scan.content.set(id, text)
  }
}

import {nodeRuntime} from './rust-host.ts'
import {pinnedHook,hookSkipped} from './hook-drift.ts'
// DEV-14. Inventory and selection are read-only. Only a selected, approved
// host check can run. Native configuration is evidence of definition, not use.
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, mkdtemp, rmdir } from 'node:fs/promises'
import { homedir, hostname, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { clean, looksSecret, Problem } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import { approvedPath, checkedDirectory, textFile } from './workspace.ts'
import { prepareRunner, runManaged } from './runner.ts'
import type { Store } from './store.ts'
import { mergeManaged, skillRoots, skillScope, type DefinitionCopy } from './skills-catalog.ts'

type Location = { root: string; scope: 'user' | 'project' | 'managed'; provider: string; path: string; custom?:string }
type Reference = { path: string; bytes: number; hash: string; includeInPrompt: boolean }
type Resource = {
  id: string
  name: string
  scope: Location['scope']
  provider: string
  source: string
  fingerprint: string
  references: Reference[]
  issues: string[]
  preview: string
}
export type SkillInfo = Resource & {
  providers?: string[]
  version: string
  description: string
  duplicate: boolean
  tools: string[]
  mcp: string[]
  models: string[]
  permissions: string[]
  compatibility: 'prompt_only' | 'unverified' | 'blocked'
}
export type HookInfo = Resource & {
  command: string
  event: string
  order: number
  matcher: string
  executable: boolean
  status: 'unobserved' | 'requires_approval'
  policy: 'disabled_by_host' | 'native_unverified' | 'requires_approval' | 'unsupported'
  target: string
}
type Scan = { skills: SkillInfo[]; hooks: HookInfo[]; warnings: string[] }
type Inventory = Scan & { content: Map<string, string>; origins: Map<string, string> }

const key = (value: string) => value.normalize('NFC').toLowerCase()
const source = (loc: Location) =>
  (loc.custom ? 'custom/'+loc.custom+'/' : loc.scope === 'user' ? '~/' : loc.scope === 'managed' ? 'managed/' : './') + loc.path
const identity = (kind: string, loc: Location, index = 0) =>
  kind + '-' + hashBody([hostname(), loc, index]).slice(0, 24)
const issue = (error: unknown) => (error instanceof Problem ? error.message : 'RESOURCE_UNAVAILABLE')
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
function check(ok: unknown, code = 'RESOURCE_UNSAFE'): asserts ok {
  if (!ok) throw new Problem(409, code)
}
function safeLabel(value: unknown, fallback = '') {
  return typeof value === 'string' && /^[\p{L}\p{N}_.:/@ +-]{1,100}$/u.test(value) && !looksSecret(value)
    ? value
    : fallback
}
function safePath(path: string) {
  check(!looksSecret(path))
  try {
    return approvedPath(path)
  } catch {
    throw new Problem(409, 'RESOURCE_UNSAFE_PATH')
  }
}
function safeText(path: string, bytes: Buffer) {
  const value = textFile(path, bytes).content.replace(/^\uFEFF/, '')
  check(!looksSecret(value), 'RESOURCE_SECRET')
  return value
}

// Validate every directory, including the configuration root. Never follow
// junctions, links, hardlinked files, or paths swapped during an open/read.
async function folder(root: string, path: string) {
  let dir = root
  try {
    for (const part of path.split('/')) {
      dir = join(dir, part)
      check((await lstat(dir)).isDirectory())
    }
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
  await checkedDirectory(dir)
  return true
}
async function entries(root: string, path: string) {
  if (!(await folder(root, path))) return []
  const dirs = await readdir(join(root, path), { withFileTypes: true })
  check(dirs.length <= 256, 'RESOURCE_LIMIT')
  return dirs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}
async function read(root: string, path: string) {
  const parent = path.slice(0, path.lastIndexOf('/'))
  if (path.includes('/') && !(await folder(root, parent))) return null
  const abs = join(root, path)
  const st = await lstat(abs, { bigint: true }).catch((error) => {
    if (!isMissing(error)) throw error
    return null
  })
  if (!st) return null
  check(st.isFile() && st.nlink === 1n && relative(abs, await realpath(abs)) === '')
  check(st.size <= 128n * 1024n, 'RESOURCE_LIMIT')
  const file = await open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stamp = (s: NonNullable<typeof st>) =>
      [s.dev, s.ino, s.mtimeNs, s.ctimeNs, s.size, s.nlink].join(':')
    check(stamp(st) === stamp(await file.stat({ bigint: true })))
    const bytes = Buffer.alloc(Number(st.size) + 1)
    const { bytesRead } = await file.read(bytes)
    check(bytesRead === Number(st.size) && stamp(st) === stamp(await lstat(abs, { bigint: true })))
    return bytes.subarray(0, bytesRead)
  } finally {
    await file.close()
  }
}
const ref = (path: string, data: Buffer, includeInPrompt = false): Reference => ({
  path,
  bytes: data.length,
  hash: sha(data),
  includeInPrompt,
})

// Only static scalar and simple list metadata. Never evaluate YAML tags,
// interpolations, executable directives or provider-specific tool grants.
function header(doc: string) {
  const split = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(doc)
  check(split, 'SKILL_HEADER_REQUIRED')
  const fields = new Map<string, string>()
  let current = ''
  for (const line of split[1].split(/\r?\n/)) {
    const match = /^([\w-]+):[ \t]*(.*)$/.exec(line)
    if (match) {
      current = match[1].toLowerCase()
      check(!fields.has(current), 'SKILL_HEADER_CONFLICT')
      fields.set(current, match[2].trim().replace(/^[|>][-+]?$/, ''))
    } else if (current && /^\s+\S/.test(line)) {
      fields.set(current, (fields.get(current) + ' ' + line.trim().replace(/^-\s+/, ',')).trim())
    }
  }
  const get = (field: string) => (fields.get(field) ?? '').replace(/^(['"])(.*)\1$/, '$2')
  const list = (field: string) => {
    const raw = get(field)
      .trim()
      .replace(/^\[(.*)\]$/, '$1')
    // Keep complete permission patterns such as Bash(git status:*) visible at review.
    const values = raw
      .split(/[()]/.test(raw) ? /,/ : /[,\s]+/)
      .map((v) => v.trim().replace(/^(['"])(.*)\1$/, '$2'))
      .filter(Boolean)
    check(values.length <= 32 && values.every((v) => v.length <= 256), 'RESOURCE_LIMIT')
    check(values.every((v) => clean(v) === v && !looksSecret(v)))
    if (field === 'providers')
      check(
        values.every((v) => safeLabel(v)),
        'SKILL_PROVIDER_MISMATCH',
      )
    return values
  }
  const name = safeLabel(get('name'))
  const declared=(...fields:string[])=>{
    const names=[...new Set(fields.flatMap(list))]
    check(names.length<=64,'RESOURCE_LIMIT')
    return names
  }
  const description = clean(get('description')).slice(0, 512)
  const body = doc.slice(split[0].length).trim()
  check(name && description && body, 'SKILL_HEADER_REQUIRED')
  return {
    name,
    description,
    body,
    version: safeLabel(get('version'), 'unknown'),
    models: list('models').concat(list('model')),
    permissions: declared('permissions','required-permissions'),
    tools: declared('allowed-tools','tools','required-tools'),
    mcp: declared('mcp','mcp-servers','required-mcp'),
    providers: list('providers'),
  }
}

async function skill(scan: Inventory, loc: Location, target: string) {
  const id = identity('skill', loc)
  scan.origins.set(id, dirname(join(loc.root, loc.path)))
  const info: SkillInfo = {
    id,
    scope: loc.scope,
    provider: loc.provider,
    source: source(loc),
    name: loc.path.split('/').at(-2)!,
    version: 'unknown',
    duplicate: false,
    fingerprint: '',
    compatibility: 'blocked',
    description: '',
    tools: [],
    models: [],
    permissions: [],
    mcp: [],
    preview: '',
    issues: [],
    references: [],
  }
  try {
    const bytes = await read(loc.root, loc.path)
    check(bytes, 'SKILL_DEFINITION_MISSING')
    const doc = safeText(loc.path, bytes)
    const { body, providers, ...metadata } = header(doc)
    Object.assign(info, metadata, { providers })
    info.preview = body.slice(0, 512)
    if (target && providers.length) check(providers.includes(target), 'SKILL_PROVIDER_MISMATCH')
    const prefix = loc.path.slice(0, -'SKILL.md'.length)
    const paths = new Set<string>()
    // Text references named in the instructions are part of the approved
    // payload. Scripts and other assets affect the fingerprint only.
    for (const match of body.matchAll(/\]\(\s*<?([^)\s>]+)|`([^`\r\n]+)`/g)) {
      const value = (match[1] ?? match[2]).split('#')[0].replace(/^\.\//, '')
      if (!value || /^https?:\/\//i.test(value)) continue
      if (!match[1] && !/^(references|scripts|assets)\/[\p{L}\p{N}_.\/-]+$/u.test(value)) continue
      if (!/\.[\w-]+$/.test(value) && !value.startsWith('.env')) continue
      paths.add(safePath(value))
    }
    check(paths.size <= 32, 'RESOURCE_LIMIT')
    let instructions = body
    for (const path of [...paths].sort()) {
      const data = await read(loc.root, prefix + path)
      check(data, 'SKILL_REFERENCE_MISSING')
      const deliver = /\.(md|txt)$/i.test(path)
      if (deliver) instructions += '\n\n[' + path + ']\n' + safeText(path, data)
      info.references.push(ref(path, data, deliver))
      check(Buffer.byteLength(instructions) <= 128 * 1024, 'RESOURCE_LIMIT')
    }
    info.compatibility =
      info.tools.length ||
      info.mcp.length ||
      info.permissions.length ||
      info.models.length ||
      loc.path.includes('/plugins/cache/') ||
      (target && loc.provider !== 'shared' && loc.provider !== target)
        ? 'unverified'
        : 'prompt_only'
    info.fingerprint = hashBody([id, sha(bytes), info.references])
    scan.content.set(id, instructions)
  } catch (error) {
    info.issues.push(issue(error))
    info.fingerprint = hashBody([id, info.issues])
  }
  scan.skills.push(info)
}
async function skillsIn(scan: Inventory, loc: Location, target: string) {
  for (const item of await entries(loc.root, loc.path)) {
    if (!item.isDirectory() && !item.isSymbolicLink()) continue
    let path: string
    try {
      path = (loc.path ? loc.path + '/' : '') + safePath(item.name)
    } catch {
      scan.warnings.push(source(loc) + ' RESOURCE_UNSAFE_PATH')
      continue
    }
    check(scan.skills.length < 256, 'RESOURCE_LIMIT')
    if (item.name === '.system' && loc.path.endsWith('/skills'))
      await skillsIn(scan, { ...loc, path }, target)
    else await skill(scan, { ...loc, path: path + '/SKILL.md' }, target)
  }
}

// Cached plugin versions are candidates only. Their presence does not prove
// the plugin is enabled, and discovery never loads the plugin itself.
async function pluginSkills(scan: Inventory, loc: Location, target: string) {
  let paths = [loc.path]
  for (let depth = 0; depth < 3; depth++) {
    const next: string[] = []
    for (const path of paths) {
      for (const entry of await entries(loc.root, path)) {
        if (!entry.isDirectory()) continue
        check(next.length < 128, 'RESOURCE_LIMIT')
        next.push(path + '/' + safePath(entry.name))
      }
    }
    paths = next
  }
  for (const path of paths) await skillsIn(scan, { ...loc, path: path + '/skills' }, target)
}

type Definition = {
  event: string
  name?: string
  matcher?: string
  script?: string
  command?: string
  args?: unknown
  type?: string
}
function definitions(loc: Location, bytes: Buffer): Definition[] {
  const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  // Avoid interpreting arbitrary TOML as shell commands. An unrecognised
  // declaration stays visible and non-executable.
  if (loc.path.endsWith('.toml')) {
    const items: Definition[] = []
    let event = ''
    for (const line of value.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) {
        const table = /^\s*\[\[?hooks(?:\.([\w]+))?/.exec(line)
        event = table ? table[1] || 'unknown' : ''
        if (event) items.push({ event })
      } else if (/^\s*hooks\s*=/.test(line)) items.push({ event: 'unknown' })
      else if (event && /^\s*command\s*=/.test(line)) {
        items[items.length - 1].command = /^\s*command\s*=\s*["']([^"']+)["']/.exec(line)?.[1]
      }
    }
    return items.filter((item, i) => item.command || items[i + 1]?.event !== item.event)
  }
  const settings = JSON.parse(value)
  if (loc.provider === 'host') {
    check(Array.isArray(settings.hooks) && Object.keys(settings).length === 1, 'HOOK_CONFIG_INVALID')
    return settings.hooks.map((item: Definition) => {
      check(
        item &&
          typeof item === 'object' &&
          Object.keys(item).every((k) => ['name', 'event', 'script'].includes(k)),
        'HOOK_CONFIG_INVALID',
      )
      return { event: item.event, name: item.name, script: item.script }
    })
  }
  if (!settings.hooks) return []
  const items: Definition[] = []
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      const hooks = Array.isArray(group?.hooks) ? group.hooks : [group]
      for (const item of hooks) {
        items.push({
          event,
          name: item?.name,
          matcher: group?.matcher,
          command: item?.command,
          args: item?.args,
          type: item?.type,
        })
        check(items.length <= 128, 'RESOURCE_LIMIT')
      }
    }
  }
  return items
}

async function hookFiles(root: string, path: string, depth = 0, files: Reference[] = []) {
  check(depth <= 3, 'RESOURCE_LIMIT')
  for (const file of await entries(root, path)) {
    if (file.name.endsWith('.sample')) continue
    const child = path + '/' + safePath(file.name)
    if (file.isDirectory()) await hookFiles(root, child, depth + 1, files)
    else {
      check(files.length < 64, 'RESOURCE_LIMIT')
      const data = await read(root, child)
      check(data)
      files.push(ref(child, data))
    }
  }
  return files
}

function nativeCommand(def: Definition) {
  // No shell expansion or arbitrary argument echo. Only a directly named
  // project script can be resolved. Everything else remains unverified.
  if (typeof def.command !== 'string' || looksSecret(def.command)) return
  const text =
    def.command + ' ' + (Array.isArray(def.args) && typeof def.args[0] === 'string' ? def.args[0] : '')
  const m =
    /^\s*(?:(node|bash|sh|python3?|pwsh|powershell)\s+)?["']?(?:(?:\$\{(?:CLAUDE_PROJECT_DIR|GEMINI_PROJECT_DIR)\}|\.(?=[\\/]))[\\/])?([\p{L}\p{N}_.\\/+-]+\.(?:[cm]?js|ps1|sh|py|cmd|bat|ts))["']?(?:\s|$)/u.exec(
      text,
    )
  if (!m) return
  const prefix = /^(\.(?:codex|claude|gemini)[\\/])/.exec(m[2])?.[1] ?? ''
  const path = prefix.replaceAll('\\', '/') + safePath(m[2].slice(prefix.length))
  return { command: (m[1] ? m[1] + ' ' : '') + path, path }
}
async function hooksIn(scan: Inventory, loc: Location, target: string, project: string) {
  const config = await read(loc.root, loc.path)
  if (!config) return
  const host = loc.provider === 'host'
  const items = definitions(loc, config)
  check(items.length <= 64, 'RESOURCE_LIMIT')
  if (!items.length) return
  let directory: Reference[] = []
  let dirIssue = ''
  try {
    directory = await hookFiles(loc.root, loc.path.slice(0, loc.path.lastIndexOf('/')) + '/hooks')
  } catch (error) {
    dirIssue = issue(error)
  }
  for (const [index, item] of items.entries()) {
    const id = identity('hook', loc, index)
    const event = safeLabel(item.event, 'unknown')
    const name = safeLabel(item.name, event)
    const info: HookInfo = {
      id,
      scope: loc.scope,
      provider: loc.provider,
      source: source(loc),
      event,
      name,
      target,
      order: index + 1,
      matcher: safeLabel(item.matcher, item.matcher ? 'unverified' : ''),
      command: 'unverified',
      preview: '',
      executable: false,
      status: 'unobserved',
      policy: host ? 'unsupported' : 'native_unverified',
      references: [],
      issues: [],
      fingerprint: '',
    }
    try {
      if (host) {
        check(!dirIssue, dirIssue)
        check(
          ['sessionOpen','beforeModel','afterModel','beforeCheck','afterCheck'].includes(event) &&
            item.name === name &&
            name.trim() !== '' &&
            typeof item.script === 'string' &&
            /^hooks\/[\p{L}\p{N}_.-]+\.mjs$/u.test(item.script),
          'HOOK_DEFINITION_INVALID',
        )
        const script = '.agents/' + safePath(item.script)
        const data = await read(loc.root, script)
        check(data && data.length <= 16 * 1024, 'HOOK_SCRIPT_INVALID')
        check(
          directory.some((file) => file.path === script && file.hash === sha(data)),
          'HOOK_CHANGED',
        )
        const code = safeText(script, data)
        check(/^\s*export\s+default\s+/.test(code), 'HOOK_SCRIPT_INVALID')
        info.preview = code
        info.command = 'node --permission ' + script
        info.references.push(ref(script, data))
        info.executable = true
        info.status = 'requires_approval'
        info.policy = 'requires_approval'
      } else {
        if (dirIssue) info.issues.push(dirIssue)
        const cmd = nativeCommand(item)
        check(cmd, 'HOOK_TARGET_UNVERIFIED')
        info.command = cmd.command
        const bytes = await read(project, cmd.path)
        check(bytes, 'HOOK_TARGET_UNVERIFIED')
        info.references.push(ref(cmd.path, bytes))
      }
    } catch (error) {
      info.issues.push(issue(error))
    }
    info.fingerprint = hashBody([id, project, target, sha(config), directory, info.references, info.issues])
    scan.hooks.push(info)
  }
}
async function gitHooks(scan: Inventory, root: string, target: string) {
  const files = await hookFiles(root, '.git/hooks')
  const loc: Location = { root, path: '.git/hooks', scope: 'project', provider: 'git' }
  for (const [index, file] of files.entries()) {
    const id = identity('hook', { ...loc, path: file.path })
    const event = file.path.slice('.git/hooks/'.length)
    scan.hooks.push({
      id,
      name: event,
      event,
      scope: loc.scope,
      provider: loc.provider,
      target,
      source: './' + file.path,
      order: index + 1,
      matcher: '',
      command: 'git',
      executable: false,
      status: 'unobserved',
      policy: 'disabled_by_host',
      references: [file],
      issues: [],
      fingerprint: hashBody([id, files]),
      preview: '',
    })
  }
}

const emptyScan = (): Inventory => ({
  skills: [],
  hooks: [],
  warnings: [],
  content: new Map(),
  origins: new Map(),
})
export async function readSkillFolder(dir: string): Promise<DefinitionCopy> {
  const root = await checkedDirectory(dir)
  const scan = emptyScan()
  await skill(scan, { root, scope: 'managed', provider: 'shared', path: 'SKILL.md' }, '')
  const info = scan.skills[0]
  check(info.compatibility !== 'blocked', info.issues[0] ?? 'SKILL_UNAVAILABLE')
  return { root, info, instructions: scan.content.get(info.id)! }
}
export async function nativeSkills(dir: string, store?: Store) {
  const { skills, origins, warnings } = await inventory(dir, '',false,store,false)
  return { skills, origins, warnings }
}
async function inventory(dir: string, target: string, hostsOnly = false, store?: Store, managed=true) {
  const project = await checkedDirectory(dir)
  const scan = emptyScan()
  const attempt = async (loc: Location, read: () => Promise<void>) => {
    try {
      await read()
    } catch (error) {
      scan.warnings.push(source(loc) + ' ' + issue(error))
    }
  }
  for (const scope of ['project', 'user'] as const) {
    const root = scope === 'user' ? await checkedDirectory(homedir()).catch(() => null) : project
    if (!root) {
      scan.warnings.push('USER_HOME_UNAVAILABLE')
      continue
    }
    const host = { root, scope, path: '.agents/hooks.json', provider: 'host' }
    await attempt(host, () => hooksIn(scan, host, target, project))
    if (hostsOnly) continue
    for (const provider of ['shared', 'codex', 'claude', 'gemini']) {
      const path = '.' + (provider === 'shared' ? 'agents' : provider) + '/skills'
      const loc = { root, scope, path, provider }
      await attempt(loc, () => skillsIn(scan, loc, target))
    }
    if (scope === 'user') {
      const loc = { root, scope, path: '.codex/plugins/cache', provider: 'codex' }
      await attempt(loc, () => pluginSkills(scan, loc, target))
    }
    for (const path of [
      '.codex/config.toml',
      '.codex/hooks.json',
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.gemini/settings.json',
    ]) {
      const loc = { root, scope, path, provider: path.slice(1, path.indexOf('/')) }
      await attempt(loc, () => hooksIn(scan, loc, target, project))
    }
  }
  if (!hostsOnly) {
    if (process.platform === 'win32') {
      const data = process.env.ProgramData ?? 'C:\\ProgramData'
      const programs = process.env.ProgramFiles ?? 'C:\\Program Files'
      for (const [root, provider, path] of [
        [data, 'codex', 'OpenAI/Codex/hooks.json'],
        [data, 'codex', 'OpenAI/Codex/config.toml'],
        [data, 'codex', 'OpenAI/Codex/requirements.toml'],
        [programs, 'claude', 'ClaudeCode/managed-settings.json'],
        [data, 'gemini', 'gemini-cli/settings.json'],
        [data, 'gemini', 'gemini-cli/system-defaults.json'],
      ]) {
        const loc = { root, scope: 'managed' as const, path, provider }
        await attempt(loc, async () => {
          await checkedDirectory(root)
          await hooksIn(scan, loc, target, project)
        })
      }
    }
    await attempt({ root: project, scope: 'project', path: '.git/hooks', provider: 'git' }, () =>
      gitHooks(scan, project, target),
    )
    if (store) {
      const scope=skillScope(project)
      const roots=skillRoots(store,scope)
      for(const item of roots.items) {
        const loc:Location={root:item.path,scope:'project',provider:'shared',path:'',custom:item.id}
        await attempt(loc,async()=>{
          const root=await checkedDirectory(item.path)
          check(skillScope(root)===item.identity,'SKILL_ROOT_CHANGED')
          const extra=emptyScan()
          await skillsIn(extra,loc,target)
          check(skillScope(await checkedDirectory(root))===item.identity,'SKILL_ROOT_CHANGED')
          check(scan.skills.length+extra.skills.length<=256,'RESOURCE_LIMIT')
          for(const info of extra.skills) {
            const origin=extra.origins.get(info.id)!
            if([...scan.origins.values()].some(old=>!relative(old,origin)))continue
            scan.origins.set(info.id,origin)
            scan.skills.push(info)
            if(extra.content.has(info.id))scan.content.set(info.id,extra.content.get(info.id)!)
          }
          scan.warnings.push(...extra.warnings)
        })
      }
      check(scope===skillScope(project)&&roots.revision===skillRoots(store,scope).revision,'SKILL_ROOT_CHANGED')
      if(managed)mergeManaged(store, project, target, scan)
    }
    const names = new Set<string>()
    const duplicates = new Set<string>()
    for (const { name } of scan.skills) {
      if (names.has(key(name))) duplicates.add(key(name))
      names.add(key(name))
    }
    for (const item of scan.skills) item.duplicate = duplicates.has(key(item.name))
  }
  return scan
}

export async function scanResources(dir: string, provider = '', store?: Store): Promise<Scan> {
  const { skills, hooks, warnings } = await inventory(dir, provider, false, store)
  return { skills, hooks, warnings }
}

// One scan provides a consistent view of the names, sources and prompt bodies.
export async function skillCopies(dir: string, provider: string, store?: Store) {
  const scan = await inventory(dir, provider, false, store)
  return scan.skills
    .filter((s) => s.compatibility !== 'blocked')
    .map((s) => ({
      name: s.name,
      source: s.source,
      text: scan.content.get(s.id),
      enabled: false,
    }))
}

function selected<T extends Resource>(list: T[], ids: string[], kind: string) {
  const result: T[] = []
  for (const token of ids) {
    const matches = list.filter((item) => item.id === token)
    if (!matches.length && !/^(skill|hook)-[0-9a-f]{24}$/.test(token))
      matches.push(...list.filter((item) => key(item.name) === key(token)))
    check(matches.length === 1, kind + (matches.length ? '_AMBIGUOUS' : '_NOT_FOUND'))
    check(!result.includes(matches[0]), kind + '_DUPLICATE')
    result.push(matches[0])
  }
  return result
}
export async function resolveResources(
  dir: string,
  provider: string,
  skillIds: string[],
  hookIds: string[],
  store?: Store,
) {
  if (!skillIds.length && !hookIds.length)
    return {
      skills: [] as SkillInfo[],
      hooks: [] as HookInfo[],
      instructions: '',
      fingerprint: hashBody([provider, [], []]),
    }
  const scan = await inventory(dir, provider, false, store)
  const skills = selected(scan.skills, skillIds, 'SKILL')
  const hooks:HookInfo[]=[]
  for(const h of selected(scan.hooks,hookIds,'HOOK'))hooks.push(await pinnedHook(dir,h))
  check(
    skills.every((item) => item.compatibility !== 'blocked'),
    'SKILL_UNAVAILABLE',
  )
  check(
    hooks.every((item) => item.executable),
    'HOOK_NOT_EXECUTABLE',
  )
  const instructions = skills
    .map((item) => '[Skill ' + item.name + ']\n' + scan.content.get(item.id))
    .join('\n\n')
  check(Buffer.byteLength(instructions) <= 128 * 1024, 'RESOURCE_LIMIT')
  const pins = (items: Resource[]) => items.map(({ id, fingerprint }) => [id, fingerprint])
  return { skills, hooks, instructions, fingerprint: hashBody([provider, pins(skills), pins(hooks)]) }
}

// Use a fresh, permission-limited Node child under the managed Job Object.
// An isolated context exposes no host objects or imports. Its sole output
// is a boolean. Never accept code or arguments from a run/approval record.
const runner = String.raw`
import {runInNewContext} from 'node:vm'
if (!process.permission || ['fs.read','fs.write','net','child','worker','addons'].some(k=>process.permission.has(k))) process.exit(2)
let json=''
process.stdin.setEncoding('utf8')
for await(const chunk of process.stdin) json+=chunk
try {
  const {code,input}=JSON.parse(json)
  const body=code.replace(/^\s*export\s+default\s+/,'const check = ')
  const decision=runInNewContext('"use strict";\n'+body+'\n;check(Object.freeze('+JSON.stringify(input)+'))', Object.create(null),
    {timeout:500, microtaskMode:'afterEvaluate', contextCodeGeneration:{strings:false,wasm:false}})
  process.exitCode=decision===true?0:decision===false?3:2
} catch { process.exitCode=2 }
`

export async function invokeHook(
  dir: string,
  hook: HookInfo,
  signal: AbortSignal,
  validateGrant?: () => void,
) {
  check(hook.executable && hook.provider === 'host', 'HOOK_NOT_EXECUTABLE')
  signal.throwIfAborted()
  // Prepare the Windows runner before the last policy and pin check. A
  // revocation while compiling or reading must prevent another invocation.
  if (process.platform === 'win32') await prepareRunner()
  const cwd = await mkdtemp(join(tmpdir(), 'ac-hook-'))
  try {
    const { hooks } = await inventory(dir, hook.target, true)
    const found = hooks.find((item) => item.id === hook.id)
    const current = found && await pinnedHook(dir,found)
    check(current?.executable && current.fingerprint === hook.fingerprint, 'HOOK_CHANGED')
    signal.throwIfAborted()
    validateGrant?.()
    if(hookSkipped(hook))return {status:'disabled',durationMs:0}
    const started = Date.now()
    const { name, event, target: provider } = current
    const result = await runManaged(
      nodeRuntime(),
      [
        '--permission',
        '--disable-proto=throw',
        '--disallow-code-generation-from-strings',
        '--max-old-space-size=64',
        '--input-type=module',
        '-e',
        runner,
      ],
      {
        cwd,
        env: { SystemRoot: process.env.SystemRoot },
        input: JSON.stringify({ code: current.preview, input: { name, event, provider } }),
        signal,
        timeoutMs: 3000,
        maxBytes: 4096,
      },
    )
    const status = result.code === 0 ? 'executed' : result.code === 3 ? 'blocked' : 'failed'
    return { status, durationMs: Date.now() - started }
  } finally {
    await rmdir(cwd)
  }
}

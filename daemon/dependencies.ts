import { hashBody, sha } from '../shared/local.ts'
import { approvedPath, type TextFile } from './workspace.ts'

// This is a copy installer, not a package manager. Only the explicitly staged
// files can become importable modules. Never follow a file: reference on disk,
// unpack archives, run project hooks or consult a registry or global cache.
export const installPolicy = 'ac-selected-npm-file-v1'
export const lockSelected = (p: string) => p.toLowerCase() === 'package-lock.json'
const namePattern = /^(?:@[a-z0-9][a-z0-9._-]{0,80}\/)?[a-z0-9][a-z0-9._-]{0,80}$/
function verify(ok: unknown, code = 'DEPENDENCY_LOCK_MISMATCH'): asserts ok {
  if (!ok) throw Error(code)
}
function record(value: unknown): Record<string, unknown> {
  verify(!!value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}
function json(file?: TextFile) {
  verify(file, 'DEPENDENCY_FILES_REQUIRED')
  try {
    return record(JSON.parse(file.content.replace(/^\uFEFF/, '')))
  } catch {
    throw Error('DEPENDENCY_MANIFEST_INVALID')
  }
}
function deps(data: Record<string, unknown>, field: string) {
  return Object.entries(record(data[field] ?? {})).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}
function forbid(data: Record<string, unknown>, fields: string[]) {
  verify(
    fields.every((field) => !Object.hasOwn(data, field)),
    'UNSUPPORTED_DEPENDENCY',
  )
}
const restricted = [
  'scripts',
  'bin',
  'hasInstallScript',
  'workspaces',
  'optionalDependencies',
  'peerDependencies',
  'bundledDependencies',
  'bundleDependencies',
  'overrides',
  'os',
  'cpu',
  'gypfile',
]
export function selectedInstall(files: TextFile[]) {
  const file = (p: string) => files.find((f) => f.path === p)
  const lock = files.find((f) => lockSelected(f.path))
  if (!lock) return
  verify(lock.path === 'package-lock.json')
  const manifest = file('package.json')
  const project = json(manifest)
  const data = json(lock)
  verify(data.lockfileVersion === 3, 'UNSUPPORTED_DEPENDENCY_LOCK')
  const packages = record(data.packages)
  const root = record(packages[''])
  const refs: [string, unknown][] = []
  for (const field of ['dependencies', 'devDependencies']) {
    const list = deps(project, field)
    verify(hashBody(list) === hashBody(deps(root, field)))
    refs.push(...list)
  }
  // Plain dependency-free projects may still have a "scripts" section, but
  // their package manager scripts are never interpreted by this runner.
  forbid(
    project,
    restricted.filter((x) => !['scripts', 'bin'].includes(x)),
  )
  forbid(
    root,
    restricted.filter((x) => !['hasInstallScript', 'bin'].includes(x)),
  )
  verify(!files.some((f) => /(^|\/)node_modules(?:\/|$)/i.test(f.path)), 'DEPENDENCY_PATH_CONFLICT')
  const seen = new Set([''])
  const installed: TextFile[] = []
  const sources: string[] = []
  for (const [name, spec] of refs) {
    verify(
      namePattern.test(name) && typeof spec === 'string' && spec.startsWith('file:'),
      'UNSUPPORTED_DEPENDENCY',
    )
    const path = approvedPath(spec.slice(5))
    verify(
      spec === 'file:' + path && !/(^|\/)node_modules(?:\/|$)/i.test(path) && !seen.has(path),
      'UNSUPPORTED_DEPENDENCY',
    )
    const prefix = 'node_modules/' + name
    verify(!seen.has(prefix))
    const link = record(packages[prefix])
    const entry = record(packages[path])
    verify(link.link === true && link.resolved === path)
    verify(
      Object.keys(link).every((k) => ['link', 'resolved', 'dev'].includes(k)),
      'UNSUPPORTED_DEPENDENCY',
    )
    const local = json(file(path + '/package.json'))
    verify(
      local.name === name &&
        typeof local.version === 'string' &&
        local.version === entry.version &&
        (!entry.name || entry.name === name),
    )
    for (const item of [local, entry]) {
      forbid(item, [...restricted, 'dependencies', 'devDependencies', 'link', 'resolved', 'imports'])
    }
    // Copy only plain source and metadata. Unsupported module resolution
    // requires a different, separately trusted installation policy.
    const main = local.exports ?? local.main ?? 'index.js'
    verify(
      typeof main === 'string' && /^(?:\.\/)?[a-zA-Z0-9_./-]+\.[cm]?js$/.test(main),
      'UNSUPPORTED_DEPENDENCY',
    )
    const entryPath = approvedPath(main.replace(/^\.\//, ''))
    verify(file(path + '/' + entryPath), 'DEPENDENCY_FILES_REQUIRED')
    const filesForDependency = files.filter((f) => f.path.startsWith(path + '/'))
    for (const f of filesForDependency) {
      const rel = f.path.slice(path.length + 1)
      verify(/\.(?:[cm]?js|json)$/i.test(rel) && !/\/package\.json$/i.test(rel), 'UNSUPPORTED_DEPENDENCY')
      installed.push({ path: approvedPath(prefix + '/' + rel), content: f.content })
      sources.push(f.path)
    }
    seen.add(path)
    seen.add(prefix)
  }
  verify(
    Object.keys(packages).every((p) => seen.has(p)),
    'UNSUPPORTED_DEPENDENCY',
  )
  if (!refs.length) return
  verify(new Set(sources).size === sources.length, 'DEPENDENCY_PATH_CONFLICT')
  const sorted = installed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const evidence = {
    installer: installPolicy,
    lockHash: sha(lock.content),
    manifestHash: sha(manifest!.content),
    sources: sources.sort(),
    outputs: sorted.map((f) => ({ path: f.path, hash: sha(f.content) })),
  }
  return { files: sorted, evidence }
}

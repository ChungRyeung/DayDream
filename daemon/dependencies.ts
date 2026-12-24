import { posix } from 'node:path'
import { hashBody, sha } from '../shared/local.ts'
import { approvedPath, type TextFile } from './workspace.ts'

// This is a copy installer, not a package manager. Only the explicitly staged
// files can become importable modules. Never follow a file: reference on disk,
// unpack archives, run project hooks or consult a registry or global cache.
export const installPolicy = 'daydream-selected-lock-workspaces-v4'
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

type PackageNode = {
  path: string
  version: string
  dependencies: [string, unknown][]
  workspace:boolean
}

function localEdges(local: Record<string, unknown>, entry: Record<string, unknown>) {
  for (const manifest of [local, entry]) {
    if (Object.hasOwn(manifest, 'dependencies')) record(manifest.dependencies)
  }
  const edges = deps(local, 'dependencies')
  verify(hashBody(edges) === hashBody(deps(entry, 'dependencies')))
  return edges
}

// All vertices have already been admitted through the root manifest and
// lock. Compare each edge to the only canonical relative path to its target.
// Never resolve a manifest-supplied path against the host file system.
function packageGraph(nodes: Map<string, PackageNode>) {
  const active = new Set<string>()
  const done = new Set<string>()
  const graph: { name: string; version: string; path: string; dependencies: string[] }[] = []
  function visit(name: string) {
    if (done.has(name)) return
    verify(!active.has(name), 'UNSUPPORTED_DEPENDENCY')
    const node = nodes.get(name)
    verify(node, 'DEPENDENCY_FILES_REQUIRED')
    active.add(name)
    const dependencies: string[] = []
    for (const [child, ref] of node.dependencies) {
      const target = nodes.get(child)
      verify(target, 'DEPENDENCY_FILES_REQUIRED')
      verify(typeof ref === 'string', 'UNSUPPORTED_DEPENDENCY')
      // Prefix both already approved paths with a synthetic root. In
      // particular, file:../b from vendor/a may only refer to vendor/b.
      const relative = posix.relative('/' + node.path, '/' + target.path)
      verify(relative && (ref === 'file:' + relative ||
        (target.workspace && (ref===target.version||ref==='workspace:*'||ref==='workspace:'+target.version))))
      visit(child)
      dependencies.push(child)
    }
    active.delete(name)
    done.add(name)
    graph.push({ name, version: node.version, path: node.path, dependencies })
  }
  for (const name of nodes.keys()) visit(name)
  return graph
}

export function selectedInstall(files: TextFile[]) {
  const file = (p: string) => files.find((f) => f.path === p)
  const lock = files.find((f) => lockSelected(f.path))
  if (!lock) return
  verify(lock.path === 'package-lock.json')
  const manifest = file('package.json')
  const project = json(manifest)
  const data = json(lock)
  verify(data.lockfileVersion === 3 || data.lockfileVersion === 2, 'UNSUPPORTED_DEPENDENCY_LOCK')
  const packages = record(data.packages)
  const root = record(packages[''])
  const workspacePaths=new Map<string,string>()
  if(project.workspaces!==undefined||root.workspaces!==undefined){
    verify(data.lockfileVersion===3&&Array.isArray(project.workspaces)&&project.workspaces.length>0&&
      project.workspaces.length<=24&&hashBody(project.workspaces)===hashBody(root.workspaces),
      'UNSUPPORTED_DEPENDENCY')
    const patterns=project.workspaces.map(item=>{
      verify(typeof item==='string'&&/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*(?:\/\*)?$/.test(item),
        'UNSUPPORTED_DEPENDENCY')
      return item
    })
    for(const [entry,meta] of Object.entries(packages)){
      if(!entry.startsWith('node_modules/'))continue
      const name=entry.slice('node_modules/'.length),link=record(meta)
      verify(namePattern.test(name)&&link.link===true&&typeof link.resolved==='string','UNSUPPORTED_DEPENDENCY')
      const path=approvedPath(link.resolved)
      if(patterns.some(p=>p===path||(p.endsWith('/*')&&posix.dirname(path)===p.slice(0,-2))))
        workspacePaths.set(name,path)
    }
    verify(workspacePaths.size>0,'DEPENDENCY_FILES_REQUIRED')
  }
  const refs: [string, unknown][] = []
  for (const field of ['dependencies', 'devDependencies']) {
    const list = deps(project, field)
    verify(hashBody(list) === hashBody(deps(root, field)))
    refs.push(...list)
  }
  for(const [name,path] of workspacePaths){
    const target=record(packages[path])
    const source=refs.find(d=>d[0]===name)
    if(source) {
      verify(typeof target.version==='string'&&[target.version,'workspace:*','workspace:'+target.version,
        'file:'+path].some(v=>v===source[1]),'UNSUPPORTED_DEPENDENCY')
      source[1]='file:'+path
    }else refs.push([name,'file:'+path])
  }
  // npm lockfile v2 duplicates links in the legacy dependency tree. Both
  // representations must describe exactly the same selected file packages.
  if (data.lockfileVersion === 2) {
    const legacy = record(data.dependencies ?? {})
    verify(Object.keys(legacy).length === refs.length)
    for (const [name, spec] of refs) {
      verify(Object.hasOwn(legacy, name))
      const item = record(legacy[name])
      verify(
        item.version === spec &&
          (item.dev ?? false) === Object.hasOwn(record(project.devDependencies ?? {}), name),
      )
      verify(
        Object.keys(item).every((k) => k === 'version' || k === 'dev'),
        'UNSUPPORTED_DEPENDENCY',
      )
    }
  } else verify(!Object.hasOwn(data, 'dependencies'), 'UNSUPPORTED_DEPENDENCY_LOCK')
  // Plain dependency-free projects may still have a "scripts" section, but
  // their package manager scripts are never interpreted by this runner.
  forbid(
    project,
    restricted.filter((x) => !['scripts', 'bin','workspaces'].includes(x)),
  )
  forbid(
    root,
    restricted.filter((x) => !['hasInstallScript', 'bin','workspaces'].includes(x)),
  )
  verify(!files.some((f) => /(^|\/)node_modules(?:\/|$)/i.test(f.path)), 'DEPENDENCY_PATH_CONFLICT')
  const seen = new Set([''])
  const nodes = new Map<string, PackageNode>()
  const installed: TextFile[] = []
  const sources: string[] = []
  for (const [name, spec] of refs) {
    verify(
      namePattern.test(name) && !name.split('/').includes('node_modules') &&
        typeof spec === 'string' && spec.startsWith('file:'),
      'UNSUPPORTED_DEPENDENCY',
    )
    const path = approvedPath(spec.slice(5))
    verify(
      spec === 'file:' + path && !/(^|\/)node_modules(?:\/|$)/i.test(path) && !seen.has(path) &&
        !/[?#%]/.test(path),
      'UNSUPPORTED_DEPENDENCY',
    )
    const prefix = 'node_modules/' + name
    verify(!seen.has(prefix))
    const lower = path.toLowerCase()
    for (const other of nodes.values()) {
      const peer = other.path.toLowerCase()
      verify(lower !== peer && !peer.startsWith(lower + '/') && !lower.startsWith(peer + '/'),
        'DEPENDENCY_PATH_CONFLICT')
    }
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
        local.version.trim().length > 0 &&
        local.version === entry.version &&
        (!Object.hasOwn(entry, 'name') || entry.name === name),
    )
    for (const item of [local, entry]) {
      forbid(item, [...restricted, 'devDependencies', 'link', 'resolved', 'imports'])
      if (data.lockfileVersion === 2) forbid(item, ['dependencies'])
    }
    nodes.set(name, { path, version: local.version, dependencies: localEdges(local, entry),workspace:workspacePaths.has(name) })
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
  const graph = packageGraph(nodes)
  verify(new Set(sources).size === sources.length, 'DEPENDENCY_PATH_CONFLICT')
  const sorted = installed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const evidence = {
    installer: installPolicy,
    lockHash: sha(lock.content),
    manifestHash: sha(manifest!.content),
    graph,
    sources: sources.sort(),
    outputs: sorted.map((f) => ({ path: f.path, hash: sha(f.content) })),
  }
  return { files: sorted, evidence }
}

// Cache exact, immutable copy plans only after a fresh slot has been compared
// with its declared outputs. Always recreate regular files, never share paths.
type Installed=NonNullable<ReturnType<typeof selectedInstall>>
const copies=new Map<string,Installed>()
function installKey(files:TextFile[],policy:string) {
  return hashBody([installPolicy,policy,files.map(f=>[f.path,sha(f.content)])])
}
export function stagedInstall(files:TextFile[],policy:string) {
  if(!files.some(f=>lockSelected(f.path)))return
  const copy=copies.get(installKey(files,policy))
  if(!copy)return selectedInstall(files)
  verify(hashBody(copy.evidence.outputs)===hashBody(copy.files.map(f=>({path:f.path,hash:sha(f.content)}))))
  return structuredClone(copy)
}
export function cacheInstall(files:TextFile[],policy:string,installed:Installed) {
  if(installed.files.reduce((sum,f)=>sum+Buffer.byteLength(f.content),0)>256*1024)return
  if(copies.size>=12)copies.delete(copies.keys().next().value!)
  copies.set(installKey(files,policy),structuredClone(installed))
}

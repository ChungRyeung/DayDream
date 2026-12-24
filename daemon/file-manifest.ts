import { managedWorkRoots } from './attempt-space.ts'
// Local owner-selected objects never enter an agent's text candidate, prompt or tool list.
import { lstat, readdir } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { active, looksSecret, Problem } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import { approvedPath, checkedDirectory, checkMoveNames, gitPlumbing, inside, inspectProject, repositoryIdentity } from './workspace.ts'
import { preflight, probeRestoration, readAsset, relocate, type DiskFile, type MoveItem } from './effects.ts'
import { registryPath } from './ownership.ts'
import type { Store } from './store.ts'
import type { ProjectPolicy } from './project-policy.ts'

type Stamp = ReturnType<typeof stamp>
type Scope = {
  root: string
  rootId: string
  policy: string
  repository: string
  paths: string[]
}
export type Plan = Scope & (
  | { kind:'move'; route:string[]; parents:Record<string,string>; items:MoveItem[] }
  | { kind:'binary'|'remove'; before:Stamp; candidate?:Stamp }
)
export type Backup = {suffix:string; data:string|null}[]
export type Choice = {kind:'binary'|'move'|'remove'; root:string; from:string; to?:string}

export function requireFile(ok:unknown, code:string):asserts ok {
  if(!ok) throw new Problem(409,code)
}
const canonical = (value:string) => value.normalize('NFC').toUpperCase()
const protectedPath = /^(?:\.|node_modules$|appdata$|windows$|programdata$|system volume information$|recovery$|local\.token$|daydream-shift-|.*\.(?:sqlite(?:3)?(?:-.*)?|db|bak|ovpn|rdp)$)/i
function safe(path:string) {
  const normalized = approvedPath(path)
  requireFile(!looksSecret(normalized) && normalized.split('/').every(n =>
    n === n.trim() && n === n.normalize('NFC') && !protectedPath.test(n)), 'UNSAFE_PATH')
  return normalized
}
function verifyPath(root:string, path:string) {
  requireFile(join(root,path).length <= 240 && inside(root,join(root,path)),'UNSAFE_PATH')
}
async function id(path:string) {
  const s = await lstat(path,{bigint:true})
  requireFile(s.isDirectory(),'UNSAFE_PATH')
  return s.dev+':'+s.ino
}
export async function rootId(store:Store, root:string) {
  requireFile(/^[a-z]:[\\/]/i.test(root) && !looksSecret(root), 'UNSAFE_PATH')
  const absolute = await checkedDirectory(root)
  const workRoots=managedWorkRoots()
  const excluded = [registryPath,store.dir,...workRoots,fileURLToPath(new URL('../',import.meta.url)),
    process.env.SystemRoot,process.env.ProgramFiles,process.env.ProgramData,process.env.LOCALAPPDATA,process.env.APPDATA]
  requireFile(!inside(absolute,homedir()) && !excluded.some(p=>p && (inside(p,absolute)||inside(absolute,p))),
    'OVERLAPPING_WORKSPACE')
  requireFile(absolute.slice(3).split(sep).every(n => !protectedPath.test(n)), 'UNSAFE_PATH')
  return id(absolute)
}

// A one-time PC operation does not grant any new provider or workflow permissions.
// Never accept a subfolder as a way around a registered parent or child project.
function project(store:Store, root:string, rootId:string, writes:string[]) {
  const selected = store.keys('project-policy').map(k=>store.read<ProjectPolicy>('project-policy',k))
    .filter(p=>p.enabled && (inside(p.root,root)||inside(root,p.root)))
  for (const p of selected) {
    requireFile(!relative(root,p.root) && p.identity===rootId && p.writable,'PROJECT_WRITE_DENIED')
    for (const name of writes) {
      requireFile(!p.tests.some(t=>canonical(t)===canonical(name)) &&
        (!p.writePaths||p.writePaths.includes(name)), 'PROJECT_WRITE_DENIED')
    }
  }
  requireFile(!store.list().some(r => (active.includes(r.state)||r.state==='applying') &&
    (inside(root,r.input.dir)||inside(r.input.dir,root))), 'PROJECT_BUSY')
  return hashBody(selected)
}
function writes(plan:Plan) {
  return plan.kind==='move' ? plan.items.flatMap(item=>[plan.route[0]+item.suffix,plan.route.at(-1)!+item.suffix])
    : [plan.before.path]
}
export async function guardScope(store:Store, plan:Plan) {
  requireFile(await rootId(store,plan.root)===plan.rootId,'ROOT_CHANGED')
  requireFile(await repositoryIdentity(plan.root,plan.paths)===plan.repository,'REPOSITORY_CHANGED')
  requireFile(project(store,plan.root,plan.rootId,writes(plan))===plan.policy,'PROJECT_REVISION_CHANGED')
}

function stamp(file:DiskFile) {
  const bytes=file.content===null?null:Buffer.from(file.content,'base64')
  return { path:file.path, identity:file.identity, bytes:bytes?.length??null,
    sha256:bytes?sha(bytes):null, attributes:file.attributes }
}
export function signature(file:DiskFile) { return stamp(file) }
export type FileStamp = Stamp
function nonSecret(file:DiskFile) {
  if(file.content!==null) requireFile(!looksSecret(Buffer.from(file.content,'base64').toString('utf8')),'SECRET_DETECTED')
}
export async function asset(root:string, path:string) {
  await checkMoveNames(root,[path])
  const [file]=await preflight(root,[await readAsset(root,path)],true)
  nonSecret(file)
  return file
}
// Only local data formats can be replaced or removed. Do not let this bypass
// code review by treating scripts, executables, archives or config as binary.
function checkFormat(file:DiskFile) {
  if(file.content===null) return
  const ext=extname(file.path).toLowerCase()
  const bytes=Buffer.from(file.content,'base64')
  const magic=(hex:string)=>bytes.subarray(0,hex.length/2).equals(Buffer.from(hex,'hex'))
  const accepted:Record<string,boolean>={
    '.png':magic('89504e470d0a1a0a'), '.jpg':magic('ffd8ff'), '.jpeg':magic('ffd8ff'),
    '.gif':magic('474946383761')||magic('474946383961'), '.ico':magic('00000100'),
    '.webp':magic('52494646')&&bytes.toString('ascii',8,12)==='WEBP',
    '.bmp':magic('424d'), '.woff':magic('774f4646'), '.woff2':magic('774f4632'),
    '.wav':magic('52494646')&&bytes.toString('ascii',8,12)==='WAVE',
    '.bin':bytes.includes(0)&&!magic('4d5a')&&!magic('7f454c46')&&!magic('504b0304'),
  }
  requireFile(accepted[ext], 'BINARY_FORMAT_DENIED')
}

// A deleted working-copy target can still belong to HEAD or the index.
async function protectTracked(root:string, target:string, allowed:string[]) {
  const {gitRoot,head}=await inspectProject(root)
  if(!gitRoot) return
  const name=(p:string)=>relative(gitRoot,join(root,p)).split(sep).join('/')
  const exact=new Set(allowed.map(name))
  const destination=canonical(name(target))
  const args=[['ls-files','--cached','-z']]
  if(head) args.push(['ls-tree','-r','-z','--name-only',head])
  for(const cmd of args) {
    const data=await gitPlumbing(gitRoot,cmd,[0],8*1024*1024)
    const text=data.toString('utf8')
    requireFile(Buffer.from(text).equals(data),'INVALID_TEXT')
    for(const path of text.split('\0').filter(Boolean)) {
      const normalized=canonical(path)
      if(normalized===destination||normalized.startsWith(destination+'/')||destination.startsWith(normalized+'/'))
        requireFile(exact.has(path),'DESTINATION_TRACKED')
    }
  }
}
export async function tree(root:string, path:string, route:string[]) {
  const items:MoveItem[]=[]
  const files:DiskFile[]=[]
  let total=0
  async function visit(suffix:string) {
    requireFile(items.length<256,'MOVE_LIMIT')
    for(const base of route) verifyPath(root,base+suffix)
    const name=path+suffix
    const file=join(root,name)
    const st=await lstat(file,{bigint:true})
    if(st.isDirectory()) {
      const dir=await checkedDirectory(file)
      items.push({type:'D',suffix,identity:await id(dir),bytes:0})
      const entries=(await readdir(dir)).sort()
      requireFile(entries.length<=256-items.length && new Set(entries.map(canonical)).size===entries.length,'MOVE_LIMIT')
      for (const entry of entries) await visit(suffix+'/'+safe(entry))
    } else {
      requireFile(st.isFile() && st.nlink===1n,'UNSAFE_PATH')
      total+=Number(st.size)
      requireFile(total<=32*1024*1024,'MOVE_LIMIT')
      const record=await readAsset(root,name)
      requireFile(record.content!==null,'DISK_CHANGED')
      nonSecret(record)
      files.push(record)
      items.push({type:'F',suffix,identity:record.identity.split(':').slice(2).join(':'),
        sha256:record.identity.split(':').at(-1),bytes:Number(st.size)})
    }
  }
  await visit('')
  const map=new Map(items.map(i=>[path+i.suffix,i]))
  for(let i=0;i<files.length;i+=32) {
    const batch=await preflight(root,files.slice(i,i+32),true)
    for(const file of batch) map.get(file.path)!.attributes=file.attributes
  }
  return {items, backup:files.map(f=>({suffix:f.path.slice(path.length),data:f.content}))}
}

// Exact spelling is significant even when the volume normally folds case.
export async function positions(root:string, route:string[]) {
  const seen=new Set<string>()
  for(const path of route) {
    const parent=dirname(join(root,path))
    const names=await readdir(await checkedDirectory(parent))
    const matches=names.filter(n=>canonical(n)===canonical(basename(path)))
    for(const name of matches) {
      const found=route.find(p=>dirname(join(root,p))===parent && basename(p)===name)
      requireFile(found,'DUPLICATE_PATH')
      seen.add(found)
    }
  }
  return route.filter(p=>seen.has(p))
}
export async function prepare(store:Store, choice:Choice):Promise<{plan:Plan;backup:Backup;content?:string|null}> {
  const root=choice.root
  const key=await rootId(store,root)
  const from=safe(choice.from)
  const to=choice.kind==='remove'?from:safe(choice.to!)
  requireFile(choice.kind==='remove'?choice.to===undefined:from!==to,'INVALID_SELECTION')
  verifyPath(root,from)
  verifyPath(root,to)
  // In an unborn index the exact source spelling remains authoritative.
  const paths=from===to?[from]:canonical(from)===canonical(to)?[to,from]:[from,to]
  const scope:Scope={root,rootId:key,paths,repository:await repositoryIdentity(root,paths),
    policy:project(store,root,key,choice.kind==='move'?paths:[to])}
  if(choice.kind!=='move') {
    await checkMoveNames(root,paths)
    const target=await asset(root,to)
    const candidate=choice.kind==='binary'?await asset(root,from):undefined
    if(candidate) {
      requireFile(candidate.content!==null && extname(from).toLowerCase()===extname(to).toLowerCase(),'BINARY_FORMAT_DENIED')
      checkFormat(candidate)
    }
    checkFormat(target)
    const content=candidate?.content??null
    requireFile(content!==target.content,'NO_CHANGES')
    await protectTracked(root,to,target.content===null?[]:[to])
    await probeRestoration(root,[target])
    const plan:Plan={...scope,kind:choice.kind,before:stamp(target),candidate:candidate&&stamp(candidate)}
    return {plan,backup:[{suffix:'',data:target.content}],content}
  }
  await checkMoveNames(root,[from])
  const fold=canonical(from)===canonical(to)
  requireFile(!inside(join(root,from),join(root,to))||fold,'INVALID_DESTINATION')
  if(fold) requireFile(dirname(from)===dirname(to) && from.toUpperCase()===to.toUpperCase(),'INVALID_DESTINATION')
  else await checkMoveNames(root,paths)
  const middle=join(dirname(from),'daydream-shift-'+hashBody([key,from,to]).slice(0,24)).split(sep).join('/')
  const route=fold?[from,middle,to]:[from,to]
  const found=await positions(root,route)
  requireFile(found.length===1 && found[0]===from,'DESTINATION_OCCUPIED')
  const parents:Record<string,string>=Object.create(null)
  for(const name of route) parents[name]=await id(await checkedDirectory(dirname(join(root,name))))
  const {items,backup}=await tree(root,from,route)
  if(items[0].type==='F') requireFile(extname(from).toLowerCase()===extname(to).toLowerCase(),'EXTENSION_CHANGE_DENIED')
  const plan:Plan={...scope,kind:'move',route,parents,items}
  requireFile(project(store,root,key,writes(plan))===scope.policy,'PROJECT_REVISION_CHANGED')
  await protectTracked(root,to,fold?items.filter(i=>i.type==='F').map(i=>from+i.suffix):[])
  if(fold) await protectTracked(root,middle,[])
  await relocate(root,from,route[1],parents,items)
  return {plan,backup}
}

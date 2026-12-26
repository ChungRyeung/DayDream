import type { FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep, posix } from 'node:path'
import { z } from 'zod'
import { Problem, looksSecret } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import type { Store } from './store.ts'
import { projectFor, projectRevision, saveProject, type ProjectPolicy } from './project-policy.ts'
import { checkPolicy, checkCommand, hasOfflineRunner } from './checks.ts'
import { testRunner } from '../web/graph.js'
import { scanResources } from './resources.ts'
import { registryPath } from './ownership.ts'
import {
  approvedPath, checkedDirectory, gitPlumbing, inside, inspectProject, readSelectedFile, previewProject, sharedProjectFiles,
} from './workspace.ts'

// Discovery never grants access to a model. The normal run preview independently
// opens, validates and fingerprints the exact selection and its chosen base.
const maxRows = 10_000
const maxSource = 128 * 1024
const searchFiles = 200
const searchBytes = 6 * 1024 * 1024
const ttl = 5 * 60_000
const source = /\.(?:[cm]?[jt]sx?|pyi?|rs|go|java|kt[s]?|c[sch]?|cc|cpp|hpp|h|swift|php|rb|lua|dart|scala|sql|vue|svelte|astro|html?|css|less|s[ac]ss|graphql|gql|sh|ps1|toml|jsonc?|ya?ml|xml|mdx?|txt|ipynb|proto)$/i
const excluded = /^(?:node_modules|out|build|dist|target|vendor|coverage|__pycache__|venv|env|__snapshots__|site-packages|dist-packages|dist-info|bin|obj|appdata|programdata|windows|program files(?: \(x86\))?)$/i
const privateFile = /(?:^|[-_. ])(?:tokens?|credentials?|secrets?|passwd|password|api[-_]?keys?|service[-_]?accounts?|private[-_]?keys?|kubeconfig)(?:[-_. ]|$)/i
const directorySchema = z.strictObject({
  dir: z.string().min(1).max(2048),
  scope: z.string().max(512).default(''),
})
const searchSchema = z.strictObject({
  id: z.uuid(),
  indexes: z.array(z.number().int().nonnegative().max(maxRows - 1)).min(1).max(searchFiles),
  query: z.string().trim().min(2).max(120).refine(q => q.isWellFormed() && !looksSecret(q) &&
    !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(q)),
})
const dependencySchema = searchSchema.pick({id:true,indexes:true}).extend({
  workspacePackages:z.boolean().default(false),
})
type Row = { path: string; bytes: number }
type Index = { root: string; scope: string; identity: string; rows: Row[]; expires: number }

function safeName(name: string) {
  return !!name && name === name.trim() && !name.startsWith('.') &&
    !name.includes(',') && !name.includes('\\') && !excluded.test(name) &&
    !privateFile.test(name) && !looksSecret(name)
}
function eligible(path: string) {
  if (!path.split('/').every(safeName)) return false
  try { return approvedPath(path) === path } catch { return false }
}
function permitted(path: string) {
  return (source.test(path) || /(?:^|\/)go\.(mod|work)$/.test(path)) && !/\.(?:min\.[cm]?[jt]s|map|generated\.ts)$/i.test(path)
}
async function absent(path: string) {
  try { await lstat(path); return false }
  catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT' }
}
import { protectedWorkRoot } from './attempt-space.ts'
async function identity(root: string, scope: string, home: string) {
  if (!isAbsolute(root) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(root)) ||
      (scope && !eligible(scope))) throw new Problem(400, 'UNSAFE_PATH')
  root = await checkedDirectory(root)
  if (protectedWorkRoot(root)||inside(root, homedir()) || [home, registryPath].some(p => inside(root,p) || inside(p,root)))
    throw new Problem(400,'OVERLAPPING_WORKSPACE')
  if (looksSecret(root)) throw new Problem(400,'SECRET_DETECTED')
  const dirs = [root]
  if (scope) {
    for (const part of scope.split('/')) {
      const dir = await checkedDirectory(join(dirs.at(-1)!, part))
      if (!inside(root,dir) || !(await absent(join(dir,'.git')))) throw new Problem(400,'UNSAFE_PATH')
      dirs.push(dir)
    }
  }
  return (await Promise.all(dirs.map(async dir => {
    const info = await lstat(dir,{bigint:true})
    if(!info.isDirectory()) throw new Problem(400,'UNSAFE_PATH')
    return [info.dev,info.ino].join(':')
  }))).join('|')
}

// Only non-ignored Git names under the chosen project, with Git hooks,
// fsmonitor, prompts and network fetches disabled by the shared plumbing.
async function gitNames(cwd: string, root: string, scope: string) {
  const prefix = relative(cwd,root).split(sep).join('/')
  const filter = [prefix, scope].filter(Boolean).join('/')
  const raw = await gitPlumbing(cwd, [
    'ls-files','-z','--cached','--others','--exclude-standard', ...(filter?['--',filter]:[]),
  ], [0], 8 * 1024 * 1024)
  const names = raw.toString('utf8')
  if (!Buffer.from(names).equals(raw)) throw new Problem(400,'INVALID_TEXT')
  const allowed = new Set<string>()
  for (const file of names.split('\0')) {
    if (!file || (prefix && !file.startsWith(prefix+'/'))) continue
    const path = prefix ? file.slice(prefix.length+1) : file
    if (!permitted(path) || !eligible(path)) continue
    allowed.add(path)
    for(let i=path.indexOf('/'); i>=0; i=path.indexOf('/',i+1)) allowed.add(path.slice(0,i))
    if(allowed.size>100_000) throw new Problem(400,'INDEX_SCOPE_REQUIRED')
  }
  return allowed
}

export async function indexProject(home: string, body: unknown) {
  const request = directorySchema.parse(body)
  const scope = request.scope.replaceAll('\\','/').replace(/\/+$/,'')
  if (request.scope && !scope) throw new Problem(400,'UNSAFE_PATH')
  const fingerprint = await identity(request.dir, scope, home)
  const { root, gitRoot } = await inspectProject(request.dir)
  const allowed = gitRoot ? await gitNames(gitRoot, root, scope) : null
  const start = Date.now()
  const dirs = [scope]
  const rows: Row[] = []
  let truncated = false, entries = 0
  let batch: string[] = []
  const collect = async () => {
    const results = await Promise.all(batch.map(async path => {
      try {
        const target = join(root,path)
        const st = await lstat(target)
        if(!st.isFile() || st.nlink !== 1 || relative(target,await realpath(target))) return
        return {path,bytes:st.size}
      } catch { return }
    }))
    for (const r of results) if (r) rows.push(r)
    batch=[]
  }
  scan: for(let i=0;i<dirs.length;i++) {
    if(Date.now()-start>12_000 || i>=2500) {truncated=true; break}
    const group=dirs[i]
    const current = join(root,group)
    try {
      await checkedDirectory(current)
      if(group && !(await absent(join(current,'.git')))) continue
      const handle=await opendir(current)
      for await(const item of handle) {
        if (++entries>40_000 || rows.length+batch.length>=maxRows || Date.now()-start>12_000) {
          truncated=true
          break scan
        }
        const path=group ? group+'/'+item.name : item.name
        if ((allowed && !allowed.has(path)) || !eligible(path) || item.isSymbolicLink()) continue
        if(item.isDirectory()) {
          if (path.split('/').length <= 24 && dirs.length < 2500) dirs.push(path)
          else truncated=true
        } else if (item.isFile() && permitted(path)) {
          batch.push(path)
          if(batch.length===24)await collect()
        }
      }
    } catch {
      if(i===0) throw new Problem(400,'PATH_UNAVAILABLE')
      truncated=true
    }
  }
  await collect()
  if(fingerprint!==await identity(root,scope,home))throw new Problem(409,'BASE_CHANGED')
  const index:Index={root,scope,identity:fingerprint,rows,expires:Date.now()+ttl}
  return {index,truncated,git:!!gitRoot,subproject:!!gitRoot && !!relative(gitRoot,root)}
}

async function searchIndex(home:string,index:Index,indexes:number[],query:string){
  if(new Set(indexes).size!==indexes.length || indexes.some(id=>!index.rows[id]))
    throw new Problem(400,'INVALID_SELECTION')
  if(index.identity!==await identity(index.root,index.scope,home)) throw new Problem(409,'BASE_CHANGED')
  const needle=query.toLowerCase()
  const matches:{index:number;line:number}[]=[]
  let skipped=0,used=0
  for(const id of indexes) {
    const {path,bytes}=index.rows[id]
    if(bytes>maxSource || used+bytes>searchBytes)throw new Problem(400,'INDEX_LIMIT')
    used+=bytes
    try {
      const {file}=await readSelectedFile(index.root,path)
      if(Buffer.byteLength(file.content)!==bytes) { skipped++;continue }
      const lines=file.content.split('\n')
      const line=lines.findIndex(s=>s.toLowerCase().includes(needle))
      if(line>=0)matches.push({index:id,line:line+1})
    }catch{ skipped++ }
  }
  if(index.identity!==await identity(index.root,index.scope,home))throw new Problem(409,'BASE_CHANGED')
  return {matches,skipped}
}

// Suggest only existing index entries. Never use a string parsed from code
// as a filesystem path or pass it to a shell, resolver, or package manager.
type LinkReason='config'|'import'|'workspace'|'test'
type Link={index:number;from:number;reason:LinkReason}
const projectConfig=/^(?:package\.json|pnpm-workspace\.yaml|(?:ts|js)config(?:\.[\w-]+)?\.json|pyproject\.toml|Cargo\.toml|go\.mod|go\.work|turbo\.json|nx\.json|lerna\.json)$/i
const jsExtensions=['','.ts','.tsx','.js','.jsx','.mjs','.mts','.cjs','.cts','.json','.vue','.css']
const packageName=/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/
async function dependencyCandidates(home:string,index:Index,ids:number[],workspacePackages:boolean){
  const selected=new Set(ids)
  if(selected.size!==ids.length || ids.some(i=>!index.rows[i]))throw new Problem(400,'INVALID_SELECTION')
  if(index.identity!==await identity(index.root,index.scope,home))throw new Problem(409,'BASE_CHANGED')
  const names=new Map(index.rows.map((r,i)=>[r.path,i]))
  const links=new Map<number,Link>()
  const manifests=new Map<string,{dir:string;id:number;entry:string[]}|null>()
  const bodies=new Map<number,string>()
  const configs=new Map<string,number[]>()
  const tests=new Map<string,number[]>()
  const add=(id:number|undefined,from:number,reason:LinkReason)=>{
    if(id===undefined||selected.has(id)||links.has(id))return
    if(links.size>=400){limited=true;return}
    links.set(id,{index:id,from,reason})
  }
  let bytes=0, skipped=0, limited=false, attempts=0, references=0
  const read=async (i:number)=>{
    const {path,bytes:length}=index.rows[i]
    if(attempts>=searchFiles || bytes+length>searchBytes) {limited=true;return}
    if(length>maxSource){skipped++;return}
    attempts++
    bytes+=length
    try {
      const {file}=await readSelectedFile(index.root,path)
      if(Buffer.byteLength(file.content)===length&&!looksSecret(file.content))return file.content
    }catch{ /* excluded source */ }
    skipped++
  }
  for(const i of ids) {
    const content=await read(i)
    if(content!==undefined)bodies.set(i,content)
  }
  for(const [path,i] of names) {
    const name=posix.basename(path), dir=posix.dirname(path)
    if(projectConfig.test(name)) {
      const entries=configs.get(dir)??[]
      if(entries.length<24)entries.push(i)
      else limited=true
      configs.set(dir,entries)
    }
    const test=/^test_(.+)\.py$|^(.+)_test\.py$|^(.+?)(?:\.vitest)?\.(?:spec|test)\.[mc]?[jt]s$/i.exec(name)
    if(test){
      const k=test[1]??test[2]??test[3]
      const entries=tests.get(k)??[]
      if(entries.length<10)entries.push(i)
      tests.set(k,entries)
    }
    if(!workspacePackages || name!=='package.json')continue
    const content=selected.has(i)?bodies.get(i):await read(i)
    if(!content)continue
    try{
      const meta=JSON.parse(content.replace(/^\uFEFF/,''))
      if(typeof meta?.name!=='string'||!packageName.test(meta.name))continue
      const entry=[meta.main,meta.module,meta.types,meta.exports,meta.exports?.['.'],'src/index','index']
        .filter((x):x is string=>typeof x==='string'&&x.length<=256&&!x.includes('..')&&!x.startsWith('/'))
      manifests.set(meta.name,manifests.has(meta.name)?null:{dir,id:i,entry})
    }catch{skipped++}
  }
  for(const [from,text] of bodies) {
    const file=index.rows[from].path, dir=posix.dirname(file)
    for(let parent=dir;;parent=posix.dirname(parent)){
      for(const id of configs.get(parent)??[])add(id,from,'config')
      if(parent==='.')break
    }
    const stem=posix.basename(file,posix.extname(file))
    for(const id of tests.get(stem)??[])add(id,from,'test')
    const suggest=(path:string,reason:LinkReason,python=false)=>{
      if(path.startsWith('../')||path.startsWith('/')||path.includes('\\'))return
      const base=path.replace(/\.([cm]?)js$/,'.$1ts')
      const choices=python ? [path+'.py',path+'/__init__.py'] :
        [path,base,...jsExtensions.flatMap(ext=>[path+ext,path+'/index'+ext])]
      for(const candidate of choices){
        const id=names.get(candidate)
        if(id!==undefined){add(id,from,reason);return}
      }
    }
    if(/\.pyi?$/i.test(file)){
      for(const m of text.matchAll(/^[ \t]*(?:from|import)\s+([.\w]{1,256})/gm)){
        if(++references>3000){limited=true;break}
        const level=m[1].match(/^\.+/)?.[0].length??0
        const module=m[1].slice(level).replaceAll('.','/')
        if(!module)continue
        if(level) suggest(posix.join(dir,'../'.repeat(level-1),module),'import',true)
        else {
          suggest(module,'import',true)
          suggest(posix.join('src',module),'import',true)
        }
      }
    }else if(/\.(?:[cm]?[jt]sx?|vue|svelte|s?css|less)$/i.test(file)){
      for(const m of text.matchAll(/\b(?:from|import|require|url)\s*\(?\s*['"]([^'"\s\\]{1,256})['"]/g)){
        if(++references>3000){limited=true;break}
        const spec=m[1]
        if(/^\.{1,2}\//.test(spec))suggest(posix.join(dir,spec),'import')
        else if(workspacePackages&& !spec.includes('..')){
          const parts=spec.split('/')
          const pkg=manifests.get(parts.splice(0,spec.startsWith('@')?2:1).join('/'))
          if(!pkg)continue
          add(pkg.id,from,'workspace')
          const subpath=parts.join('/')
          for(const item of subpath?[subpath,'src/'+subpath]:pkg.entry)
            suggest(posix.join(pkg.dir,item),'workspace')
        }
      }
    }
  }
  if(index.identity!==await identity(index.root,index.scope,home))throw new Problem(409,'BASE_CHANGED')
  return {links:[...links.values()],limited,skipped,attempts}
}

const projectPath=z.string().min(1).max(512).refine(p=>eligible(p))
const projectChoice=z.strictObject({
  id:z.uuid(),previous:z.number().int().nonnegative(),enabled:z.boolean(),
  files:z.array(projectPath).max(32),tests:z.array(projectPath).max(8),
  base:z.enum(['current','commit','selected']),
  disk:z.array(projectPath).max(32),operations:z.array(projectPath).max(32),
  writePaths:z.array(projectPath).max(72).optional(),
  sendPaths:z.array(projectPath).max(72).optional(),
  allowSubset:z.boolean().optional(),
  runner:z.enum(['auto','none','node','pytest','vitest']).optional(),
  packages:z.enum(['none','selected']).optional(),
  absent:z.array(z.strictObject({path:projectPath,to:projectPath.optional()})).max(16),
  refs:z.array(projectPath).max(12),stageRefs:z.boolean(),
  worktree:z.enum(['default','independent','private']),writable:z.boolean(),localOnly:z.boolean(),
  confirm:z.string().regex(/^[a-f0-9]{64}$/).optional(),
})
const configName=/(?:^|\/)(?:daydream\.check\.json|package(?:-lock)?\.json|(?:ts|js)config(?:\.[\w-]+)?\.json|pyproject\.toml|requirements(?:-[\w.-]+)?\.txt|Cargo\.(?:toml|lock)|go\.(mod|sum)|(?:pnpm-lock|pnpm-workspace)\.yaml|yarn\.lock)$/i
async function trackedOutside(index:Index,home:string) {
  const {gitRoot}=await inspectProject(index.root)
  if(!gitRoot||!relative(gitRoot,index.root))throw new Problem(400,'GIT_REQUIRED')
  const sharedIdentity=await identity(gitRoot,'',home)
  const raw=await gitPlumbing(gitRoot,['ls-files','--cached','-z'],[0],8*1024*1024)
  const names=raw.toString('utf8')
  if(!Buffer.from(names).equals(raw))throw new Problem(400,'INVALID_TEXT')
  const paths=names.split('\0').filter(path=>path&&eligible(path)&&
    (permitted(path)||configName.test(path))&&!inside(index.root,join(gitRoot,path)))
  paths.sort((a,b)=>Number(configName.test(b))-Number(configName.test(a))||a.localeCompare(b))
  return {root:gitRoot,identity:sharedIdentity,paths}
}
async function prepareProject(index:Index,home:string,store:Store,c:z.infer<typeof projectChoice>) {
  const prior=projectFor(index.root,store)
  if((prior?.revision??0)!==c.previous)throw new Problem(409,'PROJECT_REVISION_CHANGED')
  const profile:ProjectPolicy={
    root:index.root,identity:await identity(index.root,'',home),revision:c.previous+1,
    at:'',enabled:c.enabled,base:c.base,files:c.files,tests:c.tests,disk:c.disk,
    absent:c.absent,refs:[],stageRefs:c.stageRefs,writable:c.writable,localOnly:c.localOnly,
    operations:c.operations,worktree:c.worktree,configs:[],command:[],environment:'',
    writePaths:c.writePaths,sendPaths:c.sendPaths,allowSubset:c.allowSubset,packages:c.packages,
  }
  if(!c.enabled) {
    if(!prior?.enabled)throw new Problem(400,'INVALID_SELECTION')
    return {profile:{...prior,enabled:false,at:'',revision:c.previous+1},evidence:null}
  }
  const allowed=[...c.files,...c.tests,...c.operations]
  for (const paths of [c.writePaths,c.sendPaths]) {
    if(paths && (new Set(paths).size!==paths.length||paths.some(p=>!allowed.includes(p))))
      throw new Problem(400,'PROJECT_POLICY_MISMATCH')
  }
  if(!c.files.length&&!c.operations.length||c.files.some(testRunner)||c.tests.some(p=>!testRunner(p))||
    new Set(c.tests.map(testRunner)).size>1||new Set(c.refs).size!==c.refs.length||
    new Set(c.disk).size!==c.disk.length||c.disk.some(p=>![...c.files,...c.tests].includes(p))||
    (c.base!=='selected'&&c.disk.length)||(c.base==='commit'&&c.absent.length)||
    (c.stageRefs&&(!c.tests.length||!c.refs.length||[...c.files,...c.tests,...c.operations].some(p=>/^daydream-shared(?:\/|$)/i.test(p)))))
    throw new Problem(400,'INVALID_SELECTION')
  const info=await inspectProject(index.root)
  const runner=c.tests.length?testRunner(c.tests[0]):'none'
  if(!runner||(c.runner&&c.runner!=='auto'&&c.runner!==runner))
    throw new Problem(400,'PROJECT_RUNNER_MISMATCH')
  profile.runner=runner
  if(c.worktree==='private'&&!info.privateWorktree)throw new Problem(403,'UNSUPPORTED_WORKTREE')
  if(c.tests.length) {
    if((c.stageRefs||c.localOnly)&&testRunner(c.tests[0])!=='node'&&!hasOfflineRunner(c.tests))
      throw new Problem(403,'OFFLINE_CHECK_REQUIRED')
    profile.command=checkCommand(c.tests)
  }
  profile.environment=checkPolicy(c.tests)
  if(c.refs.length){
    const shared=await trackedOutside(index,home)
    profile.sharedRoot=shared.root
    profile.sharedIdentity=shared.identity
    let size=0
    for(const path of c.refs){
      if(!shared.paths.includes(path))throw new Problem(403,'OUT_OF_SCOPE')
      const {file}=await readSelectedFile(shared.root,path)
      const bytes=Buffer.byteLength(file.content)
      size+=bytes
      if(size>128*1024||looksSecret(file.content))throw new Problem(403,'SHARED_REFERENCE_UNAVAILABLE')
      profile.refs.push({path,bytes,hash:sha(file.content)})
    }
  }
  const preview=await previewProject(profile)
  const {hooks,warnings}=await scanResources(index.root,'',store)
  profile.configs=preview.files.filter(f=>configName.test(f.path)).map(({path,hash})=>({path,hash}))
  return {profile,evidence:{files:preview.files,selectionFingerprint:preview.baseHash,branch:preview.branch,head:preview.head,
    hooks:hooks.map(h=>({id:h.id,source:h.source,event:h.event,policy:h.policy,hash:h.fingerprint})),
    warnings,format:profile.runner==='none'?'proposal':'isolated-check-report',installScripts:false,
    changed:preview.projectPolicy?.priorChanges}}
}

export function registerProjectIndex(app:FastifyInstance,home:string,store?:Store) {
  const indexes=new Map<string,Index>()
  let busy=false
  async function limited<T>(fn:()=>Promise<T>){
    if(busy) throw new Problem(429,'INDEX_BUSY')
    busy=true
    try{return await fn()}finally{busy=false}
  }
  const expiry=setInterval(()=>{
    for(const [id,value] of indexes)if(value.expires<=Date.now())indexes.delete(id)
  },30_000)
  expiry.unref()
  app.addHook('onClose',async()=>{clearInterval(expiry);indexes.clear()})
  const current=async(id:string)=>{
    const index=indexes.get(id)
    if(!index||index.expires<=Date.now())throw new Problem(409,'INDEX_EXPIRED')
    if(index.identity!==await identity(index.root,index.scope,home))throw new Problem(409,'BASE_CHANGED')
    return index
  }
  app.post('/api/project/index/profile',async(req,reply)=>{
    reply.header('cache-control','no-store')
    const c=z.strictObject({id:z.uuid(),revision:z.number().int().positive().optional()}).parse(req.body)
    if(!store)throw new Problem(403,'PROJECT_MANAGEMENT_UNAVAILABLE')
    return limited(async()=>{
      const index=await current(c.id)
      const active=projectFor(index.root,store)
      return {latest:active?.revision??0,profile:c.revision?projectRevision(store,index.root,c.revision):active}
    })
  })
  // A first-run registration only opens the listed files. No full tree
  // indexing or project commands are needed in the terminal wizard.
  app.post('/api/project/register-first',async req=>{
    if(!store)throw new Problem(403,'PROJECT_MANAGEMENT_UNAVAILABLE')
    const {dir,...input}=projectChoice.omit({id:true,previous:true}).extend({
      dir:directorySchema.shape.dir,enabled:z.literal(true),
    }).parse(req.body)
    return limited(async()=>{
      const root=await checkedDirectory(dir)
      const index={root,identity:await identity(root,'',home),rows:[],scope:'',expires:Date.now()+ttl}
      const choice={...input,previous:0,id:randomUUID()}
      const {profile,evidence}=await prepareProject(index,home,store,choice)
      const fingerprint=hashBody([profile,evidence])
      if(!choice.confirm)return {profile,evidence,fingerprint,stored:false}
      if(choice.confirm!==fingerprint||index.identity!==await identity(root,'',home))
        throw new Problem(409,'PROJECT_REVISION_CHANGED')
      profile.at=new Date().toISOString()
      saveProject(store,profile)
      return {profile,fingerprint,stored:true}
    })
  })
  app.post('/api/project/index/shared',async(req,reply)=>{
    reply.header('cache-control','no-store')
    const c=z.strictObject({id:z.uuid(),query:z.string().trim().max(160)}).parse(req.body)
    return limited(async()=>{
      const index=await current(c.id)
      const shared=await trackedOutside(index,home)
      const names=shared.paths.filter(p=>p.toLowerCase().includes(c.query.toLowerCase()))
      return {root:shared.root,count:names.length,paths:names.slice(0,120)}
    })
  })
  app.post('/api/project/index/read',async(req,reply)=>{
    reply.header('cache-control','no-store')
    const c=z.strictObject({id:z.uuid(),revision:z.number().int().positive(),path:projectPath}).parse(req.body)
    return limited(async()=>{
      const index=await current(c.id)
      const policy=projectFor(index.root,store)
      if(!policy?.enabled||policy.revision!==c.revision||policy.identity!==await identity(index.root,'',home))
        throw new Problem(409,'PROJECT_REVISION_CHANGED')
      const ref=policy.refs.find(f=>f.path===c.path)
      if(!ref)throw new Problem(403,'OUT_OF_SCOPE')
      const [file]=await sharedProjectFiles({...policy,refs:[ref]})
      return {path:c.path,hash:ref.hash,content:file.content}
    })
  })
  app.post('/api/project/index/register',async(req,reply)=>{
    reply.header('cache-control','no-store')
    const c=projectChoice.parse(req.body)
    if(!store)throw new Problem(403,'PROJECT_MANAGEMENT_UNAVAILABLE')
    const request=c.confirm&&req.headers['idempotency-key']?
      z.uuid().parse(req.headers['idempotency-key']):undefined
    const prior=request?store.receipt(request):undefined
    if(prior){
      if(prior.action!=='project-policy'||prior.bodyHash!==hashBody(c))throw new Problem(409,'REQUEST_KEY_CONFLICT')
      return prior.result
    }
    return limited(async()=>{
      const index=await current(c.id)
      const {profile,evidence}=await prepareProject(index,home,store,c)
      const fingerprint=hashBody([profile,evidence])
      if(!c.confirm)return {profile,evidence,fingerprint,stored:false}
      if(c.confirm!==fingerprint)throw new Problem(409,'PROJECT_REVISION_CHANGED')
      await current(c.id)
      profile.at=new Date().toISOString()
      if(request)return saveProject(store,profile,{key:request,body:c,fingerprint})
      saveProject(store,profile)
      return {profile,fingerprint,stored:true}
    })
  })
  app.post('/api/project/index',async(req,reply)=>{
    reply.header('cache-control','no-store')
    return limited(async()=>{
      const {index,git,truncated,subproject}=await indexProject(home,req.body)
      const id=randomUUID()
      if(indexes.size>=4) indexes.delete(indexes.keys().next().value!)
      indexes.set(id,index)
      const active=projectFor(index.root,store)
      return {id,scope:index.scope,rows:index.rows,git,truncated,subproject,searchFiles,searchBytes,
        project:active?{revision:active.revision,enabled:active.enabled}:undefined,
        privateWorktree:(await inspectProject(index.root)).privateWorktree}
    })
  })
  app.post('/api/project/index/search',async(req,reply)=>{
    reply.header('cache-control','no-store')
    const {id,indexes:ordinals,query}=searchSchema.parse(req.body)
    const index=indexes.get(id)
    if(!index || index.expires<=Date.now()) throw new Problem(409,'INDEX_EXPIRED')
    return limited(()=>searchIndex(home,index,ordinals,query))
  })
  app.post('/api/project/index/dependencies',async(req,reply)=>{
    reply.header('cache-control','no-store')
    const {id,indexes:ids,workspacePackages}=dependencySchema.parse(req.body)
    const index=indexes.get(id)
    if(!index||index.expires<=Date.now())throw new Problem(409,'INDEX_EXPIRED')
    return limited(()=>dependencyCandidates(home,index,ids,workspacePackages))
  })
}

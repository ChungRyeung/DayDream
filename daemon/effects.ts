import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { unlinkSync, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { runManaged } from './runner.ts'
import { checkExecution, executionBinary, m6, m7, originalWrites, registerProcess } from './rust-host.ts'
import { attemptRoot } from './attempt-space.ts'
import type { Store } from './store.ts'
import { sha } from '../shared/local.ts'
import { approvedPath, checkedDirectory } from './workspace.ts'

// Store exact NTFS timestamps as decimal strings (100 ns units since 1601).
// Older receipts omit attributes. A new receipt records null for absence.
export type FileAttributes = {
  flags: number
  created100ns: string
  modified100ns: string
  securityHash: string
}
export type DiskFile = {
  path: string
  content: string | null
  identity: string
  attributes?: FileAttributes | null
}
type Guard = () => Promise<void>
type Intent = (planned: DiskFile) => void
const source = fileURLToPath(new URL('../tools/ac-effects.cs', import.meta.url))
const bin = join(dirname(source), 'ac-jobwrap-bin')
const system = process.env.SystemRoot ?? 'C:\\Windows'
const env = { SystemRoot: system, WINDIR: system, TEMP: bin, TMP: bin, PATH: join(system, 'System32') }
const effectEnv=(root:string)=>m7?{
  SystemRoot:system,WINDIR:system,PATH:join(system,'System32'),
  DAYDREAM_M7:'1',DAYDREAM_EFFECT_ROOT:resolve(root),
}:env
function effectPath(file:string){
  if(!m7)return Buffer.from(file,'utf16le').toString('base64')
  check(file.isWellFormed()&&!/[\p{Cc}|]/u.test(file),'UNSAFE_PATH')
  return file
}
const fileLimit = 128 * 1024
export const assetLimit = 8 * 1024 * 1024
function error(code: string) {
  return Object.assign(new Error(code), { code })
}
function check(value: unknown, code: string): asserts value {
  if (!value) throw error(code)
}

async function compile() {
  check(process.platform === 'win32' && process.arch === 'x64', 'EFFECT_UNSUPPORTED')
  await mkdir(bin, { recursive: true })
  await checkedDirectory(bin)
  const compiler = join(system, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const target = join(bin, 'effects-' + randomUUID() + '.exe')
  const args = [
      '/nologo',
      '/noconfig',
      '/r:System.dll',
      '/target:exe',
      '/platform:x64',
      '/optimize+',
      '/out:' + target,
      source,
    ]
  if (m6) {
    // The remaining private handoff transaction still needs a two-way
    // COMMIT barrier. Build that helper lazily through the managed job.
    const built = await runManaged(compiler,args,{env,cwd:bin,timeoutMs:12_000})
    check(built.code===0,'EFFECT_UNSUPPORTED')
  } else {
    await promisify(execFile)(compiler,args,{ env, cwd: bin, windowsHide: true, timeout: 12_000 })
  }
  process.once('exit', () => {
    try {
      unlinkSync(target)
    } catch {
      /* still active */
    }
  })
  return target
}
let compiled: Promise<string> | undefined
export async function prepareEffects(): Promise<string> {
  return executionBinary('Owner') ?? transactionHelper()
}
async function transactionHelper(): Promise<string> {
  if(m7)return executionBinary('Effects')!
  compiled ??= compile().catch(() => {
    compiled = undefined
    throw error('EFFECT_UNSUPPORTED')
  })
  return compiled
}

function fileId(stat: BigIntStats) {
  return stat.dev + ':' + stat.ino
}
function assertText(value: string) {
  check(
    value.isWellFormed() &&
      Buffer.byteLength(value) <= fileLimit &&
      !/[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(value),
    'INVALID_TEXT',
  )
}
function identity(parent: string, stat: BigIntStats, content: string | Buffer) {
  // BY_HANDLE_FILE_INFORMATION timestamps have a 100 ns resolution. File
  // identity includes its parent and file ID, not just matching contents.
  return parent + ':' + fileId(stat) + ':' + stat.mtimeNs / 100n + ':' + sha(content)
}
function unchanged(a: BigIntStats, b: BigIntStats) {
  return (
    fileId(a) === fileId(b) &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs
  )
}
async function maybeStat(file: string) {
  try {
    return await lstat(file, { bigint: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}
async function locate(root: string, path: string) {
  check(/^[a-z]:[\\/]/i.test(root), 'UNSAFE_PATH')
  const parts = approvedPath(path).split('/')
  const file = join(root, ...parts)
  const parent = await checkedDirectory(dirname(file))
  let cursor = parent
  for (let i = 1; i < parts.length; i++) {
    check(!(await maybeStat(join(cursor, '.git'))), 'UNSAFE_PATH')
    cursor = dirname(cursor)
  }
  const parentId = fileId(await lstat(parent, { bigint: true }))
  return { parent, parentId, file }
}

export async function readDisk(root: string, path: string): Promise<DiskFile> {
  return readRecord(root, path, false)
}
// Only this local operation uses base64. The identity always hashes the original bytes.
export async function readAsset(root: string, path: string): Promise<DiskFile> {
  return readRecord(root, path, true)
}
async function readRecord(root: string, path: string, raw: boolean): Promise<DiskFile> {
  const { parent, parentId, file } = await locate(root, path)
  const stat = await maybeStat(file)
  if (!stat) return { path, content: null, identity: parentId + ':absent' }
  check(stat.isFile() && stat.nlink === 1n && relative(file, await realpath(file)) === '', 'UNSAFE_PATH')
  check((stat.mode & 0o222n) !== 0n, 'READ_ONLY')
  check(stat.size <= (raw ? assetLimit : fileLimit), 'FILE_TOO_LARGE')
  const h = await open(file, 'r')
  try {
    check(unchanged(stat, await h.stat({ bigint: true })), 'DISK_CHANGED')
    const bytes = Buffer.alloc(Number(stat.size) + 1)
    const result = await h.read(bytes)
    check(
      result.bytesRead === Number(stat.size) &&
        unchanged(stat, await h.stat({ bigint: true })) &&
        unchanged(stat, await lstat(file, { bigint: true })) &&
        fileId(await lstat(parent, { bigint: true })) === parentId,
      'DISK_CHANGED',
    )
    const data = bytes.subarray(0, result.bytesRead)
    if (raw) return { path, content: data.toString('base64'), identity: identity(parentId, stat, data) }
    const content = data.toString('utf8')
    check(Buffer.from(content).equals(bytes.subarray(0, result.bytesRead)), 'INVALID_TEXT')
    assertText(content)
    return { path, content, identity: identity(parentId, stat, content) }
  } finally {
    await h.close()
  }
}

const failures: Record<number, string> = {
  31: 'SHARING_VIOLATION',
  32: 'DISK_CHANGED',
  33: 'EFFECT_UNSUPPORTED',
  34: 'UNSAFE_FILE_ATTRIBUTES',
  35: 'EFFECT_UNKNOWN',
  36: 'EFFECT_FAILED',
  37: 'EFFECT_TIMEOUT',
  38: 'PROJECT_NO_SPACE',
}
function encode(fields?: FileAttributes | null) {
  if (!fields) return '-'
  const { flags, created100ns, modified100ns, securityHash } = fields
  const line = [flags, created100ns, modified100ns, securityHash].join(':')
  check(/^\d{1,5}:\d{1,19}:\d{1,19}:[a-f0-9]{64}$/.test(line), 'UNSAFE_FILE_ATTRIBUTES')
  return line
}
function decode(line: string, absent: boolean): FileAttributes | null {
  if (absent) {
    check(line === '-', 'UNSAFE_FILE_ATTRIBUTES')
    return null
  }
  const [flags, created100ns, modified100ns, securityHash] = line.split(':')
  const data = { flags: Number(flags), created100ns, modified100ns, securityHash }
  check(encode(data) === line, 'UNSAFE_FILE_ATTRIBUTES')
  return data
}
export function sameAttributes(a: DiskFile, b: DiskFile) {
  return (
    (a.attributes === undefined) === (b.attributes === undefined) &&
    encode(a.attributes) === encode(b.attributes)
  )
}
export async function preflight(root: string, files: DiskFile[], raw = false) {
  if (!files.length) return []
  const input = m6 ? [] : [String(files.length)]
  for (const f of files) {
    const target = await locate(root, f.path)
    if (m6) {
      check(!/[\p{Cc}]/u.test(target.file+f.identity) && target.file.isWellFormed(),'UNSAFE_PATH')
      input.push(target.file+'\t'+f.identity)
    } else input.push(Buffer.from(target.file, 'utf16le').toString('base64'), f.identity)
  }
  const helper = await prepareEffects()
  const mode = raw ? 'asset-preflight' : 'preflight'
  const result = await runManaged(helper, [m6 ? mode : '--'+mode], {
    cwd: m6 ? dirname(helper) : bin,
    env,
    input: input.join('\n') + '\n',
    timeoutMs: 15000,
    maxBytes: 8192,
  })
  if (result.code) throw error(failures[result.code] ?? 'PREFLIGHT_FAILED')
  const lines = result.stdout.trim().split(/\r?\n/)
  check(lines.length === files.length, 'PREFLIGHT_FAILED')
  return files.map((file, i) => {
    const seen = { ...file, attributes: decode(lines[i], file.content === null) }
    check(file.attributes === undefined || sameAttributes(file, seen), 'DISK_CHANGED')
    return seen
  })
}
// Run once for the whole write set before any original effect. Prove both
// the forward and reverse metadata in the real destination directories.
export async function probeRestoration(
  root: string,
  files: { path: string; attributes?: FileAttributes | null }[],
) {
  originalWrites(root)
  if (!files.length) return
  const input = [String(files.length)]
  for (const f of files) {
    const target = await locate(root, f.path)
    input.push(effectPath(target.file), encode(f.attributes))
  }
  const helper=await transactionHelper()
  const result = await runManaged(helper, ['--probe'], {
    cwd: m7?dirname(helper):bin,
    env:effectEnv(root),
    beforeStart:async()=>originalWrites(root),
    input: input.join('\n') + '\n',
    timeoutMs: 15000,
    maxBytes: 4096,
  })
  if (result.code) throw error(failures[result.code] ?? 'PREFLIGHT_FAILED')
}
function remaining(until: number) {
  const ms = Math.floor(until - performance.now())
  check(ms > 0, 'EFFECT_TIMEOUT')
  return ms
}
const retryDelays=[100,250,600,1500,3000]
export function fileBudget() { return {until:performance.now()+15_000,retries:0} }
type Report={onAttempt:()=>void;onRetry:(delayMs:number)=>void}
async function retryLock(err:unknown,budget:ReturnType<typeof fileBudget>,onRetry?:Report['onRetry']){
  const code=(err as NodeJS.ErrnoException)?.code
  if(code!=='SHARING_VIOLATION'&&code!=='EBUSY')throw err
  const delay=retryDelays[budget.retries++]
  if(!delay)throw error('SHARING_VIOLATION')
  check(remaining(budget.until)>delay,'EFFECT_TIMEOUT')
  onRetry?.(delay)
  await pause(delay)
}

export type MoveItem = {
  suffix: string
  type: 'D' | 'F'
  identity: string
  sha256?: string
  attributes?: FileAttributes | null
  directoryMetadata?: string
  bytes: number
}
// No replacement flag, shell invocation, fallback to copy, or recursive delete.
export async function relocate(
  root: string, source: string, target: string, parents: Record<string,string>, items: MoveItem[],
  publish?: Guard, report?:Report, budget=fileBudget(),
) {
  originalWrites(root)
  for(;;){
    remaining(budget.until)
    report?.onAttempt()
    try {
      return await relocateOnce(root,source,target,parents,items,budget.until,publish)
    } catch(err) {
      // Only a definite sharing violation is eligible. An interrupted
      // helper may already have renamed the object and must never replay.
      await retryLock(err,budget,report?.onRetry)
    }
  }
}
async function relocateOnce(
  root:string,source:string,target:string,parents:Record<string,string>,items:MoveItem[],
  until:number,publish?:Guard,
) {
  const src = await locate(root, source)
  const dst = await locate(root, target)
  check(src.parentId === parents[source] && dst.parentId === parents[target], 'DISK_CHANGED')
  const encodePath = effectPath
  const input = [encodePath(src.file), encodePath(dst.file), src.parentId, dst.parentId, String(items.length)]
  const folders = new Map<string, MoveItem>()
  for (const item of items) {
    const absolute = join(root, approvedPath(source + item.suffix))
    if (item.type === 'D') folders.set(absolute,item)
    input.push(encodePath(absolute), item.type, item.identity,
      item.type === 'F' ? encode(item.attributes) : item.directoryMetadata ?? '-')
  }
  const helper=await transactionHelper()
  const timeoutMs=remaining(until)
  const signal=AbortSignal.timeout(timeoutMs)
  let dispatched=false
  const result = await runManaged(helper, [publish ? '--relocate' : '--plan-move'], {
    cwd: m7?dirname(helper):bin, env:effectEnv(root), input: input.join('\n') + '\n', timeoutMs,signal,maxBytes: 256 * 1024,
    beforeStart:async()=>{
      remaining(until)
      await publish?.()
      remaining(until)
      originalWrites(root)
      dispatched=!!publish
    },
  }).catch(err=>{
    if(m7&&dispatched&&err?.code==='JOB_UNKNOWN')throw error('EFFECT_UNKNOWN')
    if(err?.code==='TIMEOUT'||(signal.aborted&&err?.code==='CANCELLED'))
      throw error(dispatched?'EFFECT_UNKNOWN':'EFFECT_TIMEOUT')
    throw err
  })
  if (result.code) throw error(failures[result.code] ?? 'EFFECT_FAILED')
  if (publish) return
  for (const line of result.stdout.trim().split(/\r?\n/).filter(Boolean)) {
    const [path, metadata] = line.split('|')
    const name = m7 ? path : Buffer.from(path, 'base64').toString('utf16le')
    const folder = folders.get(name)
    check(folder && /^\d+:\d+:[a-f0-9]{64}$/.test(metadata), 'PREFLIGHT_FAILED')
    folder.directoryMetadata = metadata
    folders.delete(name)
  }
  check(!folders.size, 'PREFLIGHT_FAILED')
}

// The trusted helper performs one fixed native operation, not a shell or
// user command. Its only way past the transaction barrier is this open pipe.
// Wait for the child and any outstanding guard to finish before another
// write is allowed. A timeout after COMMIT is deliberately ambiguous.
async function attempt(
  exe: string,
  root: string,
  file: string,
  parentId: string,
  before: DiskFile,
  content: string | null,
  guard: Guard,
  intent: Intent,
  until: number,
  attributes?: FileAttributes | null,
  raw = false,
): Promise<DiskFile> {
  const budget = remaining(until)
  const child = spawn(exe, raw ? ['--asset'] : m7 ? ['--text'] : [], {
    cwd: m7?dirname(exe):bin, env:effectEnv(root), windowsHide: true, stdio: 'pipe',
  })
  let commitSent = false
  let planned: DiskFile | undefined
  let failed: unknown
  let barrier: Promise<void> | undefined
  let line = ''
  const abort = (reason: unknown) => {
    failed ??= reason
    child.stdin.end()
    if (child.exitCode === null && !child.killed) child.kill()
  }
  const timer = setTimeout(() => abort(error(commitSent ? 'EFFECT_UNKNOWN' : 'EFFECT_TIMEOUT')), budget)
  const done = new Promise<number | null>((resolve) => {
    child.on('error', () => {
      failed ??= error(commitSent ? 'EFFECT_UNKNOWN' : 'EFFECT_FAILED')
    })
    child.once('close', (code) => resolve(code))
  })
  child.stdin.on('error', () => {})
  child.stderr.resume()
  child.stdout.on('error', () => abort(error('EFFECT_UNKNOWN')))
  child.stdout.on('data', (chunk) => {
    line += chunk.toString('ascii')
    if (line.length > 360 || barrier) {
      abort(error('EFFECT_UNKNOWN'))
      return
    }
    if (!line.includes('\n')) return
    barrier = (async () => {
      const [id, meta, challenge,extra] = line.trim().split('|')
      if(m7)check(/^[0-9a-f]{32}$/.test(challenge) && extra===undefined,'EFFECT_FAILED')
      check(
        content === null
          ? id === parentId + ':absent'
          : /^\d+:\d+:\d+:\d+:-?\d+:[a-f0-9]{64}$/.test(id) &&
              id.startsWith(parentId + ':') &&
              id.endsWith(':' + sha(raw ? Buffer.from(content, 'base64') : content)),
        'DISK_CHANGED',
      )
      await guard()
      if (failed || child.exitCode !== null) return
      remaining(until)
      planned = { path: before.path, content, identity: id }
      if (before.attributes !== undefined) planned.attributes = decode(meta, content === null)
      await intent({ ...planned })
      remaining(until)
      if (failed || child.exitCode !== null) return
      if(m7)checkExecution()
      commitSent = true
      child.stdin.end(m7?'COMMIT '+challenge+'\n':'COMMIT\n')
    })().catch(abort)
  })
  let release:(()=>void)|undefined
  try{
    if(m7){
      check(child.pid,'EFFECT_FAILED')
      release=await registerProcess(child.pid)
      checkExecution()
      check(executionBinary('Effects')===exe,'RUNTIME_CHANGED')
    }
    if(!failed&&child.exitCode===null)child.stdin.write([
      effectPath(file),
      before.identity,
      content === null ? '-' : raw ? content : Buffer.from(content).toString('base64'),
      encode(before.attributes),
      encode(attributes),
      '',
    ].join('\n'))
  }catch(e){abort(e)}
  const code = await done
  await release?.()
  clearTimeout(timer)
  await barrier
  if (failed) throw failed
  if (code !== 0) throw error(failures[code ?? -1] ?? (commitSent ? 'EFFECT_UNKNOWN' : 'EFFECT_FAILED'))
  check(planned && commitSent, 'EFFECT_UNKNOWN')
  return planned
}

export async function replaceDisk(
  root: string,
  before: DiskFile,
  content: string | null,
  guard: Guard,
  intent: Intent,
  onAttempt?: () => void,
  attributes?: FileAttributes | null,
  onRetry?: (delayMs: number) => void,
): Promise<DiskFile> {
  originalWrites(root)
  if (content !== null) assertText(content)
  return replaceRecord(root, before, content, guard, intent, false, onAttempt, attributes, onRetry)
}
export async function replaceAsset(
  root: string, before: DiskFile, content: string | null, guard: Guard, intent: Intent,
  attributes?: FileAttributes | null,report?:Report,
) {
  originalWrites(root)
  if (content !== null) {
    const bytes = Buffer.from(content, 'base64')
    check(bytes.length <= assetLimit && bytes.toString('base64') === content, 'INVALID_BINARY')
  }
  return replaceRecord(root, before, content, guard, intent, true, report?.onAttempt, attributes,report?.onRetry)
}
// Private editing may only replace an existing file in this live attempt.
// A caller cannot opt into this exception by naming a folder "handoff".
const privateEdit=Symbol('attempt handoff')
export async function replaceHandoff(store:Store,runId:string,before:DiskFile,content:string,guard:Guard){
  assertText(content)
  const run=store.get(runId)
  const root=join(attemptRoot(store,run.attemptId),'handoff')
  const verify=async()=>{
    await guard()
    if(!m6)return
    const now=store.get(runId)
    check(!store.recoveryOnly && now.attemptId===run.attemptId && now.state==='waiting_handoff' &&
      !now.collected && !now.team && now.input.provider==='manual' &&
      now.input.files.length===1 && now.input.files[0]===before.path && before.content!==null &&
      root===join(attemptRoot(store,now.attemptId),'handoff'),'STALE_HANDOFF')
    const base=await checkedDirectory(now.input.dir),copy=await checkedDirectory(root)
    const outside=(a:string,b:string)=>/^\.\.(?:[\\/]|$)|^[a-z]:[\\/]/i.test(relative(a,b))
    check(outside(base,copy)&&outside(copy,base),'UNSAFE_PATH')
  }
  await verify()
  return replaceRecord(root,before,content,verify,()=>{},false,undefined,undefined,undefined,privateEdit)
}
async function replaceRecord(
  root: string, before: DiskFile, content: string | null, guard: Guard, intent: Intent,
  raw: boolean, onAttempt?: () => void, attributes?: FileAttributes | null,
  onRetry?: (delayMs: number) => void,
  permission?: typeof privateEdit,
): Promise<DiskFile> {
  if (permission!==privateEdit) originalWrites(root)
  check(content !== before.content, 'NO_CHANGES')
  const budget=fileBudget()
  const {until}=budget
  const helper = await transactionHelper()
  for (;;) {
    remaining(until)
    onAttempt?.()
    let committed=false
    try {
      await guard()
      const current = await readRecord(root, before.path, raw)
      check(current.identity === before.identity && current.content === before.content, 'DISK_CHANGED')
      const { file, parentId } = await locate(root, before.path)
      check(before.identity.startsWith(parentId + ':'), 'DISK_CHANGED')
      const plan = await attempt(helper, root, file, parentId, before, content, guard, intent, until, attributes, raw)
      committed=true
      const actual = await readRecord(root, before.path, raw).catch(() => {
        throw error('EFFECT_UNKNOWN')
      })
      check(plan.identity === actual.identity && actual.content === content, 'EFFECT_UNKNOWN')
      if (plan.attributes !== undefined) {
        await preflight(root, [plan], raw).catch(() => {
          throw error('EFFECT_UNKNOWN')
        })
        actual.attributes = plan.attributes
      }
      return actual
    } catch (err) {
      if(committed)throw error('EFFECT_UNKNOWN')
      await retryLock(err,budget,onRetry)
    }
  }
}

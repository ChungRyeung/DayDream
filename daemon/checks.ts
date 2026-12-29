import {nodeRuntime,executionPin} from './rust-host.ts'
import { randomBytes } from 'node:crypto'
import {resources as resourcePolicy} from './resource-policy.ts'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, writeFile, rename, lstat, unlink } from 'node:fs/promises'
import { basename, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clean, looksSecret, type Case, type Check } from '../shared/contracts.ts'
import { sha, hashBody } from '../shared/local.ts'
import { approvedPath, checkedDirectory, verifyCopy, type TextFile } from './workspace.ts'
import { runManaged } from './runner.ts'
import { installPolicy, selectedInstall } from './dependencies.ts'
import { newReport, suiteHash } from './verify.ts'
import { diagnostic } from './tool-output.ts'
import { testRunner } from '../web/graph.js'
import { offlinePlan, isolatedReport, approvedInstall, installationMode } from './offline-checks.ts'
import { offlineNodePlan, isolatedNode } from './offline-checks.ts'
import type { Store } from './store.ts'
import { assertProjectAttempt, policyForSlot, projectFor, type ProjectPolicy } from './project-policy.ts'
import { sharedProjectFiles } from './workspace.ts'
import type { Run } from '../shared/contracts.ts'
import { cacheInstall, stagedInstall } from './dependencies.ts'

async function registeredReferences(project:ProjectPolicy|undefined) {
  if(!project?.enabled)return []
  if(checkPolicy(project.tests)!==project.environment)throw Error('PROJECT_REVISION_CHANGED')
  if(!project.stageRefs)return []
  if(!project.tests.length||(testRunner(project.tests[0])!=='node'&&!hasOfflineRunner(project.tests)))
    throw Error('OFFLINE_CHECK_REQUIRED')
  return sharedProjectFiles(project)
}

export async function assertProjectEnvironment(store:Store,run:Run) {
  assertProjectAttempt(store,run)
  const project=projectFor(run.input.dir,store)
  if(project?.enabled)await registeredReferences(project)
}

const reporter = new URL('../tools/check-reporter.mjs', import.meta.url)
const helper = new URL('../tools/ac-jobwrap.cs', import.meta.url)
const limits = { timeoutMs: 20_000, maxBytes: 1024 * 1024 }
const checkerEnv = (cwd: string) => ({
  AC_CLONE_DIR:cwd, AC_SLOT_INDEX:sha(cwd).slice(0,16),
  SystemRoot: process.env.SystemRoot,
  TEMP: cwd,
  TMP: cwd,
  NO_COLOR: '1',
})
export const checkArgs = (tests: string[]) => [
  '--permission',
  '--allow-fs-read=.',
  '--allow-fs-read=' + fileURLToPath(reporter),
  '--test',
  '--test-isolation=none',
  '--test-reporter=' + reporter.href,
  '--',
  ...tests,
]

// External runtimes can execute arbitrary project code with the PC user's
// rights. Never look them up on PATH, in a workspace or through npx. Only
// a locally registered installation + a fresh PC decision may run one.
type External = 'pytest' | 'vitest'
const externalEnv = (cwd: string) => ({
  ...checkerEnv(cwd),
  HOME: cwd,
  USERPROFILE: cwd,
  TMPDIR: cwd,
  CI: '1',
  PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1',
})
function externalPlan(kind: External, tests: string[], report = '<fresh-report>') {
  const setting = kind === 'pytest' ? 'DAYDREAM_PYTEST_PYTHON' : 'DAYDREAM_VITEST_CLI'
  const path = process.env[setting]
  if (!path || !/^[A-Za-z]:[\\/]/.test(path) || /[\0-\x1f;"<>|]/.test(path)) return
  try {
    const entry = realpathSync.native(path)
    if (!/^[A-Za-z]:\\/.test(entry)) return
    const dir = dirname(entry)
    const identities: string[] = []
    const bind = (file: string) => {
      const s = statSync(file, { bigint: true })
      if (!s.isFile() || s.size > 32n * 1024n * 1024n) throw Error('INVALID_RUNTIME')
      identities.push(hashBody([file, String(s.ino), String(s.mtimeNs), sha(readFileSync(file))]))
    }
    bind(entry)
    if (kind === 'pytest') {
      if (!/^python(?:3(?:\.\d+)?)?\.exe$/i.test(basename(entry))) return
      const root = basename(dir).toLowerCase() === 'scripts' ? dirname(dir) : dir
      const site = join(root, 'Lib', 'site-packages')
      bind(join(site, 'pytest', '__init__.py'))
      bind(join(site, '_pytest', 'main.py'))
      bind(join(site, '_pytest', '_version.py'))
      const plugin = join(site, 'pytest_jsonreport', 'plugin.py')
      const json = existsSync(plugin)
      bind(json ? plugin : join(site, '_pytest', 'junitxml.py'))
      const config = report + '.ini'
      // -I -S ignores user sites, environment injection and executable .pth files.
      const script =
        'import os,sys;sys.path.append(sys.argv.pop(1));import pytest;sys.path.append(os.getcwd());raise SystemExit(pytest.main(sys.argv[1:]))'
      const args = [
        '-I',
        '-B',
        '-S',
        '-X',
        'utf8',
        '-c',
        script,
        site,
        '-c',
        config,
        '--rootdir=.',
        '--confcutdir=.',
        '-p',
        'no:cacheprovider',
        ...(json
          ? ['-p', 'pytest_jsonreport.plugin', '--json-report', '--json-report-file=' + report]
          : ['--junitxml=' + report, '-o', 'junit_family=xunit1']),
        '--',
        ...tests,
      ]
      return {
        exe: entry,
        args,
        format: json ? ('pytest' as const) : ('junit' as const),
        config,
        content: '[pytest]\nxfail_strict = true\n',
        identities,
      }
    }
    if (basename(entry) !== 'vitest.mjs') return
    const manifest = join(dir, 'package.json')
    bind(manifest)
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    if (pkg.name !== 'vitest' || !/^4\./.test(pkg.version)) return
    const api = join(dir, 'dist', 'index.js')
    bind(api)
    bind(join(dir, 'dist', 'cli.js'))
    const config = report + '.config.mjs'
    const content =
      'export default ' +
      JSON.stringify({
        resolve: { alias: { vitest: api.replaceAll('\\', '/') } },
        test: { include: tests, cache: false, allowOnly: false, globals: true, fileParallelism: false },
      })
    const args = [
      entry,
      'run',
      '--config',
      config,
      '--configLoader=native',
      '--reporter=json',
      '--outputFile=' + report,
      '--no-watch',
      '--no-cache',
    ]
    return { exe: nodeRuntime(), args, format: 'vitest' as const, config, content, identities }
  } catch {
    return
  }
}

export function hasOfflineRunner(tests:string[]) {
  const kind=tests[0] && testRunner(tests[0])
  if((kind!=='pytest'&&kind!=='vitest')||tests.some(t=>testRunner(t)!==kind))return false
  try { return !!offlinePlan(kind) } catch { return false }
}

export function requireCheckBoundary(input:{tests:string[];localOnly?:boolean;localInference?:boolean;automation?:unknown;scope?:string;graph?:import('../web/graph.js').Graph}){
  if(input.scope==='read_only'||!input.tests.length||testRunner(input.tests[0])==='node')return
  if(hasOfflineRunner(input.tests))return 'isolated' as const
  if(input.localOnly||input.localInference||input.automation||input.graph?.nodes.some(n=>n.kind==='Check'&&n.config.redGreen))
    throw Error('OFFLINE_CHECK_REQUIRED')
}

function runtimePolicy(kind:External,tests:string[]){
  try{return offlinePlan(kind)??externalPlan(kind,tests)}
  catch{return {kind,blocked:true}}
}
export function checkCommand(tests: string[]) {
  const kind = tests.length && testRunner(tests[0])
  if (kind !== 'pytest' && kind !== 'vitest') {
    const isolated=offlineNodePlan()
    return isolated ? ['격리 Node 검사 · 외부 네트워크 및 호스트 마운트 차단',isolated.exe,isolated.image,
      ...isolated.flags,'/usr/local/bin/node',...isolated.args,...tests] : [nodeRuntime(), ...checkArgs(tests)]
  }
  const sandbox=offlinePlan(kind)
  if(sandbox)return ['격리 검사 · 별도 포트·DB·빌드·캐시 · 호스트 연결 없음',sandbox.exe,sandbox.image,
    'daydream.check.json 허용 준비 명령 · '+(sandbox.profiles.join(', ')||'없음'),
    'PC에서 지문 승인한 의존성만 · '+(kind==='vitest'?'npm ci --offline --ignore-scripts':'pip --no-index --require-hashes --only-binary=:all:'),
    ...sandbox.flags,kind,...tests]
  const plan = externalPlan(kind, tests)
  if (!plan) throw Error(kind === 'pytest' ? 'PYTEST_UNAVAILABLE' : 'VITEST_UNAVAILABLE')
  return [
    'PC 전용 · 선택한 복사본에서 실행하지만 파일·네트워크·하위 프로세스 접근이 가능합니다. 신뢰할 수 있는 코드만 승인하세요.',
    plan.exe,
    ...plan.args,
    plan.content,
  ]
}
export function checkPolicy(tests: string[]) {
  const exe = statSync(nodeRuntime(), { bigint: true })
  const kind = tests.length && testRunner(tests[0])
  // The application-wide review policy uses [] and also protects post-apply
  // verification. A changed runtime invalidates pending external approvals.
  const external =
    kind === 'pytest' || kind === 'vitest'
      ? { kind, plan: runtimePolicy(kind, tests), env: externalEnv('<slot>') }
      : !tests.length && (process.env.DAYDREAM_PYTEST_PYTHON || process.env.DAYDREAM_VITEST_CLI || process.env.DAYDREAM_OFFLINE_PYTEST_IMAGE || process.env.DAYDREAM_OFFLINE_VITEST_IMAGE)
        ? {
            pytest: runtimePolicy('pytest', []),
            vitest: runtimePolicy('vitest', []),
            env: externalEnv('<slot>'),
          }
        : undefined
  return hashBody({
    format: 'ac-node-test/3',
    ...((!tests.length||kind==='node')&&process.env.DAYDREAM_OFFLINE_NODE_IMAGE!==undefined?
      {isolatedNode:offlineNodePlan()}:{}),
    installer: installPolicy,
    runtime: [process.version, nodeRuntime(), process.platform, process.arch],
    file: [exe.dev, exe.ino, exe.size, exe.mtimeNs, exe.ctimeNs].map(String),
    reporter: sha(readFileSync(reporter)),
    helper: executionPin()??sha(readFileSync(helper)),
    limits,
    command: external ? { version: 'daydream-external/2', external, tests } : checkArgs(tests),
    env: checkerEnv('<slot>'),
  })
}

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 300 &&
    value.trim() === value &&
    value === clean(value) &&
    !/[\r\n\t]/.test(value) &&
    !looksSecret(value)
  )
}
export function validCases(cases: Case[]): boolean {
  const ids = new Set<string>()
  for (const c of cases) {
    if (!validId(c.id) || ids.has(c.id) || !['passed', 'failed', 'skipped'].includes(c.status)) return false
    if (c.status === 'failed' && (typeof c.cause !== 'string' || !c.cause.trim())) return false
    ids.add(c.id)
  }
  return cases.length > 0
}

// TAP from the old profile is accepted only for unambiguous flat suites.
// New slots use the in-process node:test reporter, including nested tests.
export function readTap(stdout: string, exit: number): Case[] | undefined {
  const text = stdout.replaceAll('\r\n', '\n')
  if (!text.startsWith('TAP version 13\n') || ![0, 1].includes(exit)) return
  const records: Case[] = []
  const matches = [...text.matchAll(/^(not )?ok (\d+) - (.*)$/gm)]
  const ids = new Set<string>()
  for (const [i, m] of matches.entries()) {
    const id = m[3].split(/\s+# (?:SKIP|TODO)\b/i)[0].trim()
    if (!validId(id) || ids.has(id) || +m[2] !== i + 1) return
    ids.add(id)
    const details = text.slice(m.index! + m[0].length, matches[i + 1]?.index)
    if (!/^\s*type: 'test'$/m.test(details)) return
    if (/# (SKIP|TODO)\b/i.test(m[3])) records.push({ id, status: 'skipped' })
    else if (m[1]) {
      const cause = details.match(/^  location: .+[\s\S]*?(?=^  (?:stack:|\.\.\.))/m)?.[0]
      if (!cause || !/^  failureType: 'testCodeFailure'$/m.test(cause) || !/^  error: /m.test(cause)) return
      records.push({ id, status: 'failed', cause: sha(cause) })
    } else records.push({ id, status: 'passed' })
  }
  const stat = (name: string) => {
    const rows = [...text.matchAll(new RegExp('^# ' + name + ' (\\d+)$', 'gm'))]
    return rows.length === 1 ? +rows[0][1] : -1
  }
  const n = records.length
  const failed = records.filter((x) => x.status === 'failed').length
  const skipped = records.filter((x) => x.status === 'skipped').length
  if (
    !n ||
    text.match(/^1\.\.\d+$/gm)?.join() !== '1..' + n ||
    stat('tests') !== n ||
    stat('suites') !== 0 ||
    stat('pass') !== n - failed - skipped ||
    stat('fail') !== failed ||
    stat('skipped') < 0 ||
    stat('todo') < 0 ||
    stat('skipped') + stat('todo') !== skipped ||
    stat('cancelled') !== 0 ||
    exit !== Number(failed > 0)
  )
    return
  return records
}

export function compareChecks(base?: Case[], candidate?: Case[]): Check {
  if (!base?.length || !candidate?.length)
    return { status: 'unverified', reason: 'INCOMPLETE_REPORT', base, candidate }
  if (!validCases(base) || !validCases(candidate)) return { status: 'unverified', reason: 'INVALID_REPORT' }
  const before = new Map(base.map((c) => [c.id, c]))
  const after = new Map(candidate.map((c) => [c.id, c]))
  const missing = base.some((c) => !after.has(c.id))
  const fixed = candidate
    .filter((c) => c.status === 'passed' && before.get(c.id)?.status === 'failed')
    .map((c) => c.id)
  const regressions = candidate
    .filter(
      (c) =>
        c.status === 'failed' &&
        (before.get(c.id)?.status !== 'failed' || before.get(c.id)?.cause !== c.cause),
    )
    .map((c) => c.id)
  const reason = missing
    ? 'MISSING_TEST'
    : candidate.some((c) => c.status === 'skipped')
      ? 'SKIPPED_TEST'
      : regressions.length
        ? 'REGRESSION'
        : candidate.some((c) => c.status === 'failed')
          ? 'REMAINING_FAILURE'
          : undefined
  return { status: reason ? 'failed' : 'passed', reason, base, candidate, fixed, regressions }
}

type AssertionProof = { id: string; file: string; expectedHash: string; verified: boolean }
function readNode(
  stdout: string,
  code: number,
  marker: string,
  tests: string[],
  proof?: AssertionProof|AssertionProof[],
): Case[] | undefined {
  if (![0, 1].includes(code)) return
  const reports = stdout.split(/\r?\n/).filter((line) => line.startsWith(marker + ' '))
  if (reports.length !== 1) return
  try {
    const { cases, counts, success } = JSON.parse(reports[0].slice(marker.length + 1)) as {
      cases: (Case & { file: string; assertion?: string; hint?:Parameters<typeof diagnostic>[1] })[]
      counts: Record<string, number>
      success: boolean
    }
    if (
      !Array.isArray(cases) ||
      !validCases(cases) ||
      counts.cancelled !== 0 ||
      counts.tests !== cases.length ||
      success !== (code === 0)
    )
      return
    const seen = new Set(cases.map((c) => c.file))
    if (seen.size !== tests.length || tests.some((file) => !seen.has(file))) return
    const failed = cases.filter((c) => c.status === 'failed').length
    const skipped = cases.filter((c) => c.status === 'skipped').length
    if (
      code !== Number(failed !== 0) ||
      counts.failed !== failed ||
      counts.skipped + counts.todo !== skipped ||
      counts.passed !== cases.length - failed - skipped
    )
      return
    for(const expected of proof?(Array.isArray(proof)?proof:[proof]):[])
      expected.verified = cases.some(
        (c) =>
          c.id === expected.id &&
          c.file === expected.file &&
          c.status === 'failed' &&
          c.assertion === expected.expectedHash,
      )
    return cases.map(({ id, status, cause, hint }) => diagnostic(cause ? { id, status, cause } : { id, status },hint))
  } catch {
    return
  }
}

// Candidate IDs can identify an aggregate, not a selectable workflow node.
// Prefer the graph's Check node, then its concrete author on a fixed team.
export function checkCaller(run:Run,candidate=run.team?.selected){
  const check=run.input.graph?.nodes.find(n=>n.kind==='Check')?.id
  const actor=candidate&&run.team?.roles[candidate]?.id
  const author=run.team?.candidates.find(c=>c.id===candidate)?.authors?.[0]?.id
  return {run:run.id,role:check??actor??author??'single'}
}
export async function checkSlot(
  cwd:string,files:TextFile[],tests:string[],signal:AbortSignal,
  proof?:AssertionProof|AssertionProof[],mode?:'bot-precheck'|'isolated',
  host?:Store,approvedSuite?:string,caller?:{run:string;role:string;admissionMs?:number},
){
  signal.throwIfAborted()
  if(!tests.length)return
  const deadline=caller?.admissionMs?AbortSignal.timeout(caller.admissionMs):undefined
  const waiting=deadline?AbortSignal.any([signal,deadline]):signal
  let release:(()=>void)|undefined
  try{
    if(host)release=await resourcePolicy(host).acquire({kind:'check',run:caller?.run??'',
      role:caller?.role??'check',provider:testRunner(tests[0])??'check',local:false},waiting)
    waiting.throwIfAborted()
    // The queue deadline ends here. Execution uses the approved runner limits.
    return await executeCheck(cwd,files,tests,signal,proof,mode,host,approvedSuite)
  }catch(error){
    if(deadline?.aborted&&error===deadline.reason)throw Error('RESOURCE_QUEUE_TIMEOUT')
    throw error
  }finally{release?.()}
}
async function executeCheck(
  cwd: string,
  files: TextFile[],
  tests: string[],
  signal: AbortSignal,
  proof?: AssertionProof|AssertionProof[],
  mode?: 'bot-precheck' | 'isolated',
  host?: Store,
  approvedSuite?: string,
) {
  signal.throwIfAborted()
  if (!tests.length) return
  const kind = testRunner(tests[0])
  if (!kind || tests.some((p) => testRunner(p) !== kind)) return
  if(files.some(f=>f.path==='daydream.check.json')&&!hasOfflineRunner(tests))throw Error('OFFLINE_CHECK_REQUIRED')
  if (kind !== 'node') {
    if ((mode && !hasOfflineRunner(tests)) || proof || !approvedSuite) throw Error('CHECK_PC_APPROVAL_REQUIRED')
    if (suiteHash(files, tests) !== approvedSuite) throw Error('CHECK_INPUT_CHANGED')
    if (tests.some((p) => /[()[\]{}!+@]/.test(p) || p.startsWith('-'))) return
  }
  const names = new Set<string>()
  for (const f of files) {
    const name = approvedPath(f.path)
    if (name !== f.path || names.has(name.toLowerCase())) throw new Error('UNSAFE_CHECK_INPUT')
    names.add(name.toLowerCase())
  }
  for (const test of tests) {
    const f = files.find((f) => f.path === test)
    if (!f || /[\[\]{}!]/.test(test)) return
    if (/\.\s*only\s*\(|\bonly\s*:\s*true\b/.test(f.content)) return
  }
  if (new Set(tests).size !== tests.length) return
  const marker = randomBytes(32).toString('hex')
  const policy = checkPolicy(tests)
  const project=host?policyForSlot(host,cwd):undefined
  if(project&&tests.some(test=>!project.tests.includes(test)))throw Error('PROJECT_POLICY_MISMATCH')
  const refs=await registeredReferences(project)
  if(refs.length&&files.some(f=>/^daydream-shared(?:\/|$)/i.test(f.path)))throw Error('OUT_OF_SCOPE')
  await checkedDirectory(dirname(cwd))
  await mkdir(cwd)
  cwd = await checkedDirectory(cwd)
  async function put(f: TextFile) {
    const path = join(cwd, f.path)
    await mkdir(dirname(path), { recursive: true })
    await checkedDirectory(dirname(path))
    await writeFile(path, f.content, { flag: 'wx' })
  }
  for (const f of files) await put(f)
  // The patched tree is authoritative. A stale lock or missing source must
  // fail before the first test and cannot silently borrow a previous install.
  await verifyCopy(cwd, files)
  const imageInstall=approvedInstall(kind==='node'?undefined:offlinePlan(kind),files,project)
  if(imageInstall&&(mode==='bot-precheck'||!host))throw Error('DEPENDENCY_PC_APPROVAL_REQUIRED')
  const install = imageInstall?undefined:stagedInstall(files,policy)
  if (install) {
    if(project?.packages==='none')throw Error('PROJECT_PACKAGES_DISABLED')
    if (mode === 'bot-precheck' || !host) throw Error('DEPENDENCY_PC_APPROVAL_REQUIRED')
    signal.throwIfAborted()
    if (checkPolicy(tests) !== policy) throw Error('CHECK_INPUT_CHANGED')
    for (const f of install.files) await put(f)
  }
  for(const f of refs)await put(f)
  const materialized = [...files,...(install?.files??[]),...refs]
  const verify = async (expected = materialized) => {
    signal.throwIfAborted()
    await verifyCopy(cwd, expected)
    if (checkPolicy(tests) !== policy) throw new Error('CHECK_INPUT_CHANGED')
    if(project) {
      const now=policyForSlot(host!,cwd)
      if(!now||now.revision!==project.revision||hashBody(await registeredReferences(now))!==hashBody(refs))
        throw Error('PROJECT_REVISION_CHANGED')
    }
  }
  await verify()
  if (install) {
    const evidence = { policy, ...install.evidence }
    host!.save('dependency-install', hashBody(evidence), evidence)
    cacheInstall(files,policy,install)
  }
  if (kind !== 'node') {
    const sandbox=offlinePlan(kind)
    if(sandbox){
      const report=await newReport(cwd,kind==='pytest'?'junit':'vitest',tests)
      try{
        const exit=await isolatedReport(sandbox,materialized,tests,report.filename,signal,async()=>{
          await verify()
          if(suiteHash(files,tests)!==approvedSuite)throw Error('CHECK_INPUT_CHANGED')
        },mode==='bot-precheck',project)
        if(imageInstall)host!.save('offline-install',imageInstall.approval,{...imageInstall,at:new Date().toISOString()})
        return await report.read(exit)
      }finally{
        await report.retire()
        await verify()
      }
    }
    if (mode) throw Error('OFFLINE_CHECK_REQUIRED')
    const adapter = externalPlan(kind, tests)
    if (!adapter) throw Error(kind === 'pytest' ? 'PYTEST_UNAVAILABLE' : 'VITEST_UNAVAILABLE')
    const report = await newReport(cwd, adapter.format, tests)
    const plan = externalPlan(kind, tests, basename(report.filename))
    if (!plan || plan.format !== adapter.format || hashBody(plan.identities) !== hashBody(adapter.identities))
      throw Error('CHECK_INPUT_CHANGED')
    const config = { path: plan.config, content: plan.content }
    await put(config)
    const result = await runManaged(plan.exe, plan.args, {
      cwd,
      env: externalEnv(cwd),
      signal,
      ...limits,
      beforeStart: async () => {
        await verify([...materialized, config])
        if (suiteHash(files, tests) !== approvedSuite) throw Error('CHECK_INPUT_CHANGED')
      },
    })
    const cases = await report.read(result.code)
    // Only remove files from this invocation after proving the enclosing
    // slot is still ours. Unknown output never becomes reusable evidence.
    await report.retire()
    await verify([...materialized, config])
    await unlink(join(cwd, config.path))
    await verify()
    return cases
  }
  const sandbox=offlineNodePlan()
  const result = sandbox?await isolatedNode(sandbox,materialized,tests,marker,readFileSync(reporter,'utf8'),
    signal,verify,mode==='bot-precheck'):await runManaged(nodeRuntime(), checkArgs(tests), {
    cwd,
    env: checkerEnv(cwd),
    input: marker,
    signal,
    ...limits,
    timeoutMs: mode === 'bot-precheck' ? 60_000 : limits.timeoutMs,
  })
  await verify()
  return readNode(result.stdout, result.code, marker, tests, proof)
}

// A pair can share the physical slot only within a single verified attempt.
// Retire the entire clean base under its GC-known name. An unrecognized or
// modified tree remains untouched and blocks the next preparation.
export function pairedSlot(
  host: Store,
  attemptDir: string,
  tests: string[],
  signal: AbortSignal,
  approved?: string[],
  mode?: 'isolated',
  caller?: {run:string;role:string},
) {
  const cwd = join(attemptDir, 'check-candidate')
  const identity = async () => {
    const info = await lstat(cwd, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error('UNSAFE_CHECK_SLOT')
    return [info.dev, info.ino, info.birthtimeNs].join('/')
  }
  let expected: { files: TextFile[]; identity: string } | undefined
  let used = 0
  return async (files: TextFile[]) => {
    signal.throwIfAborted()
    const index = used++
    if (index > 1 || (index === 1 && !expected)) throw Error('UNSAFE_CHECK_SLOT')
    if (expected) {
      await verifyCopy(cwd, expected.files)
      if ((await identity()) !== expected.identity) throw Error('UNSAFE_CHECK_SLOT')
      signal.throwIfAborted()
      await rename(cwd, join(attemptDir, 'check-base'))
      expected = undefined
    }
    const cases = await checkSlot(cwd, files, tests, signal, undefined, mode, host, approved?.[index],caller)
    if (!index && cases) {
      const staged = installationMode(files)?[]:selectedInstall(files)?.files ?? []
      const refs=await registeredReferences(policyForSlot(host,cwd))
      expected = { files: structuredClone([...files, ...staged,...refs]), identity: await identity() }
    }
    return cases
  }
}

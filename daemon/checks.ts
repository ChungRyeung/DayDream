import { randomBytes } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, writeFile, rename, lstat } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clean, looksSecret, type Case, type Check } from '../shared/contracts.ts'
import { sha, hashBody } from '../shared/local.ts'
import { approvedPath, checkedDirectory, verifyCopy, type TextFile } from './workspace.ts'
import { runManaged } from './runner.ts'
import { installPolicy, selectedInstall } from './dependencies.ts'
import type { Store } from './store.ts'

const reporter = new URL('../tools/check-reporter.mjs', import.meta.url)
const helper = new URL('../tools/ac-jobwrap.cs', import.meta.url)
const limits = { timeoutMs: 20_000, maxBytes: 1024 * 1024 }
const checkerEnv = (cwd: string) => ({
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

export function checkPolicy(tests: string[]) {
  const exe = statSync(process.execPath, { bigint: true })
  return hashBody({
    format: 'ac-node-test/3',
    installer: installPolicy,
    runtime: [process.version, process.execPath, process.platform, process.arch],
    file: [exe.dev, exe.ino, exe.size, exe.mtimeNs, exe.ctimeNs].map(String),
    reporter: sha(readFileSync(reporter)),
    helper: sha(readFileSync(helper)),
    limits,
    command: checkArgs(tests),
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
  proof?: AssertionProof,
): Case[] | undefined {
  if (![0, 1].includes(code)) return
  const reports = stdout.split(/\r?\n/).filter((line) => line.startsWith(marker + ' '))
  if (reports.length !== 1) return
  try {
    const { cases, counts, success } = JSON.parse(reports[0].slice(marker.length + 1)) as {
      cases: (Case & { file: string; assertion?: string })[]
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
    if (proof)
      proof.verified = cases.some(
        (c) =>
          c.id === proof.id &&
          c.file === proof.file &&
          c.status === 'failed' &&
          c.assertion === proof.expectedHash,
      )
    return cases.map(({ id, status, cause }) => (cause ? { id, status, cause } : { id, status }))
  } catch {
    return
  }
}

export async function checkSlot(
  cwd: string,
  files: TextFile[],
  tests: string[],
  signal: AbortSignal,
  proof?: AssertionProof,
  mode?: 'bot-precheck',
  host?: Store,
) {
  signal.throwIfAborted()
  if (!tests.length) return
  const names = new Set<string>()
  for (const f of files) {
    const name = approvedPath(f.path)
    if (name !== f.path || names.has(name.toLowerCase())) throw new Error('UNSAFE_CHECK_INPUT')
    names.add(name.toLowerCase())
  }
  for (const test of tests) {
    const f = files.find((f) => f.path === test)
    if (!f || !/\.(?:test|spec)\.[cm]?[jt]s$/i.test(test) || /[\[\]{}!]/.test(test)) return
    if (/\.\s*only\s*\(|\bonly\s*:\s*true\b/.test(f.content)) return
  }
  if (new Set(tests).size !== tests.length) return
  const marker = randomBytes(32).toString('hex')
  const policy = checkPolicy(tests)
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
  const install = selectedInstall(files)
  if (install) {
    if (mode === 'bot-precheck' || !host) throw Error('DEPENDENCY_PC_APPROVAL_REQUIRED')
    signal.throwIfAborted()
    if (checkPolicy(tests) !== policy) throw Error('CHECK_INPUT_CHANGED')
    for (const f of install.files) await put(f)
  }
  const materialized = install ? [...files, ...install.files] : files
  const verify = async () => {
    signal.throwIfAborted()
    await verifyCopy(cwd, materialized)
    if (checkPolicy(tests) !== policy) throw new Error('CHECK_INPUT_CHANGED')
  }
  await verify()
  if (install) {
    const evidence = { policy, ...install.evidence }
    host!.save('dependency-install', hashBody(evidence), evidence)
  }
  const result = await runManaged(process.execPath, checkArgs(tests), {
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
export function pairedSlot(host: Store, attemptDir: string, tests: string[], signal: AbortSignal) {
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
    const cases = await checkSlot(cwd, files, tests, signal, undefined, undefined, host)
    if (!index && cases) {
      const staged = selectedInstall(files)?.files ?? []
      expected = { files: structuredClone([...files, ...staged]), identity: await identity() }
    }
    return cases
  }
}

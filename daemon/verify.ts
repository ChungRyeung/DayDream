import { randomUUID } from 'node:crypto'
import { lstat, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SaxesParser } from 'saxes'
import type { Case, Check } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import { checkPolicy, compareChecks, validCases } from './checks.ts'
import { checkedDirectory, type TextFile } from './workspace.ts'
import { diagnostic } from './tool-output.ts'

// Only files explicitly staged into a private slot are readable by the
// checker. Hash the whole slot, including every selected dependency/config.
export function suiteHash(files: TextFile[], tests: string[]): string {
  const entries = files.map((f) => [f.path, sha(f.content)])
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return hashBody({ policy: checkPolicy(tests), files: entries })
}

// An empty node:test callback still produces a green test with the same ID.
// Detect literal no-ops without evaluating code or guessing whether a changed
// expectation is correct. Other edited assertions still require PC review.
function literalCallbacks(content: string) {
  const result = new Map<string, { empty: boolean; asserted: boolean }>()
  const words =
    content
      .match(
        /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`|[a-zA-Z_$]\w*|=>|[^\s]/g,
      )
      ?.filter((w) => !w.startsWith('//') && !w.startsWith('/*')) ?? []
  for (let i = 0; i < words.length; i++) {
    if (
      !['test', 'it'].includes(words[i]) ||
      words[i + 1] !== '(' ||
      !/^['"`]/.test(words[i + 2]) ||
      words[i + 3] !== ','
    )
      continue
    const name = words[i + 2].slice(1, -1)
    let depth = 1,
      j = i + 4
    // Limit scanning to flat, literal node:test signatures. Ambiguous code
    // continues through the regular human diff and runtime ID checks.
    for (; j < words.length && j < i + 4096; j++) {
      if (words[j] === '(') depth++
      else if (words[j] === ')' && !--depth) break
    }
    if (depth !== 0) continue
    const fn = words.slice(i + 4, j).join('')
    const empty =
      /^(?:async)?(?:(?:\([\w,$]*\)|[\w$]+)=>|function\([\w,$]*\))(?:\{;*\}|\{return(?:undefined)?;?\}|undefined|void0)$/.test(
        fn,
      )
    const asserted =
      /(?:assert(?:\.[a-zA-Z]+)?|expect|strictEqual|deepStrictEqual|throws|rejects|fail)\(/.test(fn)
    result.set(name, { empty, asserted })
    i = j
  }
  return result
}
export function erasedAssertion(before: TextFile[], after: TextFile[], tests: string[]) {
  for (const path of tests) {
    const base = before.find((f) => f.path === path)?.content
    const candidate = after.find((f) => f.path === path)?.content
    if (base === undefined || candidate === undefined || base === candidate) continue
    const next = literalCallbacks(candidate)
    for (const [name, prior] of literalCallbacks(base)) {
      if (prior.asserted && next.get(name)?.empty) return true
    }
  }
  return false
}

export function assessment(
  check: Check,
  targets: string[],
): { eligible: boolean; existing: string[]; reason?: string } {
  const block = (reason: string) => ({ eligible: false, existing: [], reason })
  if (check.status === 'unverified') return block(check.reason ?? 'INCOMPLETE_REPORT')
  // Do not trust a persisted aggregate alone. Re-evaluate all individual
  // IDs and causes before reusing evidence for a different comparison.
  const result = compareChecks(check.base, check.candidate)
  if (result.status === 'unverified') return block(result.reason ?? 'INCOMPLETE_REPORT')
  if (result.status !== check.status || result.reason !== check.reason)
    return block('CHECK_EVIDENCE_MISMATCH')
  const after = new Map(result.candidate!.map((c) => [c.id, c]))
  for (const target of targets) {
    if (!after.has(target)) return block('TARGET_MISSING')
    if (after.get(target)?.status !== 'passed') return block('TARGET_NOT_PASSED')
  }
  if (result.status === 'passed') return { eligible: true, existing: [] }
  if (result.reason !== 'REMAINING_FAILURE') return block(result.reason ?? 'CHECK_FAILED')
  if (!targets.length) return block('TARGET_REQUIRED')
  const existing = result
    .candidate!.filter((c) => c.status === 'failed')
    .map((c) => c.id)
    .sort()
  return { eligible: true, existing }
}

// Adapters for fixed, approved checkers. An arbitrary path supplied by a
// user, project or model cannot stand in for evidence from the current slot.
type Format = 'junit' | 'pytest' | 'vitest'

function requireReport(ok: unknown): asserts ok {
  if (!ok) throw new Error('INVALID_REPORT')
}
function requiredString(value: unknown): string {
  requireReport(typeof value === 'string' && value.trim().length > 0)
  return value
}
function totals(records: Case[]) {
  let passed = 0,
    failed = 0,
    skipped = 0
  for (const c of records) {
    if (c.status === 'passed') passed++
    else if (c.status === 'failed') failed++
    else skipped++
  }
  return { passed, failed, skipped, tests: records.length }
}
function readPytest(body: string, exit: number, seen: Set<string>): Case[] {
  const report = JSON.parse(body)
  const counts = report.summary
  requireReport(
    report.exitcode === exit &&
      Array.isArray(report.tests) &&
      counts &&
      !counts.error &&
      !counts.deselected &&
      (!report.collectors || report.collectors.every((c: { outcome: string }) => c.outcome === 'passed')),
  )
  const rows: Case[] = []
  for (const t of report.tests) {
    const id = requiredString(t.nodeid)
    seen.add(id.split('::')[0].replaceAll('\\', '/'))
    requireReport(t.setup?.outcome !== 'failed' && t.teardown?.outcome !== 'failed')
    if (['skipped', 'xfailed', 'xpassed'].includes(t.outcome)) rows.push({ id, status: 'skipped' })
    else if (t.outcome === 'passed') {
      requireReport(t.call?.outcome === 'passed')
      rows.push({ id, status: 'passed' })
    } else {
      requireReport(t.outcome === 'failed' && t.call?.outcome === 'failed')
      const crash = t.call.crash
      requireReport(crash && Number.isInteger(crash.lineno))
      rows.push({
        id,
        status: 'failed',
        cause: hashBody([
          'call',
          requiredString(crash.path),
          crash.lineno,
          requiredString(crash.message),
          t.call.longrepr,
        ]),
      })
      diagnostic(rows.at(-1)!,{category:crash.message,path:crash.path,line:crash.lineno})
    }
  }
  const n = totals(rows)
  requireReport(
    counts.total === n.tests &&
      (counts.collected ?? n.tests) === n.tests &&
      (counts.passed ?? 0) === n.passed &&
      (counts.failed ?? 0) === n.failed &&
      (counts.skipped ?? 0) + (counts.xfailed ?? 0) + (counts.xpassed ?? 0) === n.skipped,
  )
  return rows
}
function readVitest(body: string, exit: number, seen: Set<string>): Case[] {
  const r = JSON.parse(body)
  requireReport(Array.isArray(r.testResults) && r.success === (exit === 0) && !r.wasInterrupted)
  const rows: Case[] = []
  for (const file of r.testResults) {
    const name = requiredString(file.name)
      .replaceAll('\\', '/')
      .replace(/^<slot>\//, '')
    requireReport(!seen.has(name))
    seen.add(name)
    requireReport(Array.isArray(file.assertionResults) && file.assertionResults.length)
    let failed = false
    for (const a of file.assertionResults) {
      const id = name + ' :: ' + requiredString(a.fullName)
      if (['skipped', 'pending', 'todo', 'disabled'].includes(a.status)) rows.push({ id, status: 'skipped' })
      else if (a.status === 'passed') rows.push({ id, status: 'passed' })
      else {
        requireReport(a.status === 'failed' && Array.isArray(a.failureMessages) && a.failureMessages.length)
        rows.push({
          id,
          status: 'failed',
          cause: hashBody([a.location, a.failureMessages.map(requiredString)]),
          ...(a.failureMessages.length === 1 && /AssertionError:\s*DAYDREAM_EQUALITY_FAILED\b/.test(a.failureMessages[0])
            ? {equalityFailure:true as const} : {}),
        })
        diagnostic(rows.at(-1)!,{category:a.failureMessages[0],path:name,line:a.location?.line})
        failed = true
      }
    }
    requireReport(file.status === (failed ? 'failed' : 'passed'))
  }
  const n = totals(rows)
  requireReport(
    r.numTotalTests === n.tests &&
      r.numPassedTests === n.passed &&
      r.numFailedTests === n.failed &&
      (r.numPendingTests ?? 0) + (r.numTodoTests ?? 0) === n.skipped,
  )
  return rows
}
function readJunit(body: string, seen: Set<string>): Case[] {
  const parser = new SaxesParser()
  const rows: Case[] = []
  const hierarchy: string[] = []
  const suites: { first: number; name: string }[] = []
  let current: Case | undefined
  let source:{path?:string;line?:number}|undefined
  let detail: string | undefined
  const text = (value: string) => {
    if (detail !== undefined) detail += value
  }
  parser.on('doctype', () => {
    throw new Error('INVALID_REPORT')
  })
  parser.on('text', text)
  parser.on('cdata', text)
  parser.on('opentag', ({ name, attributes: a }) => {
    const parent = hierarchy.at(-1)
    requireReport(hierarchy.length < 32)
    if (name === 'testsuites' || name === 'testsuite') {
      requireReport(!parent || (name === 'testsuite' && (parent === 'testsuites' || parent === 'testsuite')))
      suites.push({ first: rows.length, name: a.name ?? '' })
    } else if (name === 'testcase') {
      requireReport(parent === 'testsuite' && !current)
      if (a.file) seen.add(a.file.replaceAll('\\', '/'))
      source={path:a.file,line:a.line&&/^\d+$/.test(a.line)?Number(a.line)+1:undefined}
      const scope =
        a.classname ||
        suites
          .map((s) => s.name)
          .filter(Boolean)
          .join(' > ')
      current = { id: (scope ? scope + ' :: ' : '') + requiredString(a.name), status: 'passed' }
    } else if (name === 'failure' || name === 'skipped') {
      requireReport(parent === 'testcase' && current?.status === 'passed')
      current.status = name === 'failure' ? 'failed' : 'skipped'
      if (name === 'failure') {
        detail = [a.type ?? '', a.message ?? '', ''].join('\n')
        diagnostic(current,{category:a.type??a.message,...source})
        if (/^(?:AssertionError:\s*)?DAYDREAM_EQUALITY_FAILED\b/.test(a.message ?? ''))
          current.equalityFailure = true
      }
    } else if (name === 'properties' || name === 'system-out' || name === 'system-err') {
      requireReport(parent === 'testsuite' || parent === 'testcase')
    } else requireReport(name === 'property' && parent === 'properties')
    hierarchy.push(name)
  })
  parser.on('closetag', ({ name, attributes: a }) => {
    hierarchy.pop()
    if (name === 'failure') {
      requireReport(current)
      current.cause = sha(requiredString(detail))
      detail = undefined
    }
    if (name === 'testcase') {
      requireReport(current)
      rows.push(current)
      current = undefined
    }
    if (name === 'testsuite' || name === 'testsuites') {
      const suite = suites.pop()!
      const n = totals(rows.slice(suite.first))
      for (const [key, value] of Object.entries({
        tests: n.tests,
        failures: n.failed,
        errors: 0,
        skipped: n.skipped,
        disabled: 0,
      }))
        requireReport(a[key] === undefined || a[key] === String(value))
    }
  })
  parser.write(body).close()
  return rows
}

export async function newReport(dir: string, format: Format, expected?: string[]) {
  const root = await checkedDirectory(dir)
  const parent = await lstat(root, { bigint: true })
  const filename = join(root, 'ac-' + randomUUID() + (format === 'junit' ? '.xml' : '.json'))
  const created = Date.now()
  let spent = false
  const sameRoot = async () => {
    requireReport((await checkedDirectory(root)) === root)
    const current = await lstat(root, { bigint: true })
    requireReport(parent.dev === current.dev && parent.ino === current.ino)
  }
  return {
    filename,
    async retire() {
      await sameRoot()
      try {
        const entry = await lstat(filename)
        requireReport(entry.isFile() && entry.nlink === 1)
        await unlink(filename)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    },
    async read(exit: number): Promise<Case[] | undefined> {
      if (spent) return
      spent = true
      try {
        if (![0, 1].includes(exit)) return
        await sameRoot()
        const stat = await lstat(filename, { bigint: true })
        if (
          !stat.isFile() ||
          stat.nlink !== 1n ||
          !stat.size ||
          stat.size > 2n * 1024n * 1024n ||
          Number(stat.birthtimeMs) < created - 2 ||
          Number(stat.mtimeMs) < created - 2
        )
          return
        const handle = await open(filename, 'r')
        let data: Buffer
        try {
          data = Buffer.alloc(Number(stat.size) + 1)
          const { bytesRead } = await handle.read(data)
          const final = await handle.stat({ bigint: true })
          if (
            BigInt(bytesRead) !== stat.size ||
            stat.dev !== final.dev ||
            stat.ino !== final.ino ||
            stat.mtimeNs !== final.mtimeNs ||
            stat.ctimeNs !== final.ctimeNs
          )
            return
        } finally {
          await handle.close()
        }
        let body = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, -1))
        for (const path of [root, root.replaceAll('\\', '/'), pathToFileURL(root).href])
          body = body.replaceAll(format === 'junit' ? path : JSON.stringify(path).slice(1, -1), '<slot>')
        const seen = new Set<string>()
        const rows =
          format === 'junit'
            ? readJunit(body, seen)
            : format === 'pytest'
              ? readPytest(body, exit, seen)
              : readVitest(body, exit, seen)
        if (expected && (seen.size !== expected.length || expected.some((p) => !seen.has(p)))) return
        if (!validCases(rows) || exit !== Number(rows.some((c) => c.status === 'failed'))) return
        return rows
      } catch {
        return
      }
    },
  }
}

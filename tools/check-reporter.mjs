// Trusted node:test reporter loaded before the user's tests. The fresh stdin
// marker distinguishes this invocation from console logs or an old report.
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'

const marker = readFileSync(0, 'utf8')
const root = process.cwd()
const rootUrl = pathToFileURL(root).href
const normalized = (value) =>
  String(value ?? '')
    .replaceAll(rootUrl, '<slot>')
    .replaceAll(root, '<slot>')

function causeOf(error, data) {
  const err = error.cause
  // No message, assertion value, stack trace or project source leaves the
  // reporter. Slot paths vary across checks and must not change a failure ID.
  const details = inspect([err?.actual, err?.expected], {
    depth: 16,
    maxArrayLength: 1024,
    maxStringLength: 65536,
    sorted: true,
    customInspect: false,
  })
  const frames = normalized(err?.stack)
    .split('\n')
    .filter((frame) => frame.includes('<slot>'))
  const evidence = [
    data.line,
    data.column,
    error.failureType,
    err?.name,
    err?.code,
    err?.operator,
    normalized(err?.message ?? err),
    normalized(details),
    frames,
  ]
  return createHash('sha256').update(JSON.stringify(evidence)).digest('hex')
}

export default async function* report(source) {
  const events = new Map()
  let summary
  let invalid = !/^[0-9a-f]{64}$/.test(marker)
  for await (const { type, data } of source) {
    if (type === 'test:summary') {
      if (summary) invalid = true
      summary = data
    }
    if (type !== 'test:complete') continue
    if (events.has(data.testId) || !data.file || !data.name || events.size >= 8192) {
      invalid = true
      continue
    }
    events.set(data.testId, data)
  }
  if (invalid || !summary) return
  const cases = []
  let suites = 0
  for (const event of events.values()) {
    const { details, file, skip, todo } = event
    if (details.type === 'suite') {
      if (skip || todo || (!details.passed && details.error?.failureType !== 'subtestsFailed')) return
      suites++
      continue
    }
    if (details.type !== 'test' || !Number.isInteger(event.nesting) || event.nesting > 128) return
    let id = event.name
    let current = event
    for (let depth = event.nesting; depth > 0; depth--) {
      const parent = events.get(current.parentId)
      if (!parent || parent.nesting !== depth - 1) return
      id = parent.name + ' > ' + id
      current = parent
    }
    const status = skip || todo ? 'skipped' : details.passed ? 'passed' : 'failed'
    let cause
    if (status === 'failed') {
      // Syntax, load, hook, timeout, collection and permission errors never
      // count as a reproducible assertion failure that can be waived.
      if (!['testCodeFailure', 'subtestsFailed'].includes(details.error?.failureType)) return
      if (
        [
          'ERR_ACCESS_DENIED',
          'ERR_MODULE_NOT_FOUND',
          'MODULE_NOT_FOUND',
          'ERR_UNKNOWN_FILE_EXTENSION',
        ].includes(details.error.cause?.code)
      )
        return
      if (details.error.cause?.name === 'SyntaxError') return
      cause = causeOf(details.error, event)
    }
    const err = details.error?.cause
    // Identify a real failed equality assertion without exporting its values.
    const assertion =
      status === 'failed' &&
      err?.code === 'ERR_ASSERTION' &&
      ['strictEqual', 'equal'].includes(err.operator) &&
      ['string', 'number', 'boolean', 'object'].includes(typeof err.expected) &&
      (err.expected === null || typeof err.expected !== 'object')
        ? createHash('sha256').update(JSON.stringify(err.expected)).digest('hex')
        : undefined
    cases.push({ id, file: relative(root, file).replaceAll('\\', '/'), status, cause, assertion })
  }
  if (suites !== summary.counts.suites || cases.length !== summary.counts.tests) return
  yield '\n' +
    marker +
    ' ' +
    JSON.stringify({ cases, success: summary.success, counts: summary.counts }) +
    '\n'
}

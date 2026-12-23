import type { Config } from '../web/graph.js'
import type { Check, Case } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import { checkSlot, compareChecks } from './checks.ts'
import type { TextFile } from './workspace.ts'
import { suiteHash } from './verify.ts'
import type { Store } from './store.ts'

// The accepted proof is deliberately small: one appended top-level node:test
// with one equality assertion. Never interpret an expression in the daemon.
const compact = (s: string) =>
  s.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\s+/g, (m) => (m.trim() ? m : ''))
function addedTest(base: TextFile[], files: TextFile[], tests: string[], config: Config) {
  const changed = files.filter(
    (f) => tests.includes(f.path) && base.find((b) => b.path === f.path)?.content !== f.content,
  )
  if (changed.length !== 1) return
  const f = changed[0],
    before = base.find((b) => b.path === f.path)?.content
  if (before === undefined || !f.content.startsWith(before)) return
  const match = f.content
    .slice(before.length)
    .trim()
    .match(
      /^test\s*\(\s*(['"])([^'"\\\r\n]+)\1\s*,\s*\(\s*\)\s*=>\s*(?:\{\s*([^{};]+);?\s*\}|([^{};]+?))\s*\)\s*;?$/,
    )
  if (!match || match[2] !== config.testId || compact(match[3] ?? match[4]) !== compact(config.assertion!))
    return
  return f.path
}
export async function redGreen(
  base: TextFile[],
  files: TextFile[],
  tests: string[],
  config: Config,
  signal: AbortSignal,
  folder: () => string,
  host?: Store,
): Promise<Check> {
  const steps: NonNullable<Check['redGreen']> = []
  const mark = (step: string, tree: TextFile[], cases: Case[] | undefined, reason?: string) => {
    steps.push({
      step,
      status: reason ? 'failed' : 'passed',
      reason,
      hash: hashBody([suiteHash(tree, tests), cases, config.testId, config.assertion, config.expected]),
    })
  }
  const baseline = await checkSlot(folder(), base, tests, signal, undefined, undefined, host)
  const target = config.testId!
  const stop = (reason: string, candidate?: Case[]): Check => ({
    status: 'unverified',
    reason,
    base: baseline,
    candidate,
    redGreen: steps,
  })
  const bad = !baseline?.length
    ? 'BASE_UNVERIFIED'
    : baseline.some((c) => c.id === target)
      ? 'TEST_ID_EXISTS'
      : undefined
  mark('base', base, baseline, bad)
  if (bad || !baseline) return stop(bad ?? 'BASE_UNVERIFIED')
  const file = addedTest(base, files, tests, config)
  const red = base.map((b) => (tests.includes(b.path) ? files.find((f) => f.path === b.path)! : b))
  if (!file) {
    mark('red', red, undefined, 'ASSERTION_CHANGED')
    return stop('ASSERTION_CHANGED')
  }
  const proof = {
    id: target,
    file,
    expectedHash: sha(JSON.stringify(JSON.parse(config.expected!))),
    verified: false,
  }
  const failed = await checkSlot(folder(), red, tests, signal, proof, undefined, host)
  const reproduced =
    proof.verified &&
    failed?.length === baseline.length + 1 &&
    baseline.every((b) => failed.some((c) => c.id === b.id && c.cause === b.cause && c.status === b.status))
  mark('red', red, failed, reproduced ? undefined : 'RED_NOT_REPRODUCED')
  if (!reproduced) return stop('RED_NOT_REPRODUCED', failed)
  const green = await checkSlot(folder(), files, [file], signal, undefined, undefined, host)
  const passed = green?.some((c) => c.id === target && c.status === 'passed')
  mark('green', files, green, passed ? undefined : 'GREEN_NOT_PROVEN')
  if (!passed) return stop('GREEN_NOT_PROVEN', green)
  const after = await checkSlot(folder(), files, tests, signal, undefined, undefined, host)
  const report = compareChecks(baseline, after)
  const reason = after?.some((c) => c.id === target && c.status === 'passed')
    ? report.reason
    : 'TARGET_NOT_PASSED'
  mark('regression', files, after, reason)
  return reason ? stop(reason, after) : { ...report, redGreen: steps }
}

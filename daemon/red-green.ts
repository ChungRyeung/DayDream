import { proofBlock, testRunner, type Config } from '../web/graph.js'
import type { Check, Case } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import { checkSlot, compareChecks } from './checks.ts'
import type { TextFile } from './workspace.ts'
import { suiteHash } from './verify.ts'
import type { Store } from './store.ts'

export function targetCase(row:Case, target:string, tests:string[]) {
  if (testRunner(tests[0]) === 'node') return row.id === target
  return tests.some(path => {
    const scope = testRunner(path) === 'pytest' ? path.replace(/\.py$/,'').replaceAll('/','.') : path
    return row.id === scope + ' :: ' + target
  })
}

// Preserve relaxed formatting for a single legacy Node equality. New files
// and multi-case append blocks must match the complete approved source.
const compact = (s: string) =>
  s.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\s+/g, (m) => (m.trim() ? m : ''))
function addedTest(base: TextFile[], files: TextFile[], tests: string[], claims:Config[]) {
  const config=claims[0]
  const changed = files.filter(
    (f) => tests.includes(f.path) && base.find((b) => b.path === f.path)?.content !== f.content,
  )
  if (changed.length !== 1) return
  const f = changed[0],
    before = base.find((b) => b.path === f.path)?.content
  if (before === undefined) {
    if(!config.newTest || tests.length!==1)return
    const snippet=proofBlock(f.path,claims)
    if(snippet&&f.content.replaceAll('\r\n','\n').trim()===snippet)return f.path
    return
  }
  if (config.newTest || !f.content.startsWith(before)) return
  if (claims.length>1 || testRunner(f.path) !== 'node' || config.assertion?.trim().startsWith('assert.deepStrictEqual(')) {
    const snippet=proofBlock(f.path,claims)
    const delta=f.content.slice(before.length).replaceAll('\r\n','\n')
    if (!snippet || (!before.endsWith('\n') && !delta.startsWith('\n')) ||
      delta.replace(/^\n+/,'').trimEnd() !== snippet) return
    return f.path
  }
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
  claims: Config[] = [config],
  live?: Pick<import('./live-control.ts').LiveControl,'work'>,
  caller?: {run:string;role:string},
): Promise<Check> {
  const steps: NonNullable<Check['redGreen']> = []
  const baselineTests=tests.filter(path=>base.some(f=>f.path===path))
  const mark = (step: string, tree: TextFile[], cases: Case[] | undefined, reason?: string) => {
    steps.push({
      step,
      status: reason ? 'failed' : 'passed',
      reason,
      hash: hashBody([suiteHash(tree, step==='base'?baselineTests:tests), cases, claims]),
    })
  }
  const external=testRunner(tests[0])!=='node'
  const guarded = (start:()=>ReturnType<typeof checkSlot>) =>
    live ? live.work('check.redGreen.'+steps.length, signal, start) : start()
  const execute = (tree:TextFile[], names:string[]) => guarded(() =>
    checkSlot(folder(),tree,names,signal,undefined,external?'isolated':undefined,host,
      external?suiteHash(tree,names):undefined,caller))
  const baseline = await execute(base,baselineTests)
  const stop = (reason: string, candidate?: Case[]): Check => ({
    status: 'unverified',
    reason,
    base: baseline,
    candidate,
    redGreen: steps,
  })
  const bad = !baseline?.length
    ? 'BASE_UNVERIFIED'
    : baseline.some((c) => claims.some(p=>targetCase(c,p.testId!,tests)))
      ? 'TEST_ID_EXISTS'
      : undefined
  mark('base', base, baseline, bad)
  if (bad || !baseline) return stop(bad ?? 'BASE_UNVERIFIED')
  const changed=files.filter(f=>tests.includes(f.path)&&base.find(b=>b.path===f.path)?.content!==f.content)
  const groups=new Map<string,Config[]>()
  for(const claim of claims){
    const path=claim.paths?.[0]??''
    groups.set(path,[...(groups.get(path)??[]),claim])
  }
  const targets=[...groups.values()].map(group=>{
    const paths=group[0].paths
    const file=addedTest(base,files,paths?.length?paths:tests,group)
    return {file,proofs:group.map(p=>({
      file:file!,id:p.testId!,expectedHash:sha(JSON.stringify(JSON.parse(p.expected!))),verified:false,
    }))}
  })
  const cases=targets.flatMap(t=>t.proofs)
  const red = [
    ...base.map((b) => (tests.includes(b.path) ? files.find((f) => f.path === b.path)??b : b)),
    ...changed.filter(f=>!baselineTests.includes(f.path)),
  ]
  if (!targets.length || changed.length!==targets.length || targets.some(t=>!t.file) ||
      new Set(cases.map(c=>c.id)).size!==cases.length ||
      tests.some(path=>!baselineTests.includes(path)&&!targets.some(t=>t.file===path)) ||
      new Set(targets.map(t=>t.file)).size!==targets.length) {
    mark('red', red, undefined, 'ASSERTION_CHANGED')
    return stop('ASSERTION_CHANGED')
  }
  let evidence:Case[]|undefined
  for(const target of targets){
    const failed = external ? await execute(red,tests) :
      await guarded(()=>checkSlot(folder(),red,tests,signal,target.proofs,undefined,host,undefined,caller))
    if (external) for(const proof of target.proofs)proof.verified = !!failed?.some(c =>
      targetCase(c,proof.id,[proof.file]) && c.status==='failed' && c.equalityFailure)
    if(!target.proofs.every(p=>p.verified) || failed?.length!==baseline.length+cases.length ||
      !baseline.every(b=>failed.some(c=>c.id===b.id&&c.cause===b.cause&&c.status===b.status)) ||
      !cases.every(t=>failed.some(c=>targetCase(c,t.id,[t.file])&&c.status==='failed')) ||
      (evidence && hashBody(evidence)!==hashBody(failed))){
      mark('red',red,failed,'RED_NOT_REPRODUCED')
      return stop('RED_NOT_REPRODUCED',failed)
    }
    evidence=failed
  }
  mark('red',red,evidence)
  const green = await execute(files,targets.map(t=>t.file!))
  const passed = cases.every(t=>green?.some(c=>targetCase(c,t.id,[t.file])&&c.status==='passed'))
  mark('green', files, green, passed ? undefined : 'GREEN_NOT_PROVEN')
  if (!passed) return stop('GREEN_NOT_PROVEN', green)
  const after = await execute(files,tests)
  const report = compareChecks(baseline, after)
  const reason = cases.every(t=>after?.some(c=>targetCase(c,t.id,[t.file])&&c.status==='passed'))
    ? report.reason
    : 'TARGET_NOT_PASSED'
  mark('regression', files, after, reason)
  return reason ? stop(reason, after) : { ...report, redGreen: steps }
}

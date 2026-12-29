import {nodeRuntime} from './rust-host.ts'
import {guardOrigin} from './origin.ts'
import { recordToolOutput } from './tool-output.ts'
import { attemptRoot } from './attempt-space.ts'
import { validateCanvasDecision } from './flow-guard.ts'
import { lifecyclePin } from './lifecycle.ts'
import { assertProjectAttempt } from './project-policy.ts'
import { requiresLocalInference } from './provider-policy.ts'
import { assertProjectEnvironment } from './checks.ts'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { hashBody, sha } from '../shared/local.ts'
import {
  looksSecret,
  Problem,
  version,
  type Run,
  type Check,
  type Review,
  type RunInput,
} from '../shared/contracts.ts'
import { readDisk, preflight, type DiskFile } from './effects.ts'
import { repositoryIdentity, mergeTrees } from './merge.ts'
import { assessment, suiteHash, erasedAssertion } from './verify.ts'
import { checkCaller, checkSlot, compareChecks, checkPolicy, requireCheckBoundary } from './checks.ts'
import { approvedPath, changedPaths, type TextFile } from './workspace.ts'
import { lockSelected } from './dependencies.ts'
import { testRunner, workspaceTests } from '../web/graph.js'
import type { Store } from './store.ts'

export type Trees = { base: TextFile[]; candidate: TextFile[]; baseHash: string; candidateHash: string }
export type Prepared = {
  review: Review
  patch: string
  ours: DiskFile[]
  final: TextFile[]
  repository: string
  root: string
  tests: string[]
  targets: string[]
}
export const strings = (files: DiskFile[]): TextFile[] =>
  files.flatMap(({ path, content }) => (content === null ? [] : [{ path, content }]))
export const pathsFor = (i: RunInput) =>
  [
    ...new Set(
      [...i.files, ...i.tests, ...(i.create ?? []), ...(i.moves ?? []).map((m) => m.to)].map((p) =>
        p.replaceAll('\\', '/'),
      ),
    ),
  ].sort()
// Both review and Undo operate on the same slash-normalized file paths.
export function checkedMoves(input: RunInput, changed: string[]) {
  return (input.moves ?? []).map((move) => {
    const from = approvedPath(move.from)
    const to = approvedPath(move.to)
    if (changed.includes(from) !== changed.includes(to)) throw new Problem(409, 'MOVE_CONFLICT')
    return { from, to }
  })
}
export const sensitivePath = (p: string) =>
  /(^|\/)(?:daydream\.check\.json|requirements(?:[_.-][^/]*)?\.txt|constraints(?:[_.-][^/]*)?\.txt|Pipfile|\.python-version|pnpm-workspace\.ya?ml|Cargo\.toml|go\.mod|go\.sum|deno\.jsonc?|setup\.py|MANIFEST\.in|\.yarnrc\.yml)$/i.test(p) ||
  testRunner(p) === 'pytest' ||
  /(^|\/)(conftest\.py|pytest\.ini|pyproject\.toml|tox\.ini|setup\.cfg)$/i.test(p) ||
  /(^|\/)(tests?|__tests__|__snapshots__|fixtures?|__fixtures__|scripts?)\//i.test(p) ||
  /(^|\/)(?:.*\.snap|(?:tsconfig|jsconfig)(?:\.[^.]+)?\.json|(?:test|setup|install|postinstall|preinstall|prepare|jest\.setup)\.[cm]?[jt]s|\.mocharc(?:\..*)?|\.yarnrc(?:\..*)?|\.nvmrc|\.node-version)$/i.test(
    p,
  ) ||
  /(^|\/)(package(?:-lock)?\.json|.*(?:\.test|\.spec)\.[cm]?[jt]s|.*lock.*|.*\.config\.[cm]?[jt]s|\.gitattributes|\.gitmodules|\.npmrc|.*\.cmd|.*\.ps1|.*\.bat)$/i.test(
    p,
  )
export const policy = () =>
  hashBody([version, nodeRuntime(), process.version, checkPolicy([]), 'pc-node-test-v2', ...lifecyclePin()])
export const sameDisk = (a: DiskFile, b: DiskFile) =>
  a.path === b.path && a.identity === b.identity && a.content === b.content
export async function inspectDisk(root: string, paths: string[]) {
  const files: DiskFile[] = []
  for (const path of paths) {
    const f = await readDisk(root, path)
    if (
      f.content !== null &&
      (looksSecret(f.content) ||
        /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(f.content))
    )
      throw new Problem(409, 'UNSAFE_LOCAL_INPUT')
    files.push(f)
  }
  return files
}
export async function checkDisk(root: string, expected: DiskFile[], repository: string) {
  const paths = expected.map((f) => f.path)
  if ((await repositoryIdentity(root, paths)) !== repository) throw new Problem(409, 'REPOSITORY_CHANGED')
  const now = await inspectDisk(root, paths)
  if (expected.some((f, i) => !sameDisk(f, now[i]))) throw new Problem(409, 'STALE_INPUT')
  // Native metadata is present only for the write set. Existing receipts
  // created by older versions still carry byte and physical identities.
  await preflight(
    root,
    expected.filter((f) => f.attributes !== undefined),
  )
}
export type Authorize = (binding: string, patch: string, sensitive: boolean, cwd:string[]) => Promise<void>
export function readPrepared(store: Store, r: Run) {
  if (r.state === 'waiting_approval') assertProjectAttempt(store,r)
  if (r.input.scope !== 'applicable' || !r.review) throw new Problem(403, 'FINAL_UNAVAILABLE')
  const prepared = store.read<Prepared>('final', r.review.reviewHash)
  if (
    hashBody(prepared.review) !== hashBody(r.review) ||
    hashBody(prepared.ours) !== r.review.oursHash ||
    hashBody(prepared.final) !== r.review.finalHash ||
    prepared.root !== r.input.dir
  )
    throw new Problem(409, 'DAMAGED_REVIEW')
  if (
    r.team &&
    r.state === 'waiting_approval' &&
    (!r.team.reviewTarget ||
      r.review.verdictHash !==
        hashBody([r.team.selectionHash, r.team.reviewTarget, r.team.reviews, prepared.final]))
  )
    throw new Problem(409, 'STALE_REVIEW')
  if (r.state === 'waiting_approval' && (r.input.recipe === 'canvas' || r.graphHash || r.input.graph))
    validateCanvasDecision(store, r, policy(), prepared.final, prepared.review.check)
  return prepared
}
export async function prepareReview(
  store: Store,
  run: Run,
  force: boolean,
  signal: AbortSignal,
  authorize: Authorize,
  teamReview?: (
    final: TextFile[],
    check: Check,
    patch: string,
  ) => Promise<{ reason?: string; verdictHash: string }>,
  live?: Pick<import('./live-control.ts').LiveControl,'work'|'wait'|'paused'|'revising'>,
) {
  const { id, input } = run
  const instructionVersion=run.team ? run.team.instructionVersion??0 : run.instructionVersion??run.turn
  await guardOrigin(store,run)
  assertProjectAttempt(store,run)
  await assertProjectEnvironment(store,run)
  const executionMode = requireCheckBoundary(input)
  const previewOnly=input.scope==='proposal_only'&&input.recipe==='canvas'&&!!input.graph?.stopAt&&
    !!run.team&&!!teamReview&&input.graph.edges.some(e=>/\.(?:final|finalChecks)$/.test(e.from))
  if ((input.scope !== 'applicable'&&!previewOnly) || run.question || !run.patchHash || !input.tests.length)
    throw new Problem(403, 'NOT_APPLICABLE')
  const baselineTests = input.tests.map((p) => p.replaceAll('\\', '/'))
  const tests = input.graph ? workspaceTests(input) : baselineTests
  const targets = input.targets ?? []
  const root = input.dir
  const work = join(attemptRoot(store,run.attemptId), 'r-' + randomUUID().slice(0, 10))
  await mkdir(work)
  const trees = store.read<Trees>('trees', id)
  const { base, candidate } = trees
  const allPaths = pathsFor(input)
  const repository = await repositoryIdentity(root, allPaths)
  if (repository !== run.repository) throw new Problem(409, 'REPOSITORY_CHANGED')
  const ours = await inspectDisk(root, allPaths)
  const local = strings(ours)
  if(tests.some(p=>!baselineTests.includes(p)&&
    (local.some(f=>f.path===p)||!candidate.some(f=>f.path===p))))
    throw new Problem(409,'TEST_CREATION_CONFLICT')
  const step = (update: Partial<Run>) => {
    signal.throwIfAborted()
    if (live?.revising) throw new Problem(409,'SHARED_RULE_CHANGED')
    return store.advance(id, update)
  }
  const generation = (run.generation ?? 0) + 1
  step({
    state: 'preparing',
    phase: 'merging',
    generation,
    review: undefined,
    reason: undefined,
    decisionHash: undefined,
  })
  const merge = () => mergeTrees(base, local, candidate, join(work, 'merge'))
  const merged = await (live ? live.work('workspace.merge',signal,merge) : merge())
  if (live?.revising) throw new Problem(409,'SHARED_RULE_CHANGED')
  if (!merged.changed.length) throw new Problem(409, 'NO_EFFECT')
  const writeSet = new Set(
    [...input.files, ...(input.create ?? []), ...(input.moves?.map((m) => m.to) ?? [])].map((p) =>
      p.replaceAll('\\', '/'),
    ),
  )
  for (const p of merged.changed) {
    const testChange =
      ((input.recipe === 'fix-and-test' && run.team?.roles.test?.state === 'completed') ||
        (input.recipe === 'canvas' &&
          Object.values(run.team!.roles).some(
            (r) => r.nodeRole === 'test' && r.state === 'completed' && r.writePaths?.includes(p),
          ))) &&
      tests.includes(p) &&
      run.changed?.includes(p)
    if (!testChange && (!writeSet.has(p) || tests.includes(p))) throw new Problem(409, 'OUT_OF_SCOPE')
    if (run.team && !run.changed?.includes(p)) throw new Problem(409, 'SELECTION_CHANGED')
  }
  checkedMoves(input, merged.changed)
  // Bind NTFS state to the final approval, before any write is authorized.
  const writes = ours.filter((f) => merged.changed.includes(f.path))
  const captured = await preflight(root, writes)
  for (const [i, file] of writes.entries()) file.attributes = captured[i].attributes
  const final = merged.files
  if (
    erasedAssertion(base, candidate, tests) ||
    erasedAssertion(base, local, tests) ||
    erasedAssertion(local, final, tests)
  ) {
    throw new Problem(409, 'ASSERTION_REMOVED')
  }
  const inputs = [base, candidate, local, final]
  const suites = [baselineTests, tests, baselineTests, tests]
  const hashes = inputs.map((f,i) => suiteHash(f, suites[i]))
  const names = ['base', 'candidate', 'ours', 'final']
  const cache = new Map<string, { cases: NonNullable<Check['base']>; from: string }>()
  if (
    !force &&
    trees.baseHash === hashes[0] &&
    trees.candidateHash === hashes[1] &&
    run.check.base?.length &&
    run.check.candidate?.length &&
    run.check.status !== 'unverified'
  ) {
    cache.set(hashes[0], { cases: run.check.base, from: 'base' })
    cache.set(hashes[1], { cases: run.check.candidate, from: 'candidate' })
  }
  // Concurrent edits can change the checker inputs without appearing in the Ours-to-final diff.
  const locked = allPaths.some(lockSelected)
  const localDefinitions = changedPaths(base, local).filter(
    (p) => locked || tests.includes(p) || sensitivePath(p),
  )
  const sensitive = tests.length!==baselineTests.length || localDefinitions.length > 0 || merged.changed.some(sensitivePath)
  if (force || hashes.some((h) => !cache.has(h))) {
    const binding = hashBody([generation, repository, hashes, localDefinitions, merged.patch, force])
    const changedDefinitions = localDefinitions
      .map((path) => {
        const before = base.find((f) => f.path === path)?.content ?? null
        const after = local.find((f) => f.path === path)?.content ?? null
        return JSON.stringify({ path, before, after }, null, 2) + '\n'
      })
      .join('')
    await authorize(binding, changedDefinitions + merged.patch, sensitive,
      names.flatMap((name,i)=>force||!cache.has(hashes[i]) ? [join(work,'slot-'+name)] : []))
    await checkDisk(root, ours, repository)
  }
  const sources: string[] = []
  const results: NonNullable<Check['base']>[] = []
  for (const [i, files] of inputs.entries()) {
    let result = force ? undefined : cache.get(hashes[i])
    if (!result) {
      step({ state: 'preparing', phase: 'checking_' + names[i] })
      if (suiteHash(files, suites[i]) !== hashes[i]) throw new Problem(409, 'CHECK_INPUT_CHANGED')
      const inspect = () => checkSlot(
        join(work, 'slot-' + names[i]),
        files,
        suites[i],
        signal,
        undefined,
        executionMode,
        store,
        hashes[i],
        checkCaller(run),
      )
      const cases = await (live ? live.work('check.final.'+names[i],signal,inspect) : inspect())
      if (cases?.length && (live?.revising || signal.aborted))
        recordToolOutput(store,run,run.team?.selected??'single','final.'+names[i],hashes[i],cases,files,false,instructionVersion)
      if (live?.revising) throw new Problem(409,'SHARED_RULE_CHANGED')
      if (!cases?.length) throw new Problem(409, 'INCOMPLETE_REPORT')
      result = { cases, from: names[i] }
      cache.set(hashes[i], result)
    }
    results.push(result.cases)
    sources.push(names[i] + ' ← ' + result.from)
  }
  const candidateCheck = compareChecks(results[0], results[1])
  if (input.graph?.nodes.some((n) => n.kind === 'Check' && n.config.redGreen)) {
    const proof = run.check.redGreen
    if (
      !proof ||
      proof.length !== 4 ||
      proof.some((p) => p.status !== 'passed') ||
      hashBody([run.check.base, run.check.candidate]) !== hashBody([results[0], results[1]])
    )
      throw new Problem(409, 'RED_GREEN_INVALIDATED')
    candidateCheck.redGreen = proof
  }
  const check = compareChecks(results[2], results[3])
  const a = assessment(candidateCheck, targets),
    b = assessment(check, targets)
  const missing = results[1].some((c) => !results[3].some((d) => d.id === c.id))
  const existing = [...new Set([...a.existing, ...b.existing])].sort()
  if (run.team && !teamReview) throw new Problem(409, 'TEAM_REVIEW_REQUIRED')
  const verdict =
    teamReview && a.eligible && b.eligible && !missing
      ? await teamReview(final, check, merged.patch)
      : undefined
  // Grant only in the PC preparation path. The current runner
  // configuration alone says nothing about where older reports ran.
  const kind = testRunner(tests[0])
  const isolatedPcCheck = executionMode === 'isolated' &&
    (kind === 'pytest' || kind === 'vitest') && !requiresLocalInference() &&
    !input.automation && !input.localOnly && !sensitive && !existing.length &&
    !input.remove?.length && !input.create?.length && !input.moves?.length &&
    merged.changed.every(p=>/\.(?:[mc]?[jt]sx?|py)$/i.test(p) && !tests.includes(p)) &&
    !looksSecret(merged.patch) && !missing && !verdict?.reason &&
    candidateCheck.status==='passed' && check.status==='passed' &&
    results.every(cases=>cases.length && cases.every(t=>t.status==='passed')) &&
    !run.team?.reviews.some(v=>v.verdict!=='approved')
    ? kind : undefined
  const evidenceHash = hashBody([
    isolatedPcCheck,
    verdict?.verdictHash,
    run.team?.selectionHash,
    candidateCheck,
    check,
    hashes,
    targets,
    sources,
    existing,
    run.patchHash,
    localDefinitions,
  ])
  const oursHash = hashBody(ours),
    finalHash = hashBody(final),
    policyHash = policy()
  if (inputs.some((files, i) => suiteHash(files, suites[i]) !== hashes[i]))
    throw new Problem(409, 'CHECK_INPUT_CHANGED')
  if(previewOnly){
    // Do not persist a Prepared record, issue a review hash, or enter waiting_approval.
    await checkDisk(root,ours,repository)
    signal.throwIfAborted()
    const target=input.graph!.stopAt!
    const role=store.get(id).team?.roles[target]
    const reason=missing?'MISSING_TEST':a.reason??b.reason??verdict?.reason??
      (role&&role.state!=='completed'?(role.reason??'NO_SELECTED_BRANCH'):undefined)
    const ready=a.eligible&&b.eligible&&!missing&&!!verdict&&(!role||role.state==='completed')
    store.step(id,{
      state:ready?'report_ready':'stopped',
      phase:'graph_report',
      check,
      reason:reason??(ready?undefined:'CHECK_FAILED'),
      summary:'선택 출력 · '+target+' · 최종 검사 '+check.status+' · 승인 및 적용 없음'+
        (role?.summary?'\n\n'+role.summary:''),
    })
    return
  }
  const selectionHash = hashBody([input, repository, run.attemptId, merged.changed, sha(merged.patch)])
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString()
  const reviewHash = hashBody([
    id,
    generation,
    selectionHash,
    evidenceHash,
    oursHash,
    finalHash,
    policyHash,
    expiresAt,
  ])
  const review: Review = {
    isolatedPcCheck,
    verdictHash: verdict?.verdictHash,
    generation,
    reviewHash,
    expiresAt,
    oursHash,
    finalHash,
    evidenceHash,
    changed: merged.changed,
    oursDiffersFromBase: hashBody(local) !== hashBody(base),
    check,
    existing,
    acceptExisting: existing.length ? hashBody([reviewHash, existing]) : undefined,
    sources,
    policyHash,
    selectionHash,
  }
  do {
    if (live) await live.wait('approval',signal)
    await checkDisk(root, ours, repository)
  } while (live?.paused)
  signal.throwIfAborted()
  const ready = a.eligible && b.eligible && !missing && !verdict?.reason
  store.tx(() => {
    store.save('final', reviewHash, {
      review,
      patch: merged.patch,
      ours,
      final,
      repository,
      root,
      tests,
      targets,
    } satisfies Prepared)
    store.step(id, {
      state: ready ? 'waiting_approval' : 'review_blocked',
      phase: ready ? 'final_ready' : 'verification_blocked',
      review,
      check: candidateCheck,
      reason: ready
        ? undefined
        : missing
          ? 'MISSING_TEST'
          : (verdict?.reason ?? a.reason ?? b.reason ?? 'CHECK_FAILED'),
    })
  })
}

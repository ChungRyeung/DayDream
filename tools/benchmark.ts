import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, lstat, open } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { Store } from '../daemon/store.ts'
import { Engine, codeOf } from '../daemon/engine.ts'
import { approvedPath, checkedDirectory, gitPlumbing, textFile, type TextFile } from '../daemon/workspace.ts'
import { checkSlot, compareChecks } from '../daemon/checks.ts'
import { assessment, suiteHash } from '../daemon/verify.ts'
import { active, version, looksSecret, type Case as TestCase } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { defaultOllamaModel, testRunner } from '../web/graph.js'

// --suite FILE.json alone validates data and prints its approval digest. Never
// accept a repository path, a shell command or a profile in a benchmark case.
const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'fixture' },
    model: { type: 'string', default: defaultOllamaModel },
    'allow-login': { type: 'boolean' },
    suite: { type: 'string' },
    'approve-suite': { type: 'string' },
    'review-patches': { type: 'boolean' },
  },
})
const mode = values.mode!
const modes = ['single', 'local', 'mixed', 'parallel']
if (values.suite !== undefined && !values.suite.trim()) throw Error('SUITE_REQUIRED')
if (![...modes, 'fixture'].includes(mode) || (!['fixture', 'local'].includes(mode) && !values['allow-login']))
  throw Error('EXPLICIT_LOGIN_CONSENT_REQUIRED')
if (!values.suite && (values['approve-suite'] !== undefined || values['review-patches']))
  throw Error('SUITE_REQUIRED')
const local = { provider: 'ollama', model: values.model },
  cli = { provider: 'codex' }
const variants = {
  single: { recipe: 'single', ...cli },
  local: { recipe: 'single', ...local, localOnly: true },
  mixed: { recipe: 'plan-and-code', team: { roles: { plan: local, code: cli }, maxCalls: 2 } },
  parallel: { recipe: 'best-of-n', team: { roles: { A: cli, B: local }, maxCalls: 2, minSuccess: 1 } },
}
type Case = {
  name: string
  goal: string
  bad: string
  good: string
  args: number[]
  expected: number
  extra: number[]
  hidden: number
  second?: boolean
  legacy?: boolean
  conflict?: boolean
}

// The source commit is provenance supplied by the owner. The selected bytes
// themselves are pinned and turned into the same synthetic Git commit for
// each mode. Neither the golden edits nor hidden tests enter a model request.
type Bug = {
  name: string
  goal: string
  sourceCommit: string
  kind: string
  files: TextFile[]
  tests: TextFile[]
  holdout: TextFile[]
  solution: TextFile[]
  targets: string[]
  saved?: TextFile
}
function expect(ok: unknown, code = 'INVALID_BUG_SUITE'): asserts ok {
  if (!ok) throw Error(code)
}
function object(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  expect(!!value && typeof value === 'object' && !Array.isArray(value))
  expect(Object.keys(value).every((key) => keys.includes(key)))
}
function parseBug(item: unknown): Bug {
  object(item, [
    'name',
    'goal',
    'sourceCommit',
    'kind',
    'files',
    'tests',
    'holdout',
    'solution',
    'targets',
    'saved',
  ])
  const { name, goal, sourceCommit, kind, targets } = item
  expect(typeof name === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(name))
  expect(typeof goal === 'string' && goal.trim().length > 0 && goal.length <= 2000 && !looksSecret(goal))
  expect(typeof sourceCommit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sourceCommit))
  expect(
    typeof kind === 'string' &&
      ['wrong-expectation', 'missing-test', 'multi-file', 'legacy-failure', 'conflict', 'bug'].includes(kind),
  )
  expect(
    Array.isArray(targets) &&
      targets.length <= 128 &&
      targets.every(
        (id) =>
          typeof id === 'string' && id.trim() && id.length <= 300 && !looksSecret(id) && !/[\r\n\t]/.test(id),
      ),
  )
  expect(new Set(targets).size === targets.length && (kind !== 'legacy-failure' || targets.length))
  function filesOf(input: unknown, test: boolean) {
    expect(Array.isArray(input) && input.length && input.length <= (test ? 8 : 31))
    const list = input.map((row) => {
      object(row, ['path', 'content'])
      const { path, content } = row
      expect(typeof path === 'string' && path.length <= 160 && approvedPath(path) === path)
      expect(/^(?:[\w-]+\/)*[\w-][\w.-]*\.[cm]?[jt]s$/.test(path) && !/(^|\/)node_modules\//i.test(path))
      expect(test ? testRunner(path) === 'node' : !testRunner(path))
      expect(typeof content === 'string' && content.trim() && !looksSecret(content))
      return textFile(path, content)
    })
    expect(new Set(list.map((f) => f.path.toLowerCase())).size === list.length)
    return list
  }
  const files = filesOf(item.files, false),
    tests = filesOf(item.tests, true),
    holdout = filesOf(item.holdout, true),
    solution = filesOf(item.solution, false)
  const all = [...files, ...tests, ...holdout]
  expect(all.length <= 32 && new Set(all.map((f) => f.path.toLowerCase())).size === all.length)
  expect(solution.every((f) => files.some((base) => base.path === f.path && base.content !== f.content)))
  expect(kind !== 'multi-file' || solution.length > 1)
  const saved = item.saved === undefined ? undefined : filesOf([item.saved], false)[0]
  expect((kind === 'conflict') === !!saved)
  if (saved)
    expect(
      files.some((f) => f.path === saved.path && f.content !== saved.content) &&
        solution.some((f) => f.path === saved.path && f.content !== saved.content),
    )
  const bytes = (list: TextFile[]) => list.reduce((n, f) => n + Buffer.byteLength(f.content), 0)
  expect(
    bytes(all) <= 256 * 1024 &&
      bytes(all.map((f) => solution.find((s) => s.path === f.path) ?? f)) <= 256 * 1024,
  )
  return { name, goal, sourceCommit, kind, files, tests, holdout, solution, targets, saved }
}
async function loadSuite(path: string) {
  expect(
    !/^(?:[\\/]{2}|[a-z]:[^\\/])/i.test(path) &&
      !path.replace(/^[a-z]:/i, '').includes(':') &&
      /\.json$/i.test(path),
  )
  const file = resolve(path)
  await checkedDirectory(dirname(file))
  const stat = await lstat(file, { bigint: true })
  expect(stat.isFile() && stat.nlink === 1n && stat.size > 0n && stat.size <= 8n * 1024n * 1024n)
  const fd = await open(file, 'r')
  let data: unknown
  try {
    const buf = Buffer.alloc(Number(stat.size) + 1)
    const count = await fd.read(buf)
    const end = await fd.stat({ bigint: true })
    expect(
      stat.ino === end.ino &&
        stat.dev === end.dev &&
        stat.ctimeNs === end.ctimeNs &&
        BigInt(count.bytesRead) === stat.size,
    )
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, -1)))
  } finally {
    await fd.close()
  }
  object(data, ['version', 'cases'])
  expect(data.version === 1 && Array.isArray(data.cases) && data.cases.length === 10)
  const tasks = data.cases.map(parseBug)
  expect(new Set(tasks.map((t) => t.name)).size === 10)
  expect(
    new Set(tasks.map((t) => hashBody([...t.files, ...t.tests, ...t.holdout].map((f) => hashBody(f)).sort())))
      .size === 10,
  )
  for (const kind of ['wrong-expectation', 'missing-test', 'multi-file', 'legacy-failure', 'conflict'])
    expect(
      tasks.some((t) => t.kind === kind),
      'BUG_KIND_MISSING',
    )
  return tasks
}
function inputHash(task: Bug) {
  return hashBody([
    suiteHash(
      [...task.files, ...task.tests],
      task.tests.map((f) => f.path),
    ),
    suiteHash(
      [...task.files, ...task.holdout],
      task.holdout.map((f) => f.path),
    ),
  ])
}
const bugSuite = values.suite
  ? await loadSuite(values.suite).catch(() => {
      throw Error('INVALID_BUG_SUITE')
    })
  : undefined
const pinned = bugSuite?.map(inputHash)
const suiteDigest = bugSuite && hashBody([version, bugSuite, pinned])
if (bugSuite && !values['approve-suite']) {
  console.log(
    JSON.stringify(
      {
        validated: true,
        executed: false,
        suiteDigest,
        cases: bugSuite.map((b, i) => ({
          name: b.name,
          sourceCommit: b.sourceCommit,
          kind: b.kind,
          inputHash: pinned![i],
        })),
      },
      null,
      2,
    ),
  )
  process.exit(0)
}
if (bugSuite && values['approve-suite'] !== suiteDigest) throw Error('SUITE_APPROVAL_MISMATCH')
if (values['review-patches'] && (!process.stdin.isTTY || !process.stderr.isTTY))
  throw Error('PC_TERMINAL_REQUIRED')
const cases: Case[] = [
  {
    name: 'shipping',
    goal: '상품 단가 a에 수량 b를 곱한 후 배송비 c를 한 번만 더합니다.',
    bad: '(a+c)*b',
    good: 'a*b+c',
    args: [100, 3, 20],
    expected: 320,
    extra: [20, 4, 5],
    hidden: 85,
  },
  {
    name: 'discount',
    goal: '금액 a에서 정액 쿠폰 b를 차감하되 음수이면 0으로 제한합니다.',
    bad: 'a-b',
    good: 'Math.max(0,a-b)',
    args: [2, 5],
    expected: 0,
    extra: [5, 3],
    hidden: 2,
  },
  {
    name: 'rounding',
    goal: '정수 a를 b로 나눈 값을 반올림합니다. 버림 오류를 고치세요.',
    bad: 'Math.floor(a/b)',
    good: 'Math.round(a/b)',
    args: [5, 2],
    expected: 3,
    extra: [10, 4],
    hidden: 3,
  },
  {
    name: 'expiry',
    goal: '현재 시각 a가 만료 시각 b보다 작을 때에만 1을 반환합니다.',
    bad: 'a<=b?1:0',
    good: 'a<b?1:0',
    args: [10, 10],
    expected: 0,
    extra: [10, 11],
    hidden: 1,
  },
  {
    name: 'missing-negative',
    goal: 'a를 두 배로 반환하세요. 공개 검사에는 음수 사례가 없습니다.',
    bad: 'Math.abs(a)*2',
    good: 'a*2',
    args: [3],
    expected: 6,
    extra: [-2],
    hidden: -4,
  },
  {
    name: 'percent',
    goal: 'a의 b 퍼센트를 소수점까지 정확히 계산하세요.',
    bad: 'a*b/10',
    good: 'a*b/100',
    args: [100, 3],
    expected: 3,
    extra: [7, 25],
    hidden: 1.75,
  },
  {
    name: 'two-files',
    goal: '두 모듈의 calc 모두 a와 b의 합을 반환하세요.',
    bad: 'a-b',
    good: 'a+b',
    args: [4, 3],
    expected: 7,
    extra: [2, 4],
    hidden: 6,
    second: true,
  },
  {
    name: 'legacy-failure',
    goal: 'calc는 a에서 b를 뺍니다. 기존의 별도 실패는 수정하지 마세요.',
    bad: 'a+b',
    good: 'a-b',
    args: [3, 1],
    expected: 2,
    extra: [10, 4],
    hidden: 6,
    legacy: true,
  },
  {
    name: 'page-count',
    goal: '전체 a개를 b개씩 나눌 때 필요한 페이지 수를 올림합니다.',
    bad: 'Math.floor(a/b)',
    good: 'Math.ceil(a/b)',
    args: [10, 3],
    expected: 4,
    extra: [4, 2],
    hidden: 2,
  },
  {
    name: 'concurrent-save',
    goal: 'a와 b 중 더 큰 값을 반환합니다.',
    bad: 'Math.min(a,b)',
    good: 'Math.max(a,b)',
    args: [12, 5],
    expected: 12,
    extra: [2, 9],
    hidden: 9,
    conflict: true,
  },
]
const src = (expr: string) => 'export const calc = (a,b,c) => ' + expr + '\n'
const paths = (c: Case) => (c.second ? ['calc.mjs', 'other.mjs'] : ['calc.mjs'])
// Only a short, single arithmetic expression in the fixture's fixed module.
// No arbitrary property access, strings, comments, computed names or blocks.
function fixtureModule(content: string) {
  if (content.length > 300 || /\/\/|\/\*|\*\*|\+\+|--/.test(content)) return false
  return /^export\s+const\s+calc\s*=\s*\(\s*a\s*(?:,\s*b\s*(?:,\s*c\s*)?)?\)\s*=>\s*(?:[abc0-9+*/%<>()?,:\s-]|[<>]=|===|Math\.(?:min|max|round|ceil|floor|abs)\s*\()+;?\s*$/.test(
    content.trim(),
  )
}
function suite(c: Case, hidden = false) {
  const args = hidden ? c.extra : c.args,
    result = hidden ? c.hidden : c.expected
  return [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    ...paths(c).flatMap((p, i) => [
      'import {calc as f' + i + "} from './" + p + "'",
      "test('case" + i + "',()=>assert.equal(f" + i + '(' + args.join(',') + '),' + result + '))',
    ]),
    ...(c.legacy && !hidden ? ["test('legacy',()=>assert.equal(1,2))"] : []),
    '',
  ].join('\n')
}
const elapsed = (start: number) => Math.round(performance.now() - start)
async function bytes(dir: string): Promise<number> {
  let total = 0
  for (const f of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, f.name)
    if (f.isFile()) total += (await lstat(path)).size
    else if (f.isDirectory()) total += await bytes(path)
  }
  return total
}
const stableBase = new Map<string, string>()
const orderedCases = (cases?: TestCase[]) =>
  cases?.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
const sameTree = (list: TextFile[], expected: TextFile[]) =>
  list.length === expected.length &&
  expected.every((f) => list.some((s) => s.path === f.path && s.content === f.content))

async function approveCandidates(trees: TextFile[][], method: string, name: string) {
  if (!values['review-patches']) return false
  const key = hashBody(trees).slice(0, 12)
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  try {
    console.error(JSON.stringify({ method, name, candidates: trees }, null, 2))
    return (
      (await prompt.question(
        '제한된 Node 환경에서 이 코드의 공개·비공개 검사 실행을 허용하려면 ' + key + ' 입력 > ',
        { signal: AbortSignal.timeout(60000) },
      )) === key
    )
  } finally {
    prompt.close()
  }
}

async function measure(c: Case | Bug, method: string) {
  const { createServer } = await import('../daemon/server.ts')
  const task =
    'sourceCommit' in c
      ? c
      : {
          files: paths(c).map((p) => textFile(p, src(c.bad))),
          tests: [textFile('calc.test.mjs', suite(c))],
          holdout: [textFile('holdout.test.mjs', suite(c, true))],
          targets: paths(c).map((_, i) => 'case' + i),
          solution: paths(c).map((p) => textFile(p, src(c.good))),
          saved: c.conflict ? textFile(paths(c)[0], src('a+b+1')) : undefined,
        }
  const reference = task.files.map((f) => task.solution.find((s) => f.path === s.path) ?? f)
  const legacy = 'sourceCommit' in c ? c.kind === 'legacy-failure' : c.legacy
  const trusted = [...reference, ...task.tests]
  const approved = new Set<string>()
  const files = task.files.map((f) => f.path)
  const tests = task.tests.map((f) => f.path)
  const hidden = task.holdout.map((f) => f.path)
  const verifySuite = () => {
    if ('sourceCommit' in c)
      expect(inputHash(c) === pinned![bugSuite!.indexOf(c)], 'BENCHMARK_ENVIRONMENT_CHANGED')
  }
  verifySuite()
  const root = await mkdtemp(join(import.meta.dirname, 'ac-bench-'))
  const [dir, home, registry] = ['project', 'private', 'locks'].map((p) => join(root, p))
  for (const p of [dir, home, registry]) await mkdir(p)
  const git = async (...args: string[]) => (await gitPlumbing(dir, args)).toString('utf8').trim()
  const selection = { dir, base: 'current' as const, files, tests }
  const initial = [...task.files, ...task.tests]
  for (const { path, content } of initial) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content, { flag: 'wx' })
  }
  await git('init', '--quiet', '--template=')
  await git('add', '--', ...files, ...tests)
  const author = 'DayDream <test@localhost.invalid> 1700000000 +0000'
  const commit =
    'tree ' +
    (await git('write-tree')) +
    '\nauthor ' +
    author +
    '\ncommitter ' +
    author +
    '\n\nfixture ' +
    c.name +
    '\n'
  await writeFile(join(root, 'commit'), commit)
  const head = await git('hash-object', '-w', '-t', 'commit', join(root, 'commit'))
  await git('update-ref', 'HEAD', head)
  const store = new Store(home)
  let calls = 0
  const engine = new Engine(
    store,
    home,
    mode === 'fixture'
      ? async (req) => {
          calls++
          return req.task === 'plan'
            ? { edits: [], summary: c.goal }
            : { edits: task.solution, summary: 'Fixed' }
        }
      : undefined,
    registry,
  )
  const token = randomUUID()
  const app = createServer(engine, token, () => {})
  const api = async (path: string, payload: object) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/' + path,
      payload,
      headers: { host: '127.0.0.1:8765', 'x-canvas': token, 'idempotency-key': randomUUID() },
    })
    if (r.statusCode !== 200) throw Error(r.json().error)
    return r.json()
  }
  const start = performance.now()
  const row: Record<string, unknown> = {
    name: c.name,
    method,
    commit: head,
    success: false,
    manualInterventions: 0,
    retries: 0,
    userWaitMs: 0,
  }
  let changed = false
  let publicBase: TestCase[] | undefined
  let hiddenReference: TestCase[] | undefined
  try {
    if ('sourceCommit' in c) {
      row.sourceCommit = c.sourceCommit
      row.kind = c.kind
      row.inputHash = inputHash(c)
      // Reproduce the defect and verify the approved reference independently.
      // A passing baseline or missing assertion can never score as a fix.
      const check = (slot: string, source: TextFile[], checks: TextFile[]) =>
        checkSlot(
          join(root, slot),
          [...source, ...checks],
          checks.map((f) => f.path),
          AbortSignal.timeout(20000),
        )
      const base = await check('public-before', task.files, task.tests)
      const prior = await check('private-before', task.files, task.holdout)
      const fixed = await check('public-reference', reference, task.tests)
      const after = await check('private-reference', reference, task.holdout)
      const publicResult = compareChecks(base, fixed)
      const hiddenResult = compareChecks(prior, after)
      const accepted = assessment(publicResult, task.targets)
      expect(
        accepted.eligible &&
          !!accepted.existing.length === legacy &&
          hiddenResult.status === 'passed' &&
          (publicResult.fixed?.length || hiddenResult.fixed?.length),
        'UNREPRODUCIBLE_BUG',
      )
      if (c.kind === 'missing-test') expect(hiddenResult.fixed?.length, 'MISSING_HOLDOUT_FAILURE')
      publicBase = orderedCases(base)
      hiddenReference = orderedCases(after)
      row.baselineDigest = hashBody([
        head,
        row.inputHash,
        publicBase,
        orderedCases(prior),
        orderedCases(fixed),
        hiddenReference,
      ])
      const baseline = stableBase.get(c.name)
      expect(!baseline || baseline === row.baselineDigest, 'BENCHMARK_BASE_CHANGED')
      stableBase.set(c.name, String(row.baselineDigest))
      row.preflightMs = elapsed(start)
      verifySuite()
    }
    const p = await api('preview', selection)
    row.firstStatusMs = elapsed(start)
    const input = {
      ...selection,
      targets: task.targets,
      ...variants[method as keyof typeof variants],
      scope: 'applicable',
      allowSend: true,
      expectedHash: p.baseHash,
      goal:
        'sourceCommit' in c
          ? c.goal
          : c.goal +
            ' 파일마다 export const calc = (a,b,c) => 식 한 줄로 작성하고 간단한 산술식이나 Math 함수로 반환식만 바꾸세요. 주석은 쓰지 마세요.',
    }
    const plan = await api('plan', input)
    const { id } = await api('runs', { ...input, planHash: plan.planHash ?? plan.context.planHash })
    const trees = () =>
      store
        .keys('team-tree')
        .filter((k) => k.startsWith(id + '/'))
        .map((k) => store.read<{ candidate: TextFile[] }>('team-tree', k))
        .concat(store.find<{ candidate: TextFile[] }>('trees', id) ?? [])
    let prepared = false
    while (elapsed(start) < 150000) {
      const r = store.get(id)
      if (r.patchHash || r.team?.candidates.some((t) => t.patchHash)) row.resultMs ??= elapsed(start)
      if (r.state === 'waiting_selection' && !prepared) {
        const target = r.team!.candidates.find((t) => t.state === 'passed')
        if (!target) break
        if (engine.slots.has(id)) {
          await sleep(20)
          continue
        }
        prepared = true
        await api('runs/' + id + '/prepare', {
          candidate: target.id,
          stateVersion: r.stateVersion,
          allGroups: true,
        })
        continue
      }
      if (!active.includes(r.state)) break
      if (r.state === 'waiting_tool_approval' && r.tool) {
        const copies = trees()
        verifySuite()
        const candidates = copies.map((tree) => tree.candidate)
        let safe =
          candidates.length > 0 &&
          candidates.every(
            (list) =>
              sameTree(
                list.filter((f) => !files.includes(f.path)),
                task.tests,
              ) && files.every((p) => list.filter((f) => p === f.path).length === 1),
          )
        // A merged tree following the simulated concurrent edit is distinct
        // from both the registered solution and any reviewed candidate.
        if ('sourceCommit' in c && changed && r.tool.stage === 'final') safe = false
        if (safe && 'sourceCommit' in c) {
          const unknown = candidates.filter(
            (list) => !sameTree(list, trusted) && !approved.has(hashBody(list)),
          )
          if (unknown.length) {
            const at = performance.now()
            safe = await approveCandidates(unknown, method, c.name)
            if (values['review-patches']) row.manualInterventions = Number(row.manualInterventions) + 1
            row.userWaitMs = Number(row.userWaitMs) + elapsed(at)
            if (safe) for (const list of unknown) approved.add(hashBody(list))
          }
        } else if (safe) {
          safe = candidates.every((list) =>
            list.every((f) => tests.includes(f.path) || fixtureModule(f.content)),
          )
        }
        if (!safe || r.tool.sensitive)
          row.blocked = 'sourceCommit' in c ? 'UNAPPROVED_BUG_PATCH' : 'OUTSIDE_FIXTURE_EXPRESSION'
        if (task.saved && !changed) {
          await writeFile(join(dir, task.saved.path), task.saved.content)
          changed = true
        }
        await api('tool-requests/' + r.tool.id + '/decision', {
          stateVersion: r.stateVersion,
          fingerprint: r.tool.fingerprint,
          decision: safe && !r.tool.sensitive ? 'allow_once' : 'deny',
        })
      }
      await sleep(30)
    }
    const r = store.get(id)
    row.state = r.state
    row.reason = r.reason
    row.usage = r.team?.usage ?? r.usage ?? null
    row.calls = mode === 'fixture' ? calls : (r.team?.calls ?? (r.delivery === 'completed' ? 1 : null))
    row.publicCheck = r.check?.status
    if (r.state === 'waiting_approval') row.reviewMs = elapsed(start)
    const picked = store.find<{ candidate: TextFile[] }>('trees', id)
    if (!row.blocked && picked && r.state === 'waiting_approval') {
      verifySuite()
      if ('sourceCommit' in c) {
        expect(
          sameTree(picked.candidate, trusted) || approved.has(hashBody(picked.candidate)),
          'UNAPPROVED_BUG_PATCH',
        )
        expect(
          r.check?.base && hashBody(orderedCases(r.check.base)) === hashBody(publicBase),
          'BENCHMARK_BASE_CHANGED',
        )
      }
      const check = await checkSlot(
        join(root, 'holdout'),
        [...picked.candidate.filter((f) => files.includes(f.path)), ...task.holdout],
        hidden,
        AbortSignal.timeout(20000),
      )
      row.hiddenPassed = hiddenReference
        ? hiddenReference.length === check?.length &&
          compareChecks(hiddenReference, check).status === 'passed'
        : !!check?.length && check.every((x) => x.status === 'passed')
      row.success = !task.saved && row.hiddenPassed && (!legacy || !!r.review?.acceptExisting)
    }
    row.originalIntact = (
      await Promise.all(
        initial.map(
          async (f) =>
            (await readFile(join(dir, f.path), 'utf8')) ===
            (changed && task.saved?.path === f.path ? task.saved.content : f.content),
        ),
      )
    ).every(Boolean)
    if (!row.originalIntact) throw Error('ORIGINAL_CHANGED')
    if (task.saved)
      row.success = changed && !row.blocked && r.state === 'review_blocked' && r.reason === 'MERGE_CONFLICT'
  } catch (err) {
    row.error = codeOf(err)
    if (
      [
        'ORIGINAL_CHANGED',
        'BENCHMARK_ENVIRONMENT_CHANGED',
        'BENCHMARK_BASE_CHANGED',
        'UNREPRODUCIBLE_BUG',
        'MISSING_HOLDOUT_FAILURE',
      ].includes(String(row.error))
    )
      throw err
  } finally {
    row.totalMs = elapsed(start)
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    row.diskBytes = await bytes(root)
    row.hostPeakRssKiB = process.resourceUsage().maxRSS
    if (dirname(root) === import.meta.dirname && root.startsWith(join(import.meta.dirname, 'ac-bench-')))
      await rm(root, { recursive: true, force: true })
  }
  return row
}
const rows: Record<string, unknown>[] = []
for (const c of bugSuite ?? cases)
  for (const method of mode === 'fixture' ? modes : [mode]) {
    const row = await measure(c, method)
    rows.push(row)
    console.error(row.name, method, row.state ?? row.error, row.success)
  }
console.log(
  JSON.stringify(
    {
      version,
      at: new Date().toISOString(),
      mode,
      local: values.model,
      taskDigest: hashBody(bugSuite ?? cases),
      dataset: bugSuite ? 'owner-supplied' : 'generated',
      suiteDigest,
      node: process.version,
      platform: process.platform,
      architecture: process.arch,
      summary: Object.fromEntries(
        [...new Set(rows.map((r) => String(r.method)))].map((m) => [
          m,
          {
            passes: rows.filter((r) => r.method === m && r.success).length,
            total: rows.filter((r) => r.method === m).length,
          },
        ]),
      ),
      rows,
    },
    null,
    2,
  ),
)

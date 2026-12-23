import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, lstat } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { Store } from '../daemon/store.ts'
import { Engine, codeOf } from '../daemon/engine.ts'
import { createServer } from '../daemon/server.ts'
import { gitPlumbing, textFile, type TextFile } from '../daemon/workspace.ts'
import { checkSlot } from '../daemon/checks.ts'
import { active, version } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { defaultOllamaModel } from '../web/graph.js'

// Only self-contained generated fixtures. No path to an existing repository,
// real approval or existing profile is accepted from the command line.
const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'fixture' },
    model: { type: 'string', default: defaultOllamaModel },
    'allow-login': { type: 'boolean' },
  },
})
const mode = values.mode!
const modes = ['single', 'local', 'mixed', 'parallel']
if (![...modes, 'fixture'].includes(mode) || (!['fixture', 'local'].includes(mode) && !values['allow-login']))
  throw Error('EXPLICIT_LOGIN_CONSENT_REQUIRED')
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
async function measure(c: Case, method: string) {
  const root = await mkdtemp(join(import.meta.dirname, 'ac-bench-'))
  const [dir, home, registry] = ['project', 'private', 'locks'].map((p) => join(root, p))
  for (const p of [dir, home, registry]) await mkdir(p)
  const git = async (...args: string[]) => (await gitPlumbing(dir, args)).toString('utf8').trim()
  const files = paths(c)
  const test = 'calc.test.mjs'
  const selection = { dir, base: 'current' as const, files, tests: [test] }
  for (const p of files) await writeFile(join(dir, p), src(c.bad))
  await writeFile(join(dir, test), suite(c))
  await git('init', '--quiet', '--template=')
  await git('add', '--', ...files, test)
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
            : { edits: files.map((p) => textFile(p, src(c.good))), summary: 'Fixed' }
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
  try {
    const p = await api('preview', selection)
    row.firstStatusMs = elapsed(start)
    const input = {
      ...selection,
      targets: files.map((_, i) => 'case' + i),
      ...variants[method as keyof typeof variants],
      scope: 'applicable',
      allowSend: true,
      expectedHash: p.baseHash,
      goal:
        c.goal +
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
        // Never grant execution to arbitrary generated code. Only the fixed fixture
        // expressions and tests may pass this additional benchmark boundary.
        const safe =
          copies.length > 0 &&
          copies.every((tree) =>
            tree.candidate.every((f) =>
              f.path === test ? f.content === suite(c) : files.includes(f.path) && fixtureModule(f.content),
            ),
          )
        if (!safe) row.blocked = 'OUTSIDE_FIXTURE_EXPRESSION'
        if (c.conflict && !changed) {
          await writeFile(join(dir, files[0]), src('a+b+1'))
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
      const path = 'holdout.test.mjs'
      const check = await checkSlot(
        join(root, 'holdout'),
        [...picked.candidate, textFile(path, suite(c, true))],
        [path],
        AbortSignal.timeout(20000),
      )
      row.hiddenPassed = !!check?.length && check.every((x) => x.status === 'passed')
      row.success = !c.conflict && row.hiddenPassed && (!c.legacy || !!r.review?.acceptExisting)
    }
    row.originalIntact = (
      await Promise.all(
        files.map(async (p) => (await readFile(join(dir, p), 'utf8')) === src(changed ? 'a+b+1' : c.bad)),
      )
    ).every(Boolean)
    if (!row.originalIntact) throw Error('ORIGINAL_CHANGED')
    if (c.conflict)
      row.success = changed && !row.blocked && r.state === 'review_blocked' && r.reason === 'MERGE_CONFLICT'
  } catch (err) {
    row.error = codeOf(err)
    if (row.error === 'ORIGINAL_CHANGED') throw err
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
for (const c of cases)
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
      taskDigest: hashBody(cases),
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

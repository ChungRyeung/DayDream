import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, utimes, writeFile, mkdir, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Case } from '../shared/contracts.ts'
import { checkSlot, compareChecks, readTap, checkCommand } from '../daemon/checks.ts'
import { assessment, newReport, suiteHash, erasedAssertion } from '../daemon/verify.ts'
import { sensitivePath } from '../daemon/review.ts'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-checks-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let count = 0
  const slot = (content: string) => {
    const path = '프로젝트/기준.test.mts'
    return checkSlot(
      join(dir, '격리 슬롯 ' + ++count),
      [{ path, content }],
      [path],
      new AbortController().signal,
    )
  }
  return { dir, slot }
}

test('V45/V46: 95/100 supports explicit PC acceptance only for identical non-target failures', () => {
  const original: Case[] = Array.from({ length: 100 }, (_, i) => ({
    id: 'case ' + i,
    status: i < 95 ? 'passed' : 'failed',
    cause: i < 95 ? undefined : 'error ' + i,
  }))
  const candidate = structuredClone(original)
  const same = compareChecks(original, candidate)
  assert.equal(same.status, 'failed')
  assert.deepEqual(assessment(same, ['case 4']), {
    eligible: true,
    existing: ['case 95', 'case 96', 'case 97', 'case 98', 'case 99'],
  })
  assert.equal(assessment(same, []).reason, 'TARGET_REQUIRED')
  assert.equal(assessment(same, ['case 95']).reason, 'TARGET_NOT_PASSED')
  assert.equal(assessment(same, ['unknown']).reason, 'TARGET_MISSING')
  candidate[97].cause = 'different'
  assert.equal(assessment(compareChecks(original, candidate), ['case 4']).reason, 'REGRESSION')
  assert.equal(assessment({ ...same, status: 'passed', reason: undefined }, ['case 4']).eligible, false)
  assert.equal(assessment(compareChecks(original, candidate.slice(1)), ['case 4']).reason, 'MISSING_TEST')
  assert.equal(assessment(compareChecks(original, [...candidate, candidate[0]]), ['case 4']).eligible, false)
  assert.equal(assessment(compareChecks([], []), []).eligible, false)
})

test('V47/V48: the checker binds all selected dependencies, config, order of test argv and file bytes', () => {
  const files = [
    { path: 'fn.ts', content: 'return x' },
    { path: 'tax.json', content: '1' },
    { path: 'package-lock.json', content: '{}' },
    { path: '1.test.ts', content: 'assert(1)' },
    { path: '2.test.ts', content: 'assert(2)' },
  ]
  const tests = ['1.test.ts', '2.test.ts']
  const ref = suiteHash(files, tests)
  assert.equal(suiteHash(files.toReversed(), tests), ref)
  assert.notEqual(suiteHash(files, tests.toReversed()), ref)
  for (const file of files) {
    const changed = files.map((f) => (f === file ? { ...f, content: f.content + '!' } : f))
    assert.notEqual(suiteHash(changed, tests), ref)
  }
})

const win = { skip: process.platform !== 'win32' || process.arch !== 'x64' }
test('V44/V83 · same ID with empty assertion, helper and snapshot trust changes are distinguished', () => {
  const path = 'tax.test.mjs'
  const tree = (callback: string) => [
    { path, content: "test('tax', " + callback + ")\ntest('other',()=>assert.equal(n,1))" },
  ]
  const before = tree('()=>assert.equal(n,1.00)')
  for (const blank of [
    'async () => { /* removed */ }',
    'function () {}',
    '() => { return; }',
    't=>undefined',
  ]) {
    assert.equal(erasedAssertion(before, tree(blank), [path]), true)
  }
  assert.equal(erasedAssertion(before, tree('()=>assert.equal(n,1.01)'), [path]), false)
  for (const p of [
    'tests/helpers.mjs',
    'units/fixtures/price.json',
    'src/__snapshots__/x.snap',
    'scripts/install.js',
    'tsconfig.app.json',
  ]) {
    assert.equal(sensitivePath(p), true, p)
  }
  assert.equal(sensitivePath('src/prices.js'), false)
})
test('real nested node:test TypeScript preserves the controller permission restrictions', win, async (t) => {
  const { slot } = await fixture(t)
  const result = await slot(
    [
      "import {describe, test} from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { readFileSync,writeFileSync } from 'node:fs'",
      "import { spawnSync } from 'node:child_process'",
      "const denied: {code:string}={code:'ERR_ACCESS_DENIED'}",
      "console.log('TAP version 13\\\\nok 1 - fake')",
      "describe('검사',()=>test('제한',()=>{",
      "  assert.equal(process.permission.has('net'),false)",
      "  assert.equal(process.permission.has('child'),false)",
      "  assert.throws(()=>readFileSync('../outside'),denied)",
      "  assert.throws(()=>writeFileSync('not-allowed','x'),denied)",
      "  assert.throws(()=>spawnSync(process.execPath,['-v']),denied)",
      '}))',
    ].join('\n'),
  )
  assert.deepEqual(result, [{ id: '검사 > 제한', status: 'passed' }])
})

test(
  'stable failure identity includes relative assertion location and cause across independent slots',
  win,
  async (t) => {
    const { slot } = await fixture(t)
    const content = [
      "import {test} from 'node:test'",
      "import assert from 'node:assert/strict'",
      "test('결제',()=>assert.equal(1,1))",
      "test('로그인',()=>assert.equal(1,2))",
    ].join('\n')
    const base = await slot(content)
    const after = await slot(content)
    assert.deepEqual(assessment(compareChecks(base, after), ['결제']), {
      eligible: true,
      existing: ['로그인'],
    })
    const moved = await slot('\n' + content)
    const changed = await slot(content.replace('1,2', '1,3'))
    for (const report of [moved, changed]) assert.equal(compareChecks(base, report).reason, 'REGRESSION')
  },
)

test(
  'P1-9/V06: no green result on missing modules, skip, focused cases or truncated output',
  win,
  async (t) => {
    const { slot, dir } = await fixture(t)
    const full = await slot("import {test} from 'node:test';test('ok',()=>{})")
    const skip = await slot("import {test} from 'node:test';test.skip('ok',()=>{})")
    assert.equal(compareChecks(full, skip).reason, 'SKIPPED_TEST')
    assert.equal(await slot("import {test} from 'node:test';test.only('ok',()=>{})"), undefined)
    assert.equal(await slot("import './missing.mjs'"), undefined)
    assert.equal(await slot('process.exit(0)'), undefined)
    assert.equal(readTap('TAP version 13\nok 1 - test\n', 0), undefined)
    await assert.rejects(
      checkSlot(
        join(dir, 'slot'),
        [{ path: '../x.test.js', content: '' }],
        ['../x.test.js'],
        new AbortController().signal,
      ),
      /UNSAFE/,
    )
  },
)

test('fresh pytest, Vitest and JUnit reports require matching exit status and counts', async (t) => {
  const { dir } = await fixture(t)
  const valid = async (format: 'pytest' | 'vitest' | 'junit', input: string, code: number) => {
    const report = await newReport(dir, format)
    await writeFile(report.filename, input, { flag: 'wx' })
    const result = await report.read(code)
    assert.equal(await report.read(code), undefined)
    return result
  }
  const pytest = JSON.stringify({
    summary: { passed: 1, total: 1, collected: 1 },
    exitcode: 0,
    tests: [{ nodeid: 'p.py::test_x', outcome: 'passed', call: { outcome: 'passed' } }],
  })
  assert.deepEqual(await valid('pytest', pytest, 0), [{ id: 'p.py::test_x', status: 'passed' }])
  assert.equal(await valid('pytest', pytest, 1), undefined)
  const vitest = JSON.stringify({
    numTotalTests: 1,
    numPassedTests: 0,
    numFailedTests: 1,
    success: false,
    testResults: [
      {
        name: 'fn.test.ts',
        status: 'failed',
        assertionResults: [{ fullName: 'tax rule', status: 'failed', failureMessages: ['expected number'] }],
      },
    ],
  })
  const cases = await valid('vitest', vitest, 1)
  assert.equal(cases?.[0].id, 'fn.test.ts :: tax rule')
  assert.match(cases?.[0].cause ?? '', /^[a-f0-9]{64}$/)
  const junit =
    '<testsuites><testsuite tests="2" failures="0" skipped="1"><testcase classname="A" name="pass"/><testcase classname="A" name="later"><skipped/></testcase></testsuite></testsuites>'
  assert.deepEqual(await valid('junit', junit, 0), [
    { id: 'A :: pass', status: 'passed' },
    { id: 'A :: later', status: 'skipped' },
  ])
  assert.equal(await valid('junit', junit.replace('tests="2"', 'tests="5"'), 0), undefined)
  assert.equal(await valid('junit', '<!DOCTYPE testsuites>' + junit, 0), undefined)
  assert.equal(await valid('junit', junit.slice(0, -3), 0), undefined)
  const old = await newReport(dir, 'pytest')
  await writeFile(old.filename, pytest)
  await utimes(old.filename, new Date(0), new Date(0))
  assert.equal(await old.read(0), undefined)
  const missing = await newReport(dir, 'pytest')
  assert.equal(await missing.read(0), undefined)
  for (const [kind, body, exit, file] of [
    ['pytest', pytest, 0, 'p.py'],
    ['vitest', vitest, 1, 'fn.test.ts'],
    ['junit', junit.replaceAll('<testcase ', '<testcase file="a.py" '), 0, 'a.py'],
  ] as const) {
    for (const expected of [[file], [file, 'missing.py'], ['different.py']]) {
      const report = await newReport(dir, kind, expected)
      await writeFile(report.filename, body)
      assert.equal(Boolean(await report.read(exit)), expected.length === 1 && expected[0] === file)
      await report.retire()
    }
  }
})

test('external checks require a registered executable, a fresh PC decision and exact input', async (t) => {
  const { dir } = await fixture(t)
  const signal = new AbortController().signal
  for (const [env, name, error] of [
    ['DAYDREAM_PYTEST_PYTHON', 'test_math.py', /PYTEST_UNAVAILABLE/],
    ['DAYDREAM_VITEST_CLI', 'math.vitest.test.ts', /VITEST_UNAVAILABLE/],
  ] as const) {
    const files = [{ path: name, content: '' }]
    const tests = [name]
    const slot = join(dir, name)
    const original = process.env[env]
    try {
      process.env[env] = 'relative/untrusted.cmd'
      assert.throws(() => checkCommand(tests), error)
      await assert.rejects(checkSlot(slot, files, tests, signal), /CHECK_PC_APPROVAL_REQUIRED/)
      await assert.rejects(
        checkSlot(slot, files, tests, signal, undefined, 'bot-precheck', undefined, suiteHash(files, tests)),
        /CHECK_PC_APPROVAL_REQUIRED/,
      )
      await assert.rejects(
        checkSlot(slot, files, tests, signal, undefined, undefined, undefined, suiteHash([], tests)),
        /CHECK_INPUT_CHANGED/,
      )
    } finally {
      if (original === undefined) delete process.env[env]
      else process.env[env] = original
    }
  }
})

test('V38 suite validation pins ten independent inputs and rejects edits, commands and missing consent', async (t) => {
  const { dir } = await fixture(t)
  const file = join(dir, 'suite.json')
  const run = (...args: string[]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [join(import.meta.dirname, '..', 'tools', 'benchmark.ts'), '--suite', file, ...args],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 },
      ),
    )
  const kinds = ['wrong-expectation', 'missing-test', 'multi-file', 'legacy-failure', 'conflict']
  const cases = Array.from({ length: 10 }, (_, i) => ({
    name: 'task-' + i,
    goal: 'redacted goal',
    sourceCommit: 'a'.repeat(40),
    kind: kinds[i] ?? 'bug',
    files: [
      { path: 'a.js', content: 'export const n = ' + i },
      { path: 'b.js', content: 'export const b = 1' },
    ],
    solution: [
      { path: 'a.js', content: 'export const n = 22' },
      { path: 'b.js', content: 'export const b = 3' },
    ],
    tests: [{ path: 'a.test.js', content: "throw Error('must not run')" }],
    holdout: [{ path: 'b.test.js', content: "throw Error('private')" }],
    targets: ['price'],
    ...(i === 4 ? { saved: { path: 'a.js', content: 'export const n = 11' } } : {}),
  }))
  const save = (rows: unknown[]) => writeFile(file, JSON.stringify({ version: 1, cases: rows }))
  await save(cases)
  const a = run()
  assert.equal(a.executed, false)
  assert.equal(a.cases.length, 10)
  assert.equal(JSON.stringify(a).includes('private'), false)
  assert.equal(run().suiteDigest, a.suiteDigest)
  assert.throws(() => run('--mode', 'mixed'), /EXPLICIT_LOGIN_CONSENT_REQUIRED/)
  cases[1].files[0].content += '\n'
  await save(cases)
  assert.notEqual(run().suiteDigest, a.suiteDigest)
  assert.throws(() => run('--approve-suite', a.suiteDigest), /SUITE_APPROVAL_MISMATCH/)
  for (const bad of [cases.slice(1), [{ ...cases[0], command: 'execute' }, ...cases.slice(1)]]) {
    await save(bad)
    assert.throws(() => run(), /INVALID_BUG_SUITE/)
  }
})

for (const adapter of [
  {
    name: 'pytest',
    registered: process.env.DAYDREAM_PYTEST_PYTHON,
    source: 'price.py',
    tests: 'test_price.py',
    test: 'from price import total\ndef test_price():\n    assert total == 2\n',
    prefix: 'total = ',
  },
  {
    name: 'vitest',
    registered: process.env.DAYDREAM_VITEST_CLI,
    source: 'price.ts',
    tests: 'price.vitest.test.ts',
    test: "import { expect, test } from 'vitest'\nimport { total } from './price'\ntest('price', () => expect(total).toBe(2))\n",
    prefix: 'export const total = ',
  },
]) {
  test(
    'DEV-07 registered ' + adapter.name + ' executes isolated base, candidate and post-apply, then Undo',
    { skip: win.skip || !adapter.registered },
    async (t) => {
      const { Engine, inspectInput } = await import('../daemon/engine.ts')
      const { Store } = await import('../daemon/store.ts')
      const root = await mkdtemp(join(import.meta.dirname, 'check-e2e-'))
      const [home, dir, registry] = ['home', 'work', 'registry'].map((p) => join(root, p))
      for (const folder of [home, dir, registry]) await mkdir(folder)
      const source = join(dir, adapter.source)
      const before = adapter.prefix + '1\n',
        after = adapter.prefix + '2\n'
      await writeFile(source, before)
      await writeFile(join(dir, adapter.tests), adapter.test)
      const selection = { dir, base: 'current' as const, files: [adapter.source], tests: [adapter.tests] }
      const store = new Store(home)
      const engine = new Engine(
        store,
        home,
        async () => ({ summary: 'update', edits: [{ path: adapter.source, content: after }] }),
        registry,
      )
      t.after(async () => {
        await engine.stop()
        engine.close()
        store.close()
        await rm(root, { recursive: true, force: true })
      })
      const run = store.create(randomUUID(), {
        ...selection,
        recipe: 'single',
        goal: 'fix price',
        allowSend: true,
        scope: 'applicable',
        expectedHash: (await inspectInput(home, selection)).baseHash,
      })
      engine.start(run)
      const deadline = Date.now() + 60000
      let approvals = 0
      while (engine.slots.has(run.id)) {
        const r = store.get(run.id)
        if (r.state === 'waiting_tool_approval' && r.tool) {
          const tool = r.tool
          assert.equal(tool.sensitive, true)
          assert.ok(tool.command.join(' ').includes(adapter.tests))
          assert.equal(await readFile(source, 'utf8'), before)
          store.tx(() => engine.decide(tool.id, r.stateVersion, tool.fingerprint, 'allow_once'))
          engine.signalDecision(run.id, 'allow_once')
          approvals++
        }
        assert.ok(Date.now() < deadline, r.phase)
        await delay(20)
      }
      const r = store.get(run.id)
      assert.equal(r.state, 'waiting_approval', JSON.stringify([r.reason, r.check]))
      assert.equal(approvals, 1)
      assert.equal(r.check.fixed?.length, 1)
      assert.equal(await readFile(source, 'utf8'), before)
      const applied = await engine.writer.apply(randomUUID(), run.id, {
        generation: r.review!.generation,
        reviewHash: r.review!.reviewHash,
        stateVersion: r.stateVersion,
        postTest: true,
      })
      assert.equal(applied.state, 'applied', applied.problem)
      assert.equal(applied.postTest, 'passed')
      assert.equal(await readFile(source, 'utf8'), after)
      const undone = await engine.writer.restore(randomUUID(), applied.id, 'undo', {
        version: applied.version,
      })
      assert.equal(undone.state, 'undone')
      assert.equal(await readFile(source, 'utf8'), before)
    },
  )
}

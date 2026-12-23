// Deliberately outside the quick suite. Run with node --test tools/v49.test.ts.
// Use node tools/v49.test.ts --report to also refresh the local evidence file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Engine, inspectInput } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'

const count = 20
const holdMs = 3100
const initial = 'export const n = 0\n'
const final = 'export const n = 1\n'

// OpenRead grants read sharing only. All original files remain readable to
// review guards, but a TxF write must hit a sharing violation until disposal.
const lockScript = `
$ErrorActionPreference='Stop'
$handles=@{}
try {
  foreach ($file in [IO.Directory]::GetFiles($env:AC_V49_ROOT,'unit-*.mjs')) {
    $handles[[IO.Path]::GetFileName($file)]=[IO.File]::OpenRead($file)
  }
  [Console]::WriteLine($handles.Count)
  while ($null -ne ($name=[Console]::ReadLine())) {
    if (!$handles.ContainsKey($name)) {throw 'Unexpected file'}
    $handles[$name].Dispose()
    $handles.Remove($name)
  }
} finally {
  foreach ($h in $handles.Values) {$h.Dispose()}
}
`

test(
  'V49 · 20 Windows sharing conflicts, each under 15s, aggregate over 60s, one receipt',
  { skip: process.platform !== 'win32' || process.arch !== 'x64' },
  async (t) => {
    const root = await mkdtemp(join(import.meta.dirname, 'ac-v49-'))
    const [home, registry, dir] = ['home', 'owners', 'work'].map((p) => join(root, p))
    for (const p of [home, registry, dir]) await mkdir(p)
    const files = Array.from({ length: count }, (_, i) => 'unit-' + String(i).padStart(2, '0') + '.mjs')
    for (const name of files) await writeFile(join(dir, name), initial)
    const tests = ['units.test.mjs']
    await writeFile(
      join(dir, tests[0]),
      [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        ...files.map((f, i) => 'import {n as x' + i + "} from './" + f + "'"),
        "test('sum',()=>assert.equal(" + files.map((_, i) => 'x' + i).join('+') + ',' + count + '))',
      ].join('\n'),
    )
    const db = new Store(home)
    const engine = new Engine(
      db,
      home,
      async () => ({ summary: 'V49', edits: files.map((path) => ({ path, content: final })) }),
      registry,
    )
    const timers: NodeJS.Timeout[] = []
    let cleanup = async () => {}
    t.after(async () => {
      for (const timer of timers) clearTimeout(timer)
      await cleanup()
      await engine.stop()
      engine.close()
      db.close()
      await rm(root, { recursive: true, force: true })
    })
    const selected = { dir, files, tests, base: 'current' as const }
    const input = {
      ...selected,
      expectedHash: (await inspectInput(home, selected)).baseHash,
      goal: 'V49',
      recipe: 'single' as const,
      scope: 'applicable' as const,
      allowSend: true as const,
    }
    const key = randomUUID()
    const id = db.claim(key, 'run', dir, input, () => db.create(key, input)).receipt.runId
    engine.start(db.get(id))
    const deadline = Date.now() + 60_000
    while (engine.slots.has(id)) {
      const r = db.get(id)
      if (r.state === 'waiting_tool_approval' && r.tool) {
        const tool = r.tool
        db.claim(randomUUID(), 'decide', tool.id, {}, () =>
          engine.decide(tool.id, r.stateVersion, tool.fingerprint, 'allow_once'),
        )
        engine.signalDecision(id, 'allow_once')
      }
      assert(Date.now() < deadline, 'Preparation timeout')
      await wait(20)
    }
    const ready = db.get(id)
    assert.equal(ready.state, 'waiting_approval', JSON.stringify([ready.phase, ready.reason, ready.check]))
    assert.equal(ready.review!.changed.length, count)
    const system = process.env.SystemRoot!
    const lock = spawn(
      join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', lockScript],
      { env: { SystemRoot: system, AC_V49_ROOT: dir }, windowsHide: true, stdio: 'pipe' },
    )
    const closed = once(lock, 'close')
    let stderr = ''
    lock.stderr.on('data', (chunk) => (stderr += chunk))
    cleanup = async () => {
      lock.stdin.end()
      await closed
    }
    const [open] = await Promise.race([
      once(lock.stdout, 'data'),
      closed.then(() => assert.fail('Lock failed ' + stderr)),
    ])
    assert.equal(Number(open.toString()), count)
    const starts = new Map<string, string>()
    const samples: { path: string; ms: number; attempts: number }[] = []
    let previous = 0,
      attempts = 0
    const writer = engine.writer
    writer.boundary = (phase, receiptId) => {
      if (phase === 'pending') previous = performance.now()
      if (phase === 'write_intent') {
        const op = writer.journal(receiptId).operations.find((o) => o.intent)!
        const { path, identity } = op.intent!.before
        if (!starts.has(path)) {
          starts.set(path, identity)
          timers.push(setTimeout(() => lock.stdin.write(path + '\n'), holdMs))
        }
        assert.equal(identity, starts.get(path))
      }
      if (phase === 'effect_confirmed') {
        const r = writer.journal(receiptId)
        const path = r.operations[r.completed - 1].before.path
        const now = performance.now()
        samples.push({ path, ms: Math.round(now - previous), attempts: r.attempts - attempts })
        console.log(path, samples.at(-1)!.attempts, 'attempts', samples.at(-1)!.ms, 'ms')
        previous = now
        attempts = r.attempts
      }
    }
    const started = performance.now()
    const result = await writer.apply(randomUUID(), id, {
      stateVersion: ready.stateVersion,
      generation: ready.review!.generation,
      reviewHash: ready.review!.reviewHash,
      postTest: false,
    })
    const elapsedMs = Math.round(performance.now() - started)
    lock.stdin.end()
    assert.equal((await closed)[0], 0, stderr)
    assert.equal(result.state, 'applied', result.problem)
    assert.deepEqual(db.keys('receipt'), [result.id])
    assert.equal(result.completed, count)
    assert.equal(samples.length, count)
    assert.equal(starts.size, count)
    assert(elapsedMs > 60_000)
    for (const { path, ms, attempts } of samples) {
      assert(attempts > 1 && ms < 15_000 && ms >= holdMs, JSON.stringify({ path, ms, attempts }))
      assert.equal(await readFile(join(dir, path), 'utf8'), final)
    }
    assert.equal(db.keys('effect').length, count)
    const report = {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      elapsedMs,
      holdMs,
      total: result.total,
      attempts: result.attempts,
      receipts: db.keys('receipt').length,
      maxMs: Math.max(...samples.map((s) => s.ms)),
      samples,
    }
    console.log(JSON.stringify(report))
    if (process.argv.includes('--report')) {
      const evidence = join(import.meta.dirname, '../evidence')
      await mkdir(evidence, { recursive: true })
      await writeFile(join(evidence, '6-v49.json'), JSON.stringify(report, null, 2) + '\n')
    }
  },
)

// Exercise the actual PC snapshot endpoint and browser merger in process.
// Never start the user's daemon, launch a CLI, or bind a network listener.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { setTimeout as pause } from 'node:timers/promises'

const { values } = parseArgs({ options: {
  runs: { type: 'string', default: '1000' },
  cycles: { type: 'string', default: '500' },
  interval: { type: 'string', default: '0' },
} })
function integer(key, min, max) {
  const n = Number(values[key])
  if (!/^\d+$/.test(values[key]) || !Number.isSafeInteger(n) || n < min || n > max)
    throw Error(`--${key} must be an integer in ${min}..${max}`)
  return n
}
const count = integer('runs', 1, 10000)
const cycles = integer('cycles', 20, 100000)
const interval = integer('interval', 0, 60000)
for (const name of Object.keys(process.env))
  if (/^(AC_|DAYDREAM_)/.test(name)) delete process.env[name]
process.env.AC_V43_LIVE = 'off'
const { mobileFixture } = await import('../test/fixtures/mobile.ts')
const { readSnapshot } = await import('../web/run-events.js')
const { sha } = await import('../shared/local.ts')
const { store, pc, dir, close } = await mobileFixture()
try {
  const create = () => store.create(randomUUID(), {
    dir, files:['total.mjs'], tests:[], base:'current', goal:'Synthetic snapshot workload',
    expectedHash:sha('example'), recipe:'single', scope:'proposal_only', allowSend:true,
  }).id
  const ids = store.tx(() => Array.from({length:count}, create))
  const timings = []
  let idle = 0, changed = 0, fallbacks = 0, compared = 0, bytes = 0, idleBytes = 0, initialBytes
  const request = async (path) => {
    const res = await pc.inject({ method:'GET', url:'/api'+path,
      headers:{ host:'127.0.0.1:8765', 'x-canvas':'local-test' } })
    assert.equal(res.statusCode, 200)
    return res
  }
  const get = async (path) => {
    const res = await request(path)
    const page = res.json()
    const size = res.rawPayload.length
    if (initialBytes === undefined) initialBytes = size
    else {
      bytes += size
      if (page.runs) fallbacks++
      else if (page.changes.length) changed++
      else { idle++; idleBytes += size }
    }
    return page
  }
  let snapshot = await readSnapshot(get)
  assert.equal(snapshot.runs.length, count)
  const begin = performance.now()
  const before = process.memoryUsage().rss
  let peak = before
  for (let i = 1; i <= cycles; i++) {
    if (interval) await pause(interval)
    // Simulate new runs, an event backlog, then a connection to a fresh daemon.
    if (i % 100 === 3) ids.push(store.tx(create))
    if (i % 100 === 7) store.tx(() => {
      for (let j = 1; j <= 201; j++) store.step(ids[0], { phase:'backlog-' + j })
    })
    if (i % 100 === 13) snapshot.snapshotEpoch = 'previous-daemon'
    if (i % 4 === 0) store.advance(ids[i % ids.length], { phase:'cycle-' + i })
    const start = performance.now()
    snapshot = await readSnapshot(get, snapshot)
    timings.push(performance.now() - start)
    if (i % 50 === 0 || i === cycles || [3, 7, 13].includes(i % 100)) {
      const direct = (await request('/runs/snapshot')).json()
      assert.equal(snapshot.cursor, direct.cursor)
      assert.equal(snapshot.snapshotEpoch, direct.epoch)
      assert.equal(snapshot.runs.length, ids.length)
      assert.ok(JSON.stringify(snapshot.runs) === JSON.stringify(direct.runs), 'Divergent run list at cycle ' + i)
      compared++
    }
    peak = Math.max(peak, process.memoryUsage().rss)
  }
  const expected = (offset) => Math.floor((cycles - offset) / 100) + 1
  assert.equal(fallbacks, expected(7) + expected(13))
  assert.equal(idle + changed + fallbacks, cycles)
  assert.ok(idle > 0 && changed > 0 && idleBytes / idle < initialBytes)
  timings.sort((a,b) => a-b)
  console.log(JSON.stringify({
    workload:'isolated-pc-snapshots', initialRuns:count, finalRuns:ids.length, cycles, intervalMs:interval,
    idle, changed, fallbacks, fullComparisons:compared, initialBytes, meanIdleBytes:Math.round(idleBytes / idle),
    totalPollBytes:bytes, p95Ms:+timings[Math.ceil(timings.length * 0.95)-1].toFixed(2),
    elapsedMs:Math.round(performance.now()-begin), rssMiB:[before, peak, process.memoryUsage().rss].map(n=>Math.round(n/1048576)),
  }, null, 2))
} finally {
  await close()
}

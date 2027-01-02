// Validate the short-run dataset, then emit medians and maxima in Markdown.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const filename = process.argv[2] ?? 'samples.json'
assert.match(filename,/^samples(?:-initial|-\d+)?\.json$/)
const data = JSON.parse(readFileSync(new URL(filename, import.meta.url), 'utf8'))
assert.equal(data.mode, 'short')
assert.equal(data.samples.length, 12)
assert.deepEqual([data.settings.nodes,data.settings.wires,data.settings.history,data.settings.rounds],[100,50,1000,40])
const memory = (sample, key) => sample[key].privateWorkingSetBytes
const round = (n, digits=1) => n.toFixed(digits)
function stats(rows, read, factor=1, precision=1) {
  const values = rows.map(read).filter(Number.isFinite).sort((a,b)=>a-b)
  return values.length !== 3 ? '미측정' : [values[1],values[2]].map(x => round(x/factor,precision)).join(' / ')
}
console.log('| 패널 | 표시 후 전용 MiB | 빈 창 대비 증가 MiB | 유휴 CPU % | 재생 CPU % | 재생 ms | 프레임 p95 ms |')
console.log('|---:|---:|---:|---:|---:|---:|---:|')
for (const count of [0,1,4,8]) {
  const rows = data.samples.filter(row => row.panes === count)
  assert.deepEqual(rows.map(row => row.repeat), [1,2,3])
  for (const row of rows) {
    assert.equal(row.intervalsMs.length, data.settings.rounds)
    assert.equal(row.updatesMs.length, data.settings.rounds)
    assert.equal(row.intervalsMs.toSorted((a,b) => a-b)[37], row.frameP95ms)
    assert.ok(row.idle.ms >= data.settings.idleMs * 0.95)
    assert.ok(row.replayMs > 0)
    if (count) assert.ok(row.bytes > 0)
    else assert.equal(row.bytes, 0)
  }
  console.log('| ' + [
    count,stats(rows, r => memory(r,'loaded'), 2 ** 20),
    stats(rows, r => memory(r,'loaded') === null || memory(r,'blank') === null
      ? null : memory(r,'loaded') - memory(r,'blank'), 2 ** 20),
    stats(rows, r => r.idle.cpuSystemPct,1,3),stats(rows,r=>r.active.cpuSystemPct,1,3),
    stats(rows, r => r.replayMs),stats(rows, r => r.frameP95ms),
  ].join(' | ') + ' |')
}

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { observe } from './baseline.mjs'

const golden = JSON.parse(readFileSync(new URL('./v1.0.0.json', import.meta.url), 'utf8'))
const descriptions = {
  U1: 'UTF-16 slices and 24 KiB serialized UTF-8 limit',
  U2: 'strict field presence and PC-paid provider boundary',
  U3: 'integer costs and canonical rate ordering',
  U4: 'NFC path collisions and graph semantics',
  U5: 'review provenance, duplicates and conflicting votes',
  U6: 'cron OR, Sunday aliases, DST gap and repeated hour',
  U7: 'dispatched calls, retry attempts, follow-ups and consultations',
  U8: 'raw transport digest and normalized request digest',
  U9: 'stale terminal frame, UTF-8 split, repeated input and durable receipt',
}

assert.equal(golden.format, 1)
assert.deepEqual(Object.keys(golden.cases), Object.keys(descriptions))
for (const [id, title] of Object.entries(descriptions)) {
  test(id + ' ' + title, { timeout: 15000 }, async () => {
    const { input, expected } = golden.cases[id]
    const actual = await observe[id](structuredClone(input))
    assert.deepEqual(actual, expected)
  })
}

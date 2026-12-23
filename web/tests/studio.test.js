import test from 'node:test'
import assert from 'node:assert/strict'
import { canExport, transferLine } from '../studio.js'
test('studio handoff stays on one line without terminal or bidi control sequences', () => {
  assert.equal(transferLine('안녕\r\n다음\t작업\u001b[200~\u0007\u202e'), '안녕 다음 작업 [200~')
  assert.throws(() => transferLine('  \r\n'))
  assert.throws(() => transferLine('x'.repeat(2049)))
  for (const cmd of [
    ' /login',
    '!dir',
    '@secrets',
    '\\go',
    'api_key=abcdefghijk',
    'Bearer abcdefghijklmnopqrst',
    '-----BEGIN PRIVATE KEY-----',
  ])
    assert.throws(() => transferLine(cmd))
})
test('local-only and automated workflow output has no export action', () => {
  assert.equal(canExport({ input: {} }), true)
  for (const value of [
    { localOnly: true },
    { localInference: true },
    { automation: {} },
    { botId: 'abc' },
    { graph: { localOnly: true } },
  ])
    assert.equal(canExport({ input: value }), false)
})

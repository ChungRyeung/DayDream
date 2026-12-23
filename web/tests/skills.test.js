import test from 'node:test'
import assert from 'node:assert/strict'
import { review, selectedLinks } from '../skills.js'

test('skill links include only checked recipients and the corresponding private guidance', () => {
  const input = new FormData()
  input.set('extra-claude', 'archived')
  assert.throws(() => selectedLinks(input))
  input.append('provider', 'codex')
  input.append('provider', 'ollama')
  input.set('extra-ollama', '  won only  ')
  assert.deepEqual(selectedLinks(input), [
    { provider: 'codex', instruction: '' },
    { provider: 'ollama', instruction: 'won only' },
  ])
})

test('skill review displays permission delta, affected role, prior release and a separate conflict confirmation', () => {
  const value = '<img src=x onerror="test">'
  const row = {
    info: {
      name: value,
      version: '3',
      models: [],
      permissions: ['read'],
      tools: [],
      mcp: [],
      fingerprint: '123',
    },
    source: value,
    revision: 3,
    instructions: value,
    links: [{ provider: 'ollama', instruction: value }],
  }
  const html = review({
    action: 'update',
    dir: value,
    proposed: row,
    previous: { ...row, revision: 2 },
    restorePoint: 2,
    added: ['read', 'MCP · Git'],
    impact: [{ kind: '실행', subject: value, role: 'review', provider: 'ollama' }],
    conflicts: [{ source: value, id: 'test' }],
  })
  for (const item of [
    '현재 버전 r2',
    '변경 후 · r3',
    'MCP · Git',
    'review · Ollama',
    'name="consent"',
    'name="conflict"',
    '&lt;img',
  ])
    assert.ok(html.includes(item), item)
  assert.ok(!html.includes('<img'))
})

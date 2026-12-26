import test from 'node:test'
import assert from 'node:assert/strict'
import { changePreview, compactNotes, fileRows, gitChoices, preserveEol } from '../project-workspace.js'

test('Workspace context deduplicates whole notes and compares UTF-8 sizes, leaving originals intact', () => {
  const notes = ['배송비 한 번', '배송비 한 번', '배송비 한 번 더 확인']
  const result = compactNotes(notes)
  assert.equal(result.before, notes.join('\n\n'))
  assert.equal(result.after, '배송비 한 번\n\n배송비 한 번 더 확인')
  assert.equal(result.saved, Buffer.byteLength('배송비 한 번\n\n'))
})
test('Workspace editor preserves line endings including terminal newline and rejects mixed EOL', () => {
  assert.equal(preserveEol('a\r\n', 'b\nc\n'), 'b\r\nc\r\n')
  assert.equal(preserveEol('a\nb', 'c\nd'), 'c\nd')
  assert.throws(() => preserveEol('a\r\nb\n', 'c'))
})
test('Git version choices exclude prunable and unborn sources and comparison escapes selected code', () => {
  const version = { source: 'choice', commit: 'a'.repeat(40) }
  const choices = gitChoices({
    branches: [
      { ...version, name: 'test' },
      { ...version, commit: '0'.repeat(40) },
    ],
    trees: [
      { ...version, dir: 'worktree' },
      { ...version, prunable: true },
    ],
  })
  assert.equal(choices.length, 2)
  assert.match(choices[1].title, /Worktree · HEAD/)
  const html = changePreview('same\nold\nfoo', 'same\n<script>\nfoo')
  assert.doesNotMatch(html, /<script>|same|foo/)
  assert.match(html, /&lt;script&gt;/)
  assert.match(html, /2행부터/)
})
test('Project path filters use literal words, preserve the full count, and limit rendered results', () => {
  const rows = ['src/order.ts', 'src/Order.css', 'test/order.ts'].map((path) => ({ path }))
  assert.deepEqual(fileRows(rows, 'srC  order', 1), { total: 2, rows: [rows[0]] })
  assert.equal(fileRows(rows, '*').total, 0)
})

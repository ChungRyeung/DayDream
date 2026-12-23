import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { mergeTrees } from '../daemon/merge.ts'

async function folder(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-merge-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let seq = 0
  return () => join(dir, String(++seq))
}
const file = (content: string, path = 'src/한글 파일.ts') => ({ path, content })

test('preserve a user BOM, CRLF and missing final newline while combining adjacent edits', async (t) => {
  const next = await folder(t)
  const base = [file('a\nb\nc\n')]
  const ours = [file('\uFEFFa\r\nuser\r\nc')]
  const candidate = [file('a\nb\nmodel\n')]
  const result = await mergeTrees(base, ours, candidate, next())
  assert.deepEqual(result.files, [file('\uFEFFa\r\nuser\r\nmodel')])
  assert.deepEqual(result.changed, ['src/한글 파일.ts'])
  assert.match(result.patch, /\+model/)
  assert.doesNotMatch(result.patch, /\+user/)
})
test('merge-file combines a separate inserted user line and model edit but fails closed on a conflict', async (t) => {
  const next = await folder(t)
  const base = [file('aa\nbb\ncc\ndd\n')]
  const ours = [file('insert\naa\nbb\ncc\ndd\n')]
  const candidate = [file('aa\nbb\ncc\nmodel\n')]
  assert.deepEqual((await mergeTrees(base, ours, candidate, next())).files, [
    file('insert\naa\nbb\ncc\nmodel\n'),
  ])
  await assert.rejects(mergeTrees(base, [file('aa\nbb\ncc\nmine\n')], candidate, next()), /MERGE_CONFLICT/)
})
test('adds, deletes, identical changes and conflicting local edits are distinct', async (t) => {
  const next = await folder(t)
  const before = [file('old')]
  const after = [file('new')]
  await assert.rejects(mergeTrees([], before, after, next()), /MERGE_CONFLICT/)
  await assert.rejects(mergeTrees(before, after, [], next()), /MERGE_CONFLICT/)
  await assert.rejects(mergeTrees(before, [], after, next()), /MERGE_CONFLICT/)
  assert.deepEqual(await mergeTrees([], after, after, next()), { files: after, changed: [], patch: '' })
  const moved = [file('old', 'new.ts')]
  const result = await mergeTrees(before, before, moved, next())
  assert.deepEqual(result.changed, ['new.ts', before[0].path])
  assert.deepEqual(result.files, moved)
  assert.match(result.patch, /deleted file mode/)
  assert.match(result.patch, /new file mode/)
  const existing = next()
  await mkdir(existing)
  await assert.rejects(mergeTrees([], [], moved, existing), /EEXIST/)
  await assert.rejects(mergeTrees([], [], [file('binary\0')], next()), /INVALID_TEXT/)
})

test('a long Windows scratch path does not leak into the reviewed patch', async (t) => {
  const next = await folder(t)
  const parent = join(next(), '장'.repeat(94), 'deep '.repeat(19) + 'path')
  await mkdir(parent, { recursive: true })
  const old = [file('before\n')]
  const result = await mergeTrees(old, old, [file('after\n')], join(parent, 'merge'))
  assert.match(result.patch, /^diff --git a\/src\/한글 파일\.ts b\/src\/한글 파일\.ts/m)
  assert.doesNotMatch(result.patch, /deep|장장/)
})

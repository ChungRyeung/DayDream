import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { join } from 'node:path'
import { mkdtemp, readFile, readdir, writeFile, chmod, rename, unlink, mkdir, rm } from 'node:fs/promises'
import { exportFile } from '../daemon/export.ts'
import { preflight, readDisk, replaceDisk, type DiskFile } from '../daemon/effects.ts'

const windows = { skip: process.platform !== 'win32' || process.arch !== 'x64' }
const noop = async () => {}
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(import.meta.dirname, '교체 검증-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'src'))
  const path = 'src/수량 함수.ts'
  const target = join(dir, path)
  return { dir, path, target }
}

test('Windows staged identities match actual create, replace, empty file and delete', windows, async (t) => {
  const { dir, path, target } = await fixture(t)
  const absent = await readDisk(dir, path)
  assert.equal(absent.content, null)
  let current = absent
  for (const value of ['\uFEFFconst 한글 = 3\r\n', 'const total=42\n', '', null]) {
    let proposal: DiskFile | undefined
    let calls = 0
    const actual = await replaceDisk(
      dir,
      current,
      value,
      async () => {
        calls++
        assert.deepEqual(await readDisk(dir, path), current)
      },
      (p) => {
        proposal = p
      },
    )
    assert.deepEqual(actual, proposal)
    assert.deepEqual(actual, await readDisk(dir, path))
    assert.equal(calls, 2)
    if (value !== null) assert.equal(await readFile(target, 'utf8'), value)
    current = actual
  }
  assert.deepEqual(current, absent)
  assert.deepEqual(await readdir(join(dir, 'src')), [])
})

test(
  'same bytes in a recreated file, a read-only file and changed parent identity block writes',
  windows,
  async (t) => {
    const { dir, path, target } = await fixture(t)
    const absent = await readDisk(dir, path)
    await rename(join(dir, 'src'), join(dir, 'elsewhere'))
    await mkdir(join(dir, 'src'))
    await assert.rejects(replaceDisk(dir, absent, 'unwanted', noop, noop), /DISK_CHANGED/)
    await writeFile(target, 'original')
    const before = await readDisk(dir, path)
    await unlink(target)
    await writeFile(target, 'original')
    await assert.rejects(replaceDisk(dir, before, 'unwanted', noop, noop), /DISK_CHANGED/)
    const fresh = await readDisk(dir, path)
    await chmod(target, 0o444)
    try {
      await assert.rejects(replaceDisk(dir, fresh, 'unwanted', noop, noop), /READ_ONLY/)
    } finally {
      await chmod(target, 0o666)
    }
    assert.equal(await readFile(target, 'utf8'), 'original')
    await assert.rejects(readDisk(dir, '../elsewhere.txt'), /UNSAFE_PATH/)
    await assert.rejects(readDisk(dir, '.git/config'), /SECRET_DETECTED/)
  },
)

test(
  'failed intent persistence or a late guard failure leaves bytes and file ID untouched',
  windows,
  async (t) => {
    const { dir, path, target } = await fixture(t)
    await writeFile(target, 'old')
    const before = await readDisk(dir, path)
    await assert.rejects(
      replaceDisk(dir, before, 'new', noop, () => {
        throw new Error('SQLITE_IOERR')
      }),
      /SQLITE_IOERR/,
    )
    assert.deepEqual(before, await readDisk(dir, path))
    let calls = 0
    await assert.rejects(
      replaceDisk(
        dir,
        before,
        'new',
        async () => {
          if (++calls === 2) throw new Error('BRANCH_CHANGED')
        },
        () => assert.fail('no durable effect should have been scheduled'),
      ),
      /BRANCH_CHANGED/,
    )
    assert.deepEqual(before, await readDisk(dir, path))
    assert.equal((await readdir(join(dir, 'src'))).length, 1)
  },
)

test(
  'an unapproved late writer cannot replace the source or be overwritten by a create',
  windows,
  async (t) => {
    const { dir, path, target } = await fixture(t)
    const absent = await readDisk(dir, path)
    let guardCount = 0
    await assert.rejects(
      replaceDisk(
        dir,
        absent,
        'new',
        async () => {
          if (++guardCount === 2) await writeFile(target, 'external', { flag: 'wx' })
        },
        noop,
      ),
      /DISK_CHANGED/,
    )
    assert.equal(await readFile(target, 'utf8'), 'external')
    const before = await readDisk(dir, path)
    guardCount = 0
    const result = await replaceDisk(
      dir,
      before,
      'reviewed',
      async () => {
        if (++guardCount === 2) await assert.rejects(writeFile(target, 'other'), { code: 'EBUSY' })
      },
      noop,
    )
    assert.equal(result.content, 'reviewed')
  },
)
test('reject a custom user-only ACL before changing any file in a batch', windows, async (t) => {
  const { dir, path, target } = await fixture(t)
  await writeFile(target, 'unchanged')
  const restricted = join(dir, 'custom.json')
  await exportFile({
    kind: 'backup',
    destination: restricted,
    data: '{}',
    roots: [],
    home: join(dir, 'private'),
  })
  await assert.rejects(preflight(dir, [await readDisk(dir, path), await readDisk(dir, 'custom.json')]), {
    code: 'UNSAFE_FILE_ATTRIBUTES',
  })
  assert.equal(await readFile(target, 'utf8'), 'unchanged')
})

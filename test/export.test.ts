import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readdir, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportFile } from '../daemon/export.ts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ac-export-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'daemon')
  const project = join(root, '코드')
  const out = join(root, '코드 결과')
  for (const folder of [home, project, out]) await mkdir(folder)
  const destination = join(out, '후보.patch')
  const input = {
    home,
    roots: [project],
    destination,
    kind: 'patch' as const,
    data: '# Base 012345\n+예시\n',
  }
  return { root, home, project, out, input }
}

test('export verifies UTF-8 bytes and refuses concurrent overwrite', async (t) => {
  const { input, out } = await fixture(t)
  const results = await Promise.allSettled([exportFile(input), exportFile(input)])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.match(String(results.find((r) => r.status === 'rejected')?.reason), /EXPORT_EXISTS/)
  assert.equal(
    results.find((r) => r.status === 'fulfilled')?.value.hash,
    createHash('sha256').update(input.data).digest('hex'),
  )
  await assert.rejects(exportFile({ ...input, data: 'different' }), /EXPORT_EXISTS/)
  assert.equal(await readFile(input.destination, 'utf8'), input.data)
  const report = await exportFile({
    ...input,
    kind: 'report',
    data: '{}',
    destination: join(out, 'report.json'),
  })
  assert.equal(await readFile(report.destination, 'utf8'), '{}')
})

test('export stays outside original and host folders, validates name and kind', async (t) => {
  const { input, home, project, out } = await fixture(t)
  for (const dir of [home, project]) {
    await assert.rejects(exportFile({ ...input, destination: join(dir, 'f.diff') }), /EXPORT_PROTECTED/)
    assert.deepEqual(await readdir(dir), [])
  }
  for (const name of ['NUL.patch', 'f:alt.patch', 'f.exe', 'f.json']) {
    await assert.rejects(
      exportFile({ ...input, destination: join(out, name) }),
      /UNSAFE_PATH|EXPORT_EXTENSION/,
    )
  }
  await assert.rejects(exportFile({ ...input, kind: 'report' }), /EXPORT_EXTENSION/)
  assert.deepEqual(await readdir(out), [])
})

test('export rejects a junction to a protected folder', async (t) => {
  const { input, out, project } = await fixture(t)
  const alias = join(out, 'alias')
  try {
    await symlink(project, alias, 'junction')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Sandbox cannot create junctions')
    throw err
  }
  await assert.rejects(exportFile({ ...input, destination: join(alias, 'f.diff') }), /UNSAFE_PATH/)
  await assert.rejects(
    exportFile({ ...input, kind: 'backup', data: '{}', destination: join(alias, 'backup.json') }),
    /UNSAFE_PATH/,
  )
  assert.deepEqual(await readdir(project), [])
})

test(
  'V51: backup export protects the file with a user-only ACL before writing and never overwrites',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { input, out, home, project } = await fixture(t)
    const data = JSON.stringify({ before: '배송비 1회\n'.repeat(4096), prior: null })
    const backup = { ...input, data, kind: 'backup' as const, destination: join(out, '백업 자료.json') }
    for (const destination of [join(home, 'x.json'), join(project, 'x.json')])
      await assert.rejects(exportFile({ ...backup, destination }), /EXPORT_PROTECTED/)
    await assert.rejects(exportFile({ ...backup, destination: join(out, 'wrong.patch') }), /EXPORT_EXTENSION/)
    await assert.rejects(exportFile({ ...backup, data: 'broken' }), /EXPORT_INVALID_DATA/)
    assert.deepEqual(await readdir(out), [])
    const result = await exportFile(backup)
    const system = process.env.SystemRoot ?? 'C:\\Windows'
    const exe = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const acl = execFileSync(
      exe,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        String.raw`
    $ErrorActionPreference='Stop'
    $acl=[IO.File]::GetAccessControl($env:CHECK_BACKUP)
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $id=[Security.Principal.SecurityIdentifier]
    $rules=$acl.GetAccessRules($true,$true,$id)
    $acl.AreAccessRulesProtected -and $acl.GetOwner($id) -eq $sid -and
      $rules.Count -eq 1 -and $rules[0].IdentityReference -eq $sid -and
      $rules[0].AccessControlType -eq 'Allow' -and $rules[0].FileSystemRights -eq 'FullControl'
  `,
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
        env: { SystemRoot: system, WINDIR: system, CHECK_BACKUP: result.destination },
      },
    )
    assert.equal(acl.trim(), 'True')
    assert.equal(result.hash, createHash('sha256').update(data).digest('hex'))
    await assert.rejects(exportFile({ ...backup, data: '{}' }), /EXPORT_EXISTS/)
    assert.equal(await readFile(result.destination, 'utf8'), data)
  },
)

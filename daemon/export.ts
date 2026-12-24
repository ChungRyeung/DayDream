import { managedWorkRoots } from './attempt-space.ts'
import { createHash } from 'node:crypto'
import { lstat, open, statfs, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative } from 'node:path'
import { approvedPath, checkedDirectory, inside } from './workspace.ts'
import { runManaged } from './runner.ts'

// Create the file with its final, non-inheriting ACL. Tightening a normal
// file after creation would leave a window for another reader to open it.
// Keep the same exclusive handle through ACL verification, flush and readback.
const privateWriter = String.raw`
$ErrorActionPreference='Stop'
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$id=[Security.Principal.SecurityIdentifier]
$acl=[Security.AccessControl.FileSecurity]::new()
# An elevated token may default to the Administrators group as owner.
# Set the current user at creation, before checking this handle or writing bytes.
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true,$false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
$target=[IO.FileInfo]::new($env:AC_BACKUP_PATH)
for ($p=$target.Directory; $p; $p=$p.Parent) {
  if (!$p.Exists -or ($p.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 40 }
}
try{
  $file=[IO.FileStream]::new($target.FullName, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::FullControl,
    [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough, $acl)
}catch{
  if ($target.Exists) {exit 41}
  exit 42
}
try {
  $security=$file.GetAccessControl()
  $rules=$security.GetAccessRules($true,$true,$id)
  if(!$security.AreAccessRulesProtected -or $security.GetOwner($id) -ne $sid -or
    $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or $rules[0].AccessControlType -ne 'Allow' -or
    $rules[0].FileSystemRights -ne 'FullControl') {exit 43}
  $complete=$false
  [Console]::OpenStandardInput().CopyTo($file)
  $file.Flush($true)
  $file.Position=0
  $hash=[Security.Cryptography.SHA256]::Create()
  $actual=[BitConverter]::ToString($hash.ComputeHash($file)).Replace('-','').ToLowerInvariant()
  if ($actual -ne $env:AC_SHA256) {exit 44}
  $complete=$true
} finally {
  if (!$complete -and $file.CanWrite) { $file.SetLength(0) }
  $file.Dispose()
}
`

async function writeBackup(target: string, data: string, hash: string) {
  if (process.platform !== 'win32') throw new Error('EXPORT_ACL_UNAVAILABLE')
  const sys = process.env.SystemRoot ?? 'C:\\Windows'
  const ps = join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = await runManaged(
    ps,
    ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', privateWriter],
    {
      cwd: sys,
      input: data,
      env: { SystemRoot: sys, WINDIR: sys, AC_BACKUP_PATH: target, AC_SHA256: hash },
      timeoutMs: 15000,
      maxBytes: 16384,
    },
  )
  if (result.code === 40) throw new Error('UNSAFE_PATH')
  if (result.code === 41) throw new Error('EXPORT_EXISTS')
  if (result.code === 42) throw new Error('EXPORT_CREATE_FAILED')
  if (result.code === 43) throw new Error('EXPORT_ACL_UNAVAILABLE')
  if (result.code !== 0) throw new Error('EXPORT_VERIFY_FAILED')
}

type ExportInput = {
  destination: string
  kind: 'patch' | 'report' | 'backup'
  data: string
  roots: string[]
  home: string
}

async function checkParent(path: string, blocked: string[]) {
  const parent = await checkedDirectory(path)
  approvedPath(relative(parse(parent).root, parent))
  for (const root of blocked) {
    if (!isAbsolute(root) || inside(root, parent)) throw new Error('EXPORT_PROTECTED')
  }
  const info = await lstat(parent, { bigint: true })
  if (!info.isDirectory()) throw new Error('UNSAFE_PATH')
  return { parent, id: [info.dev, info.ino].join(':') }
}

export async function exportFile({ destination, kind, data, roots, home }: ExportInput) {
  if (!isAbsolute(destination) || /(?:^|[\\/])\.\.?(?:[\\/]|$)|[\\/]$/.test(destination)) {
    throw new Error('UNSAFE_PATH')
  }
  const name = approvedPath(basename(destination))
  if (
    !(
      (kind === 'patch' && /\.(?:patch|diff)$/i.test(name)) ||
      ((kind === 'report' || kind === 'backup') && /\.json$/i.test(name))
    )
  ) {
    throw new Error('EXPORT_EXTENSION')
  }
  if (!data || !data.isWellFormed()) throw new Error('EXPORT_INVALID_DATA')
  const blocked = [home, ...roots,...managedWorkRoots()]
  const { parent, id } = await checkParent(dirname(destination), blocked)
  const target = join(parent, name)
  const bytes = Buffer.from(data)
  const space = await statfs(parent, { bigint: true })
  if (space.bavail * space.bsize < BigInt(bytes.length)) throw new Error('EXPORT_NO_SPACE')
  if ((await checkParent(parent, blocked)).id !== id) throw new Error('EXPORT_PARENT_CHANGED')
  const hash = createHash('sha256').update(bytes).digest('hex')
  if (kind === 'backup') {
    // A preexisting target should never cause a large stdin write to race a
    // failed process startup. FileMode.CreateNew still performs the final check.
    const existing = await lstat(target).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw new Error('EXPORT_CREATE_FAILED')
      return null
    })
    if (existing) throw new Error('EXPORT_EXISTS')
    try {
      JSON.parse(data)
    } catch {
      throw new Error('EXPORT_INVALID_DATA')
    }
    await writeBackup(target, data, hash)
    if ((await checkParent(parent, blocked)).id !== id) throw new Error('EXPORT_PARENT_CHANGED')
    const actual = await lstat(target)
    if (!actual.isFile() || actual.nlink !== 1 || actual.size !== bytes.length)
      throw new Error('EXPORT_CHANGED')
    return { destination: target, hash }
  }

  // Exclusive creation protects an existing file, including a dangling link or
  // another request racing to write the same name. Keep this handle for readback.
  const handle = await open(target, 'wx+', 0o600).catch((err) => {
    throw new Error(err.code === 'EEXIST' ? 'EXPORT_EXISTS' : 'EXPORT_CREATE_FAILED')
  })
  const sameEntry = async () => {
    if ((await checkParent(parent, blocked)).id !== id) return false
    const file = await handle.stat({ bigint: true })
    const entry = await lstat(target, { bigint: true })
    return entry.isFile() && entry.nlink === 1n && entry.dev === file.dev && entry.ino === file.ino
  }
  try {
    if (!(await sameEntry())) throw new Error('EXPORT_CHANGED')
    await handle.writeFile(bytes)
    await handle.sync()
    const content = Buffer.alloc(bytes.length + 1)
    const { bytesRead } = await handle.read(content, 0, content.length, 0)
    if (bytesRead !== bytes.length || !content.subarray(0, bytesRead).equals(bytes) || !(await sameEntry())) {
      throw new Error('EXPORT_CHANGED')
    }
    return { destination: target, hash }
  } catch (err) {
    if (await sameEntry().catch(() => false)) await unlink(target).catch(() => {})
    throw new Error(
      (err as NodeJS.ErrnoException).code === 'ENOSPC' ? 'EXPORT_NO_SPACE' : 'EXPORT_VERIFY_FAILED',
    )
  } finally {
    await handle.close()
  }
}

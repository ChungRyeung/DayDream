import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Windows PowerShell ships with the .NET Framework ACL APIs. No user path
// is interpolated into commands. Existing non-empty directories are read-only
// during this check, even if someone has planted a marker there.
const protect = String.raw`
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$id = [Security.Principal.SecurityIdentifier]
$dir = [IO.DirectoryInfo]::new($env:AC_PROFILE_PATH)
for ($entry = $dir; $null -ne $entry; $entry = $entry.Parent) {
  if ($entry.Exists -and ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'link' }
}
if ($dir.Exists -and $dir.GetAccessControl().GetOwner($id) -ne $sid) { throw 'owner' }
if (!$dir.Exists -or $dir.GetFileSystemInfos().Length -eq 0) {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
  if ($dir.Exists) { $dir.SetAccessControl($acl) } else { $dir.Create($acl) }
}
$dir.Refresh()
$acl = $dir.GetAccessControl()
$rules = $acl.GetAccessRules($true, $true, $id)
if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($id) -ne $sid -or
    $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
    $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
    [int]$rules[0].InheritanceFlags -ne 3 -or [int]$rules[0].PropagationFlags -ne 0) { throw 'acl' }
`

export function secureHome(home: string): void {
  try {
    if (
      process.platform !== 'win32' ||
      !/^[A-Za-z]:[\\/]/.test(home) ||
      home.length <= 3 ||
      /[:\0]/.test(home.slice(2)) ||
      home.split(/[\\/]/).some((part) => /[ .]$/.test(part))
    )
      throw new Error()
    home = resolve(home)
    const system = process.env.SystemRoot ?? 'C:\\Windows'
    const ps = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    execFileSync(ps, ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', protect], {
      windowsHide: true,
      cwd: system,
      timeout: 15_000,
      stdio: 'pipe',
      env: { SystemRoot: system, WINDIR: system, AC_PROFILE_PATH: home },
    })
    const files = readdirSync(home)
    const marker = join(home, '.ac-owner')
    const signature = 'Agent Canvas private profile v1\n'
    if (!files.length) writeFileSync(marker, signature, { flag: 'wx' })
    for (const name of files) {
      const stat = lstatSync(join(home, name))
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) throw new Error()
    }
    const stat = lstatSync(marker)
    if (!stat.isFile() || stat.size !== signature.length || readFileSync(marker, 'utf8') !== signature)
      throw new Error()
  } catch {
    throw Object.assign(new Error('PROFILE_UNSAFE'), { code: 'PROFILE_UNSAFE' })
  }
}

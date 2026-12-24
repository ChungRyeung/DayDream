import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { Problem, type PaidProvider } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'

// Windows PowerShell's ConvertFrom-SecureString without -Key uses user DPAPI.
// Use a fixed script, a closed environment and the ACL of the opened file.
const decrypt = String.raw`
$ErrorActionPreference='Stop'
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$id=[Security.Principal.SecurityIdentifier]
function Assert-PrivateAcl($acl) {
  $rules=$acl.GetAccessRules($true,$true,$id)
  if ($acl.GetOwner($id) -ne $sid -or $rules.Count -ne 1 -or
      $rules[0].IdentityReference -ne $sid -or $rules[0].AccessControlType -ne 'Allow') { throw 'acl' }
}
$file=[IO.FileInfo]::new($env:AC_REFERENCE_FILE)
for ($item=$file.Directory; $null -ne $item; $item=$item.Parent) {
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
}
$root=$file.Directory.GetAccessControl()
if (!$root.AreAccessRulesProtected -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'acl' }
Assert-PrivateAcl $root
$stream=$file.Open([IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None)
try {
  Assert-PrivateAcl $stream.GetAccessControl()
  if ($stream.Length -le 0 -or $stream.Length -gt 8192) { throw 'length' }
  $sealed=[IO.StreamReader]::new($stream,[Text.Encoding]::ASCII).ReadToEnd().Trim()
  if ($sealed -notmatch '^[0-9a-fA-F]+$') { throw 'format' }
  $value=ConvertTo-SecureString -String $sealed
  try {
    $raw=[Net.NetworkCredential]::new('',$value).Password
    if ($raw -cnotmatch '^[!-~]{20,512}$') { throw 'format' }
    [Console]::Out.Write($raw)
  } finally { $value.Dispose() }
} finally { $stream.Dispose() }
`

function readKey(root: string, provider: PaidProvider, name: string) {
  try {
    if (
      process.platform !== 'win32' ||
      !/^[a-z]:[\\/]/i.test(root) ||
      /[:\0]/.test(root.slice(2)) ||
      root.split(/[\\/]/).some((s) => /[ .]$/.test(s)) ||
      resolve(root).length <= 3
    )
      throw Error()
    const path = join(resolve(root), provider + '.' + name + '.dpapi')
    const meta = lstatSync(path)
    if (!meta.isFile() || meta.nlink !== 1 || meta.size > 8192 || relative(path, realpathSync.native(path)))
      throw Error()
    const system = process.env.SystemRoot ?? 'C:\\Windows'
    const ps = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const key = execFileSync(
      ps,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(decrypt, 'utf16le').toString('base64'),
      ],
      {
        env: { SystemRoot: system, WINDIR: system, AC_REFERENCE_FILE: path },
        cwd: system,
        windowsHide: true,
        stdio: 'pipe',
        timeout: 6000,
        maxBuffer: 8192,
        encoding: 'utf8',
      },
    )
    if (!/^[\x21-\x7e]{20,512}$/.test(key)) throw Error()
    return key
  } catch {
    // Never rethrow a subprocess error, path, or captured output.
    throw new Problem(409, 'DIRECT_KEY_REFERENCE_INVALID')
  }
}

type Binding = { config: string; revision: string; index?: number; digest?: string }
const bindings = new Map<PaidProvider, Binding>()
function settings(provider: PaidProvider, prefix: string) {
  const root = process.env.AC_DIRECT_KEYS_DIR ?? ''
  const raw = process.env[prefix + '_KEYREFS']
  if (raw === undefined) {
    bindings.delete(provider)
    return
  }
  const aliases = raw.split(',').map((s) => s.trim())
  const valid =
    !!root &&
    aliases.length <= 16 &&
    new Set(aliases).size === aliases.length &&
    aliases.every((s) => /^[a-z][a-z0-9-]{0,15}$/.test(s))
  const config = hashBody([root, raw])
  let binding = bindings.get(provider)
  if (binding?.config !== config) {
    binding = { config, revision: randomUUID() }
    bindings.set(provider, binding)
  }
  return { root, aliases: valid ? aliases : [], binding }
}

export function referenceView(provider: PaidProvider, prefix: string) {
  const cfg = settings(provider, prefix)
  if (!cfg) return []
  const { aliases, binding } = cfg
  return [{ provider, aliases, revision: binding.revision, index: binding.index ?? null }]
}

export function changeReference(
  provider: PaidProvider,
  prefix: string,
  index: number | null,
  revision: string,
) {
  const cfg = settings(provider, prefix)
  if (!cfg || cfg.binding.revision !== revision) throw new Problem(409, 'DIRECT_KEY_REFERENCE_STALE')
  if (index !== null && (!Number.isInteger(index) || !cfg.aliases[index]))
    throw new Problem(400, 'DIRECT_KEY_REFERENCE_INVALID')
  const next: Binding = { config: cfg.binding.config, revision: randomUUID() }
  if (index !== null) {
    next.index = index
    next.digest = hashBody([next.revision, readKey(cfg.root, provider, cfg.aliases[index])])
  }
  bindings.set(provider, next)
}

export function currentKey(provider: PaidProvider, prefix: string) {
  const cfg = settings(provider, prefix)
  if (!cfg) return { key: process.env[prefix + '_KEY'] }
  const {
    root,
    aliases,
    binding: { revision, index, digest },
  } = cfg
  if (index === undefined)
    return { reason: aliases.length ? 'DIRECT_KEY_REFERENCE_REQUIRED' : 'DIRECT_KEY_REFERENCE_INVALID' }
  try {
    const key = readKey(root, provider, aliases[index])
    if (hashBody([revision, key]) === digest) return { key, revision }
  } catch {
    // Changed, unreadable or invalid references stay disconnected until selected again.
  }
  return { reason: 'DIRECT_KEY_REFERENCE_INVALID' }
}

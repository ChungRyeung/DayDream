#Requires -Version 5.1
# Side-by-side staging for an existing, user-owned directory. Does not run
# downloaded code, change PATH, close processes or access a DayDream profile.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)]
    [ValidateSet('Stage','Current','Rollback')][string]$Action,
    [Parameter(Mandatory=$true)][string]$Store,
    [string]$Zip,
    [ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$ExpectedSha256,
    [ValidatePattern('^[A-Fa-f0-9]{40}$')][string]$SignerThumbprint
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($Action -eq 'Stage') {
    if (!$Zip -or !$ExpectedSha256) { throw 'Stage requires -Zip and a SHA-256 digest from a trusted source.' }
} elseif ($Zip -or $ExpectedSha256 -or $SignerThumbprint) {
    throw 'Only Stage accepts archive parameters.'
}
$allowed = @('DayDream.exe','LICENSE','README.md','REMOTE.md','RUST-LICENSES.txt',
    'THIRD_PARTY_NOTICES.md','WORKFLOW.md','SHA256SUMS.txt',
    'dist/DayDream-Native-windows-x64.exe','dist/DayDream-Job-windows-x64.exe',
    'dist/DayDream-Pty-windows-x64.exe','dist/DayDream-Storage-windows-x64.exe')
$pattern = 'DayDream-[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}-native-windows-x64'

function Assert-DayDreamPlain([string]$Path, [bool]$Directory) {
    $entry = Get-Item -Force -LiteralPath $Path
    if ($entry.PSProvider.Name -ne 'FileSystem' -or $entry.PSIsContainer -ne $Directory -or
        ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Require regular local files and directories without links.'
    }
}
function Get-DayDreamHash([string]$Path) {
    Assert-DayDreamPlain $Path $false
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}
function Get-DayDreamLauncher($Record) {
    if ($Record.folder -cnotmatch ('^' + $pattern + '-[a-f0-9]{32}$') -or
        $Record.sums -notmatch '^[a-f0-9]{64}$' -or
        ($Record.signer -and $Record.signer -notmatch '^[a-f0-9]{40}$')) {
        throw 'Invalid release pointer.'
    }
    $base = Join-Path $root $Record.folder
    Assert-DayDreamPlain $base $true
    Assert-DayDreamPlain (Join-Path $base 'dist') $true
    $sums = Join-Path $base 'SHA256SUMS.txt'
    if ((Get-DayDreamHash $sums) -ne $Record.sums) { throw 'Checksum list changed.' }
    $seen = @('SHA256SUMS.txt')
    foreach ($line in [IO.File]::ReadAllLines($sums)) {
        if ($line -cnotmatch '^([0-9a-f]{64})  ([a-zA-Z0-9_.\-/]+)$') { throw 'Malformed checksum list.' }
        $hash = $Matches[1]
        $name = $Matches[2]
        if ($allowed -cnotcontains $name -or $seen -contains $name) { throw 'Unexpected file in checksum list.' }
        $seen += $name
        $targetFile = Join-Path $base $name
        if ((Get-DayDreamHash $targetFile) -ne $hash) { throw "Changed release file $name" }
        if ($Record.signer -and $name.EndsWith('.exe')) {
            $signature = Get-AuthenticodeSignature -LiteralPath $targetFile
            if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $Record.signer) {
                throw "Untrusted signer for $name"
            }
        }
    }
    if ($seen.Count -ne $allowed.Count) { throw 'Incomplete release.' }
    foreach ($prefix in @('', 'dist/')) {
        $location = if ($prefix) { Join-Path $base 'dist' } else { $base }
        foreach ($child in (Get-ChildItem -Force -LiteralPath $location)) {
            if (!$prefix -and $child.Name -ceq 'dist') { continue }
            if ($child.PSIsContainer -or $allowed -cnotcontains ($prefix + $child.Name)) {
                throw 'Release directory has unexpected entries.'
            }
        }
    }
    return Join-Path $base 'DayDream.exe'
}
function New-DayDreamRelease {
    Add-Type -AssemblyName System.IO.Compression
    Assert-DayDreamPlain $Zip $false
    $inputPath = (Get-Item -LiteralPath $Zip).FullName
    $source = [IO.File]::Open($inputPath,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    try {
        if ($source.Length -gt 128MB -or (Get-FileHash -InputStream $source -Algorithm SHA256).Hash -ne $ExpectedSha256) {
            throw 'ZIP integrity check failed.'
        }
        $source.Position = 0
        $archive = [IO.Compression.ZipArchive]::new($source,[IO.Compression.ZipArchiveMode]::Read,$true)
        try {
            if ($archive.Entries.Count -ne $allowed.Count) { throw 'Unexpected release contents.' }
            $seen = @()
            $versionRoot = $null
            $total = 0L
            foreach ($entry in $archive.Entries) {
                if ($entry.FullName -cnotmatch ('^('+$pattern+')/([a-zA-Z0-9_.\-/]+)$')) { throw 'Unexpected ZIP path.' }
                $name = $Matches[2]
                if (!$versionRoot) { $versionRoot = $Matches[1] }
                if ($Matches[1] -cne $versionRoot -or $allowed -cnotcontains $name -or $seen -contains $name) {
                    throw 'Unrecognized, duplicate or mixed-version entry.'
                }
                $seen += $name
                $total += $entry.Length
                if ($total -gt 128MB -or $entry.Length -lt 1) { throw 'Unexpected uncompressed size.' }
            }
            $folder = $versionRoot + '-' + [Guid]::NewGuid().ToString('N')
            $base = Join-Path $root $folder
            New-Item -ItemType Directory -Path $base -ErrorAction Stop | Out-Null
            Assert-DayDreamPlain $base $true
            New-Item -ItemType Directory -Path (Join-Path $base 'dist') -ErrorAction Stop | Out-Null
            Assert-DayDreamPlain (Join-Path $base 'dist') $true
            $bytes = New-Object byte[] 65536
            foreach ($entry in $archive.Entries) {
                $name = $entry.FullName.Substring($versionRoot.Length+1)
                $destination = Join-Path $base $name
                $file = [IO.File]::Open($destination,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
                try {
                    $stream = $entry.Open()
                    try {
                        $written = 0L
                        while (($n = $stream.Read($bytes,0,$bytes.Length)) -gt 0) {
                            $written += $n
                            if ($written -gt $entry.Length) { throw 'Uncompressed size exceeded.' }
                            $file.Write($bytes,0,$n)
                        }
                        if ($written -ne $entry.Length) { throw 'Truncated ZIP entry.' }
                    } finally { $stream.Dispose() }
                } finally { $file.Dispose() }
            }
            return [pscustomobject]@{folder=$folder; signer=$SignerThumbprint; sums=(Get-DayDreamHash (Join-Path $base 'SHA256SUMS.txt'))}
        } finally { $archive.Dispose() }
    } finally { $source.Dispose() }
}

Assert-DayDreamPlain $Store $true
$root = (Get-Item -LiteralPath $Store).FullName
if ($root -notmatch '^[A-Za-z]:\\') { throw 'Use an existing local release directory.' }
for ($dir=[IO.DirectoryInfo]::new($root); $null -ne $dir; $dir=$dir.Parent) {
    Assert-DayDreamPlain $dir.FullName $true
}
$path = Join-Path $root 'DayDream-release.json'
$lockPath = Join-Path $root 'DayDream-release.lock'
if (Test-Path -LiteralPath $lockPath) { Assert-DayDreamPlain $lockPath $false }
$lock = [IO.File]::Open($lockPath,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
try {
    $current = $null
    $previous = $null
    if (Test-Path -LiteralPath $path) {
        Assert-DayDreamPlain $path $false
        if ((Get-Item -LiteralPath $path).Length -gt 4096) { throw 'Unexpected state file size.' }
        $record = [IO.File]::ReadAllText($path) | ConvertFrom-Json
        if ($record.format -ne 'DayDream-v1') { throw 'Unknown release state file.' }
        $current = $record.current
        $previous = $record.previous
    }
    if ($Action -eq 'Current') {
        if (!$current) { throw 'No release staged yet.' }
        Get-DayDreamLauncher $current
        return
    }
    if ($Action -eq 'Rollback') {
        if (!$previous) { throw 'No previously staged release.' }
        $next = $previous
    } else {
        if ($current) {
            $null = Get-DayDreamLauncher $current
            if ($current.signer -and $SignerThumbprint -ne $current.signer) {
                throw 'Existing signer is pinned. Use the same identity or use a new release directory.'
            }
        }
        $next = New-DayDreamRelease
    }
    $launcher = Get-DayDreamLauncher $next
    $newState = [ordered]@{format='DayDream-v1'; current=$next; previous=$current} | ConvertTo-Json -Depth 4
    $newFile = Join-Path $root ('pointer-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    [IO.File]::WriteAllText($newFile,$newState)
    if ([IO.File]::Exists($path)) {
        $backup = Join-Path $root ('backup-' + [Guid]::NewGuid().ToString('N') + '.json')
        [IO.File]::Replace($newFile,$path,$backup)
    } else {
        [IO.File]::Move($newFile,$path)
    }
    Write-Output $launcher
} finally { $lock.Dispose() }

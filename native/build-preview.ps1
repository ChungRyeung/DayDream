# Local preview only. Do not install, publish, change global Cargo settings or
# ship absolute checkout and registry paths in the Windows executable.
$ErrorActionPreference = 'Stop'
$previous = $env:CARGO_ENCODED_RUSTFLAGS
Push-Location -LiteralPath $PSScriptRoot
try {
    $repo = (Get-Item -LiteralPath '..').FullName
    $registry = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
    $flags = @(
        "--remap-path-prefix=$repo=DayDream"
        "--remap-path-prefix=$registry=cargo"
        "--remap-path-prefix=$env:USERPROFILE=user"
        '-Clink-arg=/PDBALTPATH:%_PDB%'
    )
    $env:CARGO_ENCODED_RUSTFLAGS = $flags -join [char]31
    cargo build --target-dir target/portable --offline --locked --release --bin daydream-native --bin daydream-rules --bin daydream-engine --bin daydream-job --bin daydream-pty --bin daydream-owner --bin daydream-backup --bin daydream-storage --bin daydream-effects
    if ($LASTEXITCODE -ne 0) { throw 'Native preview build failed' }
    foreach ($name in @('Rules','Native','Engine','Job','Pty','Owner','Backup','Storage','Effects')) {
    $exe = Join-Path $PSScriptRoot ('target/portable/release/daydream-'+$name.ToLowerInvariant()+'.exe')
    $image = [System.IO.File]::ReadAllBytes($exe)
    foreach ($encoding in @([System.Text.Encoding]::UTF8, [System.Text.Encoding]::Unicode)) {
        $text = $encoding.GetString($image).Replace('/', '\')
        foreach ($private in @($env:USERPROFILE, $registry, $repo)) {
            if ($text.IndexOf($private.Replace('/', '\'), [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                throw 'Absolute build path remains in preview'
            }
        }
    }
    $dest = Join-Path $repo 'dist'
    if (-not (Test-Path -LiteralPath $dest)) { New-Item -ItemType Directory -Path $dest | Out-Null }
    if ((Get-Item -LiteralPath $dest).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Cannot use a linked dist directory' }
    $out = Join-Path $dest ('DayDream-'+$name+'-windows-x64.exe')
    if ((Test-Path -LiteralPath $out) -and ((Get-Item -LiteralPath $out).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Cannot overwrite a link' }
    $manifest = $out + '.sha256'
    if ((Test-Path -LiteralPath $manifest) -and ((Get-Item -LiteralPath $manifest).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Cannot overwrite a link' }
    if (!(Test-Path -LiteralPath $out) -or
        (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash -ne (Get-FileHash -Algorithm SHA256 -LiteralPath $out).Hash) {
        Copy-Item -LiteralPath $exe -Destination $out
    }
    $sha = Get-FileHash -Algorithm SHA256 -LiteralPath $out
    Set-Content -LiteralPath $manifest -Value $sha.Hash.ToLowerInvariant() -Encoding ascii
    $sha
    }
} finally {
    $env:CARGO_ENCODED_RUSTFLAGS = $previous
    Pop-Location
}

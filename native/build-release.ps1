# Local Windows x64 packaging only. All crates and JS packages must exist.
param([switch]$ReuseBinaries)
$ErrorActionPreference = 'Stop'
$previous = $env:CARGO_ENCODED_RUSTFLAGS
$release = $env:DAYDREAM_RELEASE
$compiler = $env:DD_RESOURCE_COMPILER
Push-Location -LiteralPath (Join-Path $PSScriptRoot '..')
try {
    $repo = (Get-Location).Path
    $env:DAYDREAM_RELEASE = (Get-Content -Encoding UTF8 -LiteralPath 'package.json' -Raw | ConvertFrom-Json).version
    $registry = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
    $env:DD_RESOURCE_COMPILER = (Get-ChildItem -Path 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\rc.exe' -File |
        Sort-Object FullName | Select-Object -Last 1).FullName
    if (!$env:DD_RESOURCE_COMPILER) { throw 'Windows SDK resource compiler not found' }
    if (!$ReuseBinaries) {
        & (Join-Path $PSScriptRoot 'build-preview.ps1') | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Native build failed' }
    }
    $env:CARGO_ENCODED_RUSTFLAGS = @(
        "--remap-path-prefix=$repo=DayDream"
        "--remap-path-prefix=$registry=cargo"
        "--remap-path-prefix=$env:USERPROFILE=user"
        '-Clink-arg=/PDBALTPATH:%_PDB%'
    ) -join [char]31
    node tools/transition.mjs --m9
    if ($LASTEXITCODE -ne 0) { throw 'M9 Windows release failed' }
} finally {
    $env:CARGO_ENCODED_RUSTFLAGS = $previous
    $env:DAYDREAM_RELEASE = $release
    $env:DD_RESOURCE_COMPILER = $compiler
    Pop-Location
}

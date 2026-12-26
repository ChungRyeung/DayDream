#Requires -Version 5.1
[CmdletBinding()]
param([switch]$CheckOnly)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

function Find-CanvasProgram([string[]] $Names) {
    foreach ($name in $Names) {
        $tool = Get-Command -Name $name -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($tool) { return $tool.Source }
    }
    throw "실행 파일을 찾을 수 없습니다. PATH에서 $($Names -join ', ') 항목을 확인하세요."
}

function Test-DayDreamRuntimeFiles([string]$root) {
    # Use the same runtime file list as the release archive. A partial extraction
    # must fail during --check, before setup downloads any dependencies.
    $release=Get-Content -LiteralPath (Join-Path $root 'tools\release-files.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($release -isnot [array]) { throw 'Expected an array of release filenames.' }
    foreach ($required in @('package.json','pnpm-workspace.yaml','pnpm-lock.yaml','tsconfig.json',
        'cli/main.ts','daemon/main.ts','shared/contracts.ts','web/index.html','web/app.js',
        'daydream.cmd','ac.cmd','live.cmd','web/daydream.ico','tools/shortcut.ps1','tools/selection.mjs','LICENSE','THIRD_PARTY_NOTICES.md')) {
        if ($required -cnotin $release) { throw "Missing required item in manifest. $required" }
    }
    foreach ($file in $release) {
        if ($file -isnot [string] -or $file -notmatch '^[a-zA-Z0-9._/가-힣 -]+$' -or
            $file -match '(^/|//|[ .](/|$)|/$)') {
            throw 'Invalid release manifest path.'
        }
        if ($file -match '^(?:\.github|docs|test|web/tests)/') { continue }
        if (-not (Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf)) {
            throw "설치 자료가 누락되었습니다. $file 파일을 확인하세요."
        }
    }

}

try {
    Write-Host 'DayDream 설치 환경 확인'
    if (-not [Environment]::Is64BitOperatingSystem -or -not [Environment]::Is64BitProcess -or
        $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
        throw 'Windows x64 환경과 64비트 PowerShell이 필요합니다.'
    }
    Write-Host ('[확인] Windows x64 · ' + [Environment]::OSVersion.Version)
    Test-DayDreamRuntimeFiles $root
    $node = Find-CanvasProgram -Names @('node.exe')
    $runtime = & $node -p "process.versions.node + ' ' + process.platform + ' ' + process.arch + ' ' + typeof require('node:sqlite').DatabaseSync"
    if ($LASTEXITCODE -ne 0 -or $runtime -notmatch '^(26\.\d+\.\d+) win32 x64 function$' -or
        [version]$Matches[1] -lt [version]'26.13.0') {
        throw 'Windows x64용 Node.js 26.13.0 이상 26.x와 내장 node:sqlite가 필요합니다.'
    }
    Write-Host "[확인] Node.js $($Matches[1]) x64 · node:sqlite"

    $git = Join-Path $env:ProgramFiles 'Git\cmd\git.exe'
    if (-not (Test-Path -LiteralPath $git -PathType Leaf)) {
        throw "기본 경로에 Git for Windows가 필요합니다. $git"
    }
    $gitVersion = & $git --version
    if ($LASTEXITCODE -ne 0) { throw 'Git 실행에 실패했습니다.' }
    Write-Host "[확인] $gitVersion"
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) {
        throw "Windows 프로세스와 파일 관리에 필요한 .NET Framework 컴파일러가 없습니다. $compiler"
    }
    Write-Host "[확인] .NET Framework x64 · $compiler"

    $pnpm = Find-CanvasProgram -Names @('pnpm.cmd', 'pnpm.exe')
    $manifest = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $expected = $manifest.packageManager -replace '^pnpm@', ''
    # Probe the installed tool outside the workspace to avoid project-driven version switches.
    Push-Location -LiteralPath $env:SystemRoot
    $network = $env:COREPACK_ENABLE_NETWORK
    try {
        $env:COREPACK_ENABLE_NETWORK = '0'
        $pnpmVersion = & $pnpm --version
        if ($LASTEXITCODE -ne 0 -or $pnpmVersion -ne $expected) {
            throw "프로젝트가 지정한 pnpm $expected 버전이 필요합니다. 현재 버전은 $pnpmVersion 입니다."
        }
    } finally {
        $env:COREPACK_ENABLE_NETWORK = $network
        Pop-Location
    }
    Write-Host "[확인] pnpm $pnpmVersion"
    if ($CheckOnly) {
        Write-Host '환경 확인을 마쳤습니다. 설치하려면 이 폴더에서 .\setup.cmd 를 실행하세요.'
        exit 0
    }

    Push-Location -LiteralPath $root
    try {
        Write-Host '잠금 파일 기준으로 프로젝트 의존성을 설치합니다.'
        & $pnpm install --frozen-lockfile --ignore-scripts
        if ($LASTEXITCODE -ne 0) { throw '프로젝트 의존성 설치에 실패했습니다.' }
        $tsc = Join-Path $root 'node_modules\.bin\tsc.cmd'
        & $tsc --noEmit
        if ($LASTEXITCODE -ne 0) { throw 'TypeScript 검사에 실패했습니다.' }
        Write-Host '설치와 타입 검사가 끝났습니다. 모델을 호출하지 않고 기존 로그인과 로컬 모델 연결을 진단합니다.'
        & $node (Join-Path $root 'cli\main.ts') doctor
        if ($LASTEXITCODE -ne 0) {
            throw '연결 진단에 실패했습니다. 설치 폴더에서 .\daydream.cmd doctor 를 다시 실행하세요.'
        }
        try {
            & (Join-Path $PSScriptRoot 'shortcut.ps1')
        } catch {
            Write-Warning '바로 가기를 만들 수 없습니다. daydream.cmd로 실행할 수 있습니다.'
        }
        Write-Host 'job이 ready, 선택할 연결의 available이 true인지 확인한 뒤 .\daydream.cmd 로 DayDream을 여세요.'
    } finally {
        Pop-Location
    }
} catch {
    Write-Host ('[중단] ' + $_.Exception.Message)
    exit 1
}
exit 0

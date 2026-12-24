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

try {
    Write-Host 'DayDream 설치 환경 확인'
    if (-not [Environment]::Is64BitOperatingSystem -or -not [Environment]::Is64BitProcess -or
        $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
        throw 'Windows x64 환경과 64비트 PowerShell이 필요합니다.'
    }
    Write-Host ('[확인] Windows x64 · ' + [Environment]::OSVersion.Version)
    foreach ($file in @('package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'cli\main.ts',
        'daydream.cmd', 'ac.cmd', 'live.cmd', 'web\daydream.svg', 'web\daydream.ico', 'tools\shortcut.ps1',
        'LICENSE', 'THIRD_PARTY_NOTICES.md', 'third_party\playwright-LICENSE.txt', 'third_party\playwright-NOTICE.txt',
        'daemon\workflow-tty.ts', 'daemon\interactive-format.ts', 'daemon\provider-progress.ts', 'web\participate.js', 'web\participate.css', 'web\tty-picker.js','web\tty-picker.css',
        'daemon\studio.ts', 'daemon\conpty.ts', 'daemon\live-control.ts', 'tools\ac-conpty.cs', 'web\studio.js', 'web\studio.css', 'web\orchestration.js', 'web\orchestration.css', 'web\xterm-vendor.js', 'web\xterm-vendor.css',
        'daemon\run-evidence.ts','daemon\pc-outbox.ts','web\pc-outbox.js','daemon\dependencies.ts','daemon\team-evidence.ts',
        'daemon\offline-checks.ts', 'daemon\project-index.ts', 'daemon\project-policy.ts', 'daemon\remote-push.ts',
        'cli\official-handoff.ts',
        'web\split.css', 'web\draft-graph.js', 'web\canvas-reply.js', 'web\cli-history.js', 'web\setting-defaults.js', 'web\setting-versions.js',
        'daemon\backup-policy.ts', 'daemon\session-points.ts', 'daemon\skill-delta.ts', 'daemon\remote-push-store.ts',
        'daemon\bot-conditions.ts', 'daemon\budget.ts', 'daemon\lifecycle.ts', 'web\budget.js', 'web\cost-policy.js',
        'web\backup-policy.js', 'web\session-points.js', 'web\rerun-impact.js',
        'web\consult.js', 'web\api-draft.js', 'web\model-advice.js', 'web\project-index.js', 'web\project-index.css', 'web\context-timeline.js',
        'cli\commands.ts', 'cli\manual.ts', 'cli\tui.ts', 'cli\tui-view.ts', 'cli\tui-actions.ts', 'daemon\edition.ts', 'daemon\direct-api.ts', 'daemon\skills-catalog.ts', 'daemon\skills.ts', 'web\skills.js', 'web\skills.css',
        'cli\bot.ts', 'daemon\bots.ts', 'daemon\bot-model.ts', 'daemon\bot-state.ts', 'daemon\bot-plan.ts', 'daemon\bot-queue.ts', 'daemon\bot-events.ts', 'daemon\bot-files.ts',
        'web\bots.js', 'web\bots.css', 'web\bot-views.js', 'web\bot-rules.js', 'daemon\provider-policy.ts',
        'cli\remote.ts', 'daemon\remote.ts', 'daemon\remote-auth.ts', 'daemon\remote-scope.ts', 'daemon\remote-view.ts', 'daemon\remote-commands.ts',
        'web\pc-remote.js', 'web\pc-remote.css', 'web\mobile\index.html', 'web\mobile\boot.js', 'web\mobile\app.js', 'web\mobile\state.js',
        'web\mobile\view.js', 'web\mobile\style.css', 'web\mobile\sw.js', 'web\mobile\manifest.webmanifest', 'web\mobile\icon-192.png', 'web\mobile\icon-512.png',
        'web\fragments.js', 'web\canvas-advanced.js', 'web\subflows.js', 'web\subflows.css', 'web\automations.js', 'daemon\automations.ts', 'daemon\subflows.ts', 'daemon\flow-reuse.ts', 'daemon\flow-memory.ts', 'daemon\flow-branches.ts', 'daemon\red-green.ts', 'web\graph.js', 'web\canvas.css', 'web\canvas.js', 'web\canvas-model.js', 'web\canvas-view.js', 'web\canvas-stage.js', 'shared\flow.ts', 'cli\flow.ts',
        'daemon\flow-plan.ts', 'daemon\flow-library.ts', 'daemon\flow-guard.ts', 'daemon\flow-run.ts', 'daemon\main.ts', 'daemon\team-plan.ts', 'daemon\team-run.ts','daemon\role-output.ts', 'daemon\pc-controls.ts', 'cli\ui.ts', 'daemon\codex-chat-schema.json', 'daemon\codex-plan-schema.json', 'daemon\codex-review-schema.json', 'web\index.html', 'web\app.js', 'web\actions.js', 'web\ui.js', 'web\inspector.js', 'web\launch.js', 'web\views.js', 'web\styles.css', 'tools\ac-jobwrap.cs', 'tools\ac-effects.cs', 'tools\local-owner.cs', 'daemon\cloud.ts', 'daemon\local-models.ts', 'daemon\resources.ts', 'daemon\sessions.ts', 'tools\check-reporter.mjs')) {
        if (-not (Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf)) {
            throw "설치 자료가 누락되었습니다. $file 파일을 확인하세요."
        }
    }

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

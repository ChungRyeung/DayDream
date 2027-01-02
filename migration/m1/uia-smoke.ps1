# Windows x64. Use the built-in .NET Framework Win32 UIA client.
param([string]$Executable)
$ErrorActionPreference = 'Stop'
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$target = Join-Path $root 'native\target\m1'
$allowed = @(
    (Join-Path $target 'debug\daydream-preview.exe'),
    (Join-Path $root 'native\target\release\daydream-preview.exe'),
    (Join-Path $root 'dist\DayDream-Native-windows-x64.exe')
)
if (!$Executable) { $Executable = $allowed[0] }
$binary = (Resolve-Path -LiteralPath $Executable).Path
if ($binary -notin $allowed) { throw 'Select the M1 preview or the local native release.' }
if (!(Test-Path -LiteralPath $target)) {
    $null = New-Item -ItemType Directory -Path $target
}
Write-Output "Executable SHA256 $((Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash)"
$output = Join-Path $target 'UiaSmoke.exe'
$source = Join-Path $PSScriptRoot 'UiaSmoke.cs'
$references = @('UIAutomationClient', 'UIAutomationTypes', 'WindowsBase') | ForEach-Object {
    '/reference:' + (Join-Path $framework "WPF\$_.dll")
}
& (Join-Path $framework 'csc.exe') /nologo /platform:x64 "/out:$output" $references $source
if ($LASTEXITCODE -ne 0) { throw 'UIAutomation smoke build failed.' }
& $output $binary
exit $LASTEXITCODE

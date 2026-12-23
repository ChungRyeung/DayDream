# Generates a machine-local shortcut. Never ship .lnk files in an archive.
#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$folder = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $folder 'daydream.cmd'
$icon = Join-Path $folder 'web\daydream.ico'
$target = Join-Path $folder 'DayDream.lnk'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf) -or -not (Test-Path -LiteralPath $icon -PathType Leaf)) {
    throw 'Missing DayDream launcher or icon.'
}
if (-not (Test-Path -LiteralPath $target)) {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($target)
    $shortcut.TargetPath = $launcher
    $shortcut.WorkingDirectory = $folder
    $shortcut.IconLocation = "$icon,0"
    $shortcut.Description = 'DayDream'
    $shortcut.Save()
}

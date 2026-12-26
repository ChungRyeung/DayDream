#Requires -Version 5.1
[CmdletBinding()]
param([switch]$CheckOnly,[switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $PSScriptRoot
function Read-DayDreamJson([string]$file) {
    return Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
}
function Test-DayDreamDirectory([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return }
    $item = Get-Item -Force -LiteralPath $path
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Refusing a redirected or non-directory installation path. $path"
    }
}
function Test-DayDreamPackage([string]$base, $files) {
    $checked = @{}
    $seen = @{}
    foreach ($name in $files) {
        if ($name -isnot [string] -or $name -notmatch '^[a-zA-Z0-9._/가-힣 -]+$' -or $seen[$name]) {
            throw 'Unexpected or duplicate source name in the release manifest.'
        }
        $seen[$name]=$true
        $path=$base
        foreach ($part in ($name -split '/')) {
            if (-not $part -or $part -match '(^(\.git|\.tmp|node_modules|\.ac|dist)$|[ .]$)') {
                throw 'Invalid release manifest path.'
            }
            $path=Join-Path $path $part
            if (-not $checked[$path]) {
                $item=Get-Item -LiteralPath $path -Force
                if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                    throw "Linked release file not allowed. $name"
                }
                $checked[$path]=$true
            }
        }
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing file. $name" }
    }
    foreach ($required in @('package.json','tools/release-files.json','web/daydream.ico','setup.cmd','daydream.cmd','tools/installer.ps1')) {
        if (-not $seen[$required]) { throw "Missing required file. $required" }
    }
}
function New-DayDreamShortcut([string]$path, [string]$target, [string]$arguments, [string]$cwd) {
    if (Test-Path -LiteralPath $path) { throw "Shortcut already exists. $path" }
    $shortcut=$shell.CreateShortcut($path)
    $shortcut.TargetPath=$target
    $shortcut.Arguments=$arguments
    $shortcut.WorkingDirectory=$cwd
    $shortcut.IconLocation="$(Join-Path $install 'web\daydream.ico'),0"
    $shortcut.Description=$description
    $shortcut.Save()
}
function Test-DayDreamLocation {
    foreach ($dir in @($local,$apps,$parent,$install,$programs)) { Test-DayDreamDirectory $dir }
    if ((Split-Path -Parent $install) -ne $parent -or (Split-Path -Leaf $install) -ne $version) {
        throw 'Installation location is outside the selected version directory.'
    }
}
try {
    Test-DayDreamDirectory $source
    $pkg=Read-DayDreamJson (Join-Path $source 'package.json')
    $version=$pkg.version
    if ($pkg.name -cne 'daydream' -or $version -isnot [string] -or $version -notmatch '^\d{1,7}\.\d{1,7}\.\d{1,7}$') {
        throw 'Invalid DayDream release package.'
    }
    $local=[Environment]::GetFolderPath('LocalApplicationData')
    $apps=Join-Path $local 'Programs'
    $parent=Join-Path $apps 'DayDream'
    $install=Join-Path $parent $version
    $programs=[Environment]::GetFolderPath('Programs')
    $start=Join-Path $programs "DayDream $version.lnk"
    $remove=Join-Path $programs "DayDream $version - Uninstall.lnk"
    $description="DayDream user install $version"
    $marker=Join-Path $install '.daydream-installed'
    $power=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    Test-DayDreamLocation
    Write-Host "DayDream $version - Windows x64"
    Write-Host "설치 위치  $install"
    if ($Uninstall) {
        if ($CheckOnly -or $source -ne $install -or (Resolve-Path -LiteralPath $source).ProviderPath -ne $install -or
            -not (Test-Path -LiteralPath $marker -PathType Leaf) -or
            (Get-Content -LiteralPath $marker -Raw -Encoding ASCII).Trim() -cne $description) {
            throw 'Use the installed version-specific Start Menu shortcut.'
        }
        if ($env:AC_HOME) {
            $customHome=[IO.Path]::GetFullPath($env:AC_HOME).TrimEnd('\')
            if ($customHome -eq $install -or $customHome.StartsWith($install+'\',[StringComparison]::OrdinalIgnoreCase)) {
                throw 'AC_HOME is inside this application. Move the data folder before removal.'
            }
        }
        Write-Host '먼저 작업을 마치고 데몬을 종료하세요. 이 버전 폴더 전체와 폴더 안에서 직접 수정한 내용을 휴지통으로 보냅니다.'
        Write-Host '다른 버전과 기본 프로필, 설치 위치 밖의 프로젝트와 백업은 유지합니다. 휴지통을 사용할 수 없다는 경고가 나타나면 취소하세요.'
        if ((Read-Host '표시된 폴더를 휴지통으로 보내려면 REMOVE 입력') -cne 'REMOVE') { exit 0 }
        Test-DayDreamLocation
        if ((Resolve-Path -LiteralPath $install).ProviderPath -ne $source) { throw 'Installation path changed.' }
        Add-Type -AssemblyName Microsoft.VisualBasic
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($install,'AllDialogs','SendToRecycleBin','ThrowException')
        $shell=New-Object -ComObject WScript.Shell
        foreach ($link in @($start,$remove)) {
            if (Test-Path -LiteralPath $link -PathType Leaf) {
                $item=$shell.CreateShortcut($link)
                if ($item.Description -ceq $description -and
                    ($item.TargetPath -eq (Join-Path $install 'daydream.cmd') -or
                     ($item.TargetPath -eq $power -and $item.Arguments.Contains((Join-Path $install 'tools\installer.ps1'))))) {
                    Remove-Item -LiteralPath $link
                }
            }
        }
        Write-Host '이 버전의 프로그램을 제거했습니다. 기본 프로필과 백업은 유지했습니다.'
        exit 0
    }
    $drive=New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($local))
    if ($drive.DriveFormat -ne 'NTFS') { throw 'An NTFS application folder is required.' }
    Write-Host ('Available   {0:N1} GiB' -f ($drive.AvailableFreeSpace / 1GB))
    $files=Read-DayDreamJson (Join-Path $source 'tools\release-files.json')
    if ($files -isnot [array]) { throw 'Expected an array of release filenames.' }
    Test-DayDreamPackage $source $files
    Write-Host "배포 목록의 파일 $($files.Count)개가 있는지 확인했습니다."
    & (Join-Path $source 'setup.cmd') --check
    if ($LASTEXITCODE -ne 0) { throw 'Install the listed prerequisites and run install-daydream.cmd --check again.' }
    foreach ($existing in @($install,$start,$remove)) {
        if (Test-Path -LiteralPath $existing) {
            if ($CheckOnly) { Write-Host "Already present. $existing" }
            else { throw "No files overwritten. Check the installed version or shortcut at $existing" }
        }
    }
    if ($CheckOnly) { exit 0 }
    Write-Host '개인 비상업적 이용 전용입니다. 설치 전 LICENSE를 확인하세요.'
    Write-Host '배포 파일 복사, 고정 의존성 설치, 타입 검사, CLI 및 로컬 모델 연결 진단과 시작 메뉴 등록을 진행합니다.'
    Write-Host '네트워크를 사용할 수 있습니다. AI 도구와 모델을 별도로 설치하거나 관리자 권한을 요청하지 않습니다.'
    Write-Host 'Personal non-commercial use only. Setup installs locked dependencies, checks connections and adds Start Menu shortcuts.'
    if ((Read-Host '설치를 진행하려면 INSTALL 입력 / Type INSTALL to continue') -cne 'INSTALL') { Write-Host '취소했습니다.'; exit 0 }
    Test-DayDreamLocation
    [IO.Directory]::CreateDirectory($parent) | Out-Null
    Test-DayDreamLocation
    New-Item -ItemType Directory -Path $install -ErrorAction Stop | Out-Null
    Test-DayDreamLocation
    [IO.File]::WriteAllText($marker,$description,[Text.Encoding]::ASCII)
    foreach ($name in $files) {
        $target=Join-Path $install $name
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
        [IO.File]::Copy((Join-Path $source $name),$target,$false)
    }
    Test-DayDreamPackage $install $files
    $shell=New-Object -ComObject WScript.Shell
    $policy=''
    if (-not (Get-ExecutionPolicy -List | Where-Object { $_.ExecutionPolicy -ne 'Undefined' })) {
        $policy=' -ExecutionPolicy RemoteSigned'
    }
    $arguments='-NoProfile -NoLogo'+$policy+' -File "'+(Join-Path $install 'tools\installer.ps1')+'" -Uninstall'
    New-DayDreamShortcut $remove $power $arguments $local
    & (Join-Path $install 'setup.cmd')
    if ($LASTEXITCODE -ne 0) { throw 'Setup failed. Remove this version from Start Menu before reinstalling, or retry setup.cmd in the application folder.' }
    New-DayDreamShortcut $start (Join-Path $install 'daydream.cmd') '' $install
    Write-Host "완료했습니다. 시작 메뉴에서 DayDream $version 항목을 여세요."
} catch {
    Write-Host ('[DayDream] '+$_.Exception.Message)
    if ($Uninstall) { Read-Host 'Press Enter to close' | Out-Null }
    exit 1
}

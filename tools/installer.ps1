#Requires -Version 5.1
[CmdletBinding()]
param(
    [switch]$CheckOnly,[switch]$Uninstall,[switch]$ListVersions,
    [switch]$SelectVersion,[switch]$Rollback,[switch]$ClearSelection
)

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
    if ($env:AC_HOME) {
        if ($env:AC_HOME -notmatch '^[A-Za-z]:[\\/]') {
            throw 'Set AC_HOME to an absolute local path outside the DayDream installation.'
        }
        $customHome=[IO.Path]::GetFullPath($env:AC_HOME).TrimEnd('\')
        if ($customHome -eq $install -or $customHome.StartsWith($install+'\',[StringComparison]::OrdinalIgnoreCase) -or
            $install.StartsWith($customHome+'\',[StringComparison]::OrdinalIgnoreCase)) {
            throw 'Keep AC_HOME and the DayDream installation in separate folders.'
        }
    }
}
function Test-DayDreamStopped {
    # Never send a request or automatically kill the service. A stale token
    # after a crash is not evidence of a running daemon on its own.
    $homes=@((Join-Path $local 'ac'))
    if ($env:AC_HOME) { $homes+=$env:AC_HOME }
    foreach ($homePath in $homes) {
        if (-not (Test-Path -LiteralPath (Join-Path $homePath 'local.token'))) { continue }
        $listeners=[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        foreach ($listener in $listeners) {
            if ($listener.Port -in @(8765,8768) -and $listener.Address.ToString() -eq '127.0.0.1') {
                throw 'DayDream may still be running. Finish work, run .\daydream.cmd down in the previous folder, then retry.'
            }
        }
    }
}
function Get-DayDreamInventory([string]$base) {
    # Hash regular files, including dependencies. pnpm junctions are leaf
    # entries. Never walk their targets or record absolute paths.
    Test-DayDreamDirectory $base
    $pending=New-Object System.Collections.Stack
    $pending.Push([IO.DirectoryInfo]::new($base))
    $entries=@{}
    $sha=[Security.Cryptography.SHA256]::Create()
    try {
        while ($pending.Count) {
            $dir=$pending.Pop()
            foreach ($item in $dir.GetFileSystemInfos()) {
                $name=$item.FullName.Substring($base.Length+1).Replace('\','/')
                if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                    if ($name -notmatch '^(?:(cli|daemon|shared|web)/)?node_modules/') {
                        throw "Unexpected link. Check $name before continuing."
                    }
                    $entries.Add($name,'link')
                } elseif ($item.Attributes -band [IO.FileAttributes]::Directory) {
                    if ($name -ne 'tools/ac-jobwrap-bin') { $entries.Add($name,'dir') }
                    $pending.Push($item)
                } else {
                    if ($name -eq '.daydream-installed') { continue }
                    # DayDream compiles fresh, randomly named helpers at runtime.
                    if ($name -match '^tools/ac-jobwrap-bin/(?:local-|effects-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.exe$') { continue }
                    if ($item.Name -in @('.ac-owner','local.token','.env','.git') -or $item.Extension -in @('.db','.sqlite','.sqlite3')) {
                        throw "User data detected. Preserve $name outside this version folder first."
                    }
                    $stream=$item.OpenRead()
                    try { $entries.Add($name,[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')) }
                    finally { $stream.Dispose() }
                }
            }
        }
    } finally { $sha.Dispose() }
    return $entries
}
function Save-DayDreamInventory([string]$base, [string]$label, $original) {
    $entries=Get-DayDreamInventory $base
    foreach ($name in $original.Keys) {
        if ($entries[$name] -cne $original[$name]) { throw "Package changed during setup. Check $name." }
    }
    foreach ($name in $entries.Keys) {
        if (-not $original.ContainsKey($name) -and $name -notmatch '^(?:(cli|daemon|shared|web)/)?node_modules(?:/|$)|^DayDream\.lnk$') {
            throw "Unexpected file created during setup. Review $name."
        }
    }
    $record=ConvertTo-Json -InputObject @{label=$label;format=1;files=$entries} -Compress -Depth 3
    $target=[IO.File]::Open((Join-Path $base '.daydream-installed'),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write)
    try {
        $data=[Text.Encoding]::UTF8.GetBytes($record)
        $target.Write($data,0,$data.Length)
    } finally { $target.Dispose() }
}
function Test-DayDreamUnchanged([string]$base,[string]$label,[switch]$RequireComplete) {
    $marker=Get-Item -LiteralPath (Join-Path $base '.daydream-installed') -Force
    if ($marker.PSIsContainer -or ($marker.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Invalid installation record. Keep this folder and review its contents.'
    }
    $record=Read-DayDreamJson $marker.FullName
    if ($record.label -cne $label -or $record.format -ne 1 -or -not $record.files.'package.json') {
        throw 'Missing installation record. Preserve the folder and check the original installation.'
    }
    $current=Get-DayDreamInventory $base
    if ($RequireComplete -and $current.Count -ne @($record.files.PSObject.Properties).Count) {
        throw 'Incomplete installation. Keep this folder and review its contents.'
    }
    foreach ($name in $current.Keys) {
        if ($current[$name] -cne $record.files.PSObject.Properties[$name].Value) {
            throw "New or changed content. Preserve $name outside this folder before continuing."
        }
    }
}

# The selected shortcut is a convenience alias, never an installer or a
# launcher for arbitrary paths. Switching must not run either version.
function Read-DayDreamSelection([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    $file=Get-Item -LiteralPath $path -Force
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Invalid selection shortcut. Leave the existing item untouched.'
    }
    $hash=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    $link=$shell.CreateShortcut($path)
    $selection=[regex]::Match($link.Description,('^DayDream selection v1 ('+$number+') previous (-|'+$number+')$'))
    if (-not $selection.Success) {
        throw 'This shortcut is not managed by DayDream. Refusing to change it.'
    }
    $chosen=$selection.Groups[1].Value
    $previous=$selection.Groups[2].Value
    $folder=Join-Path $parent $chosen
    if ($link.TargetPath -ne (Join-Path $folder 'daydream.cmd') -or $link.Arguments -or
        $link.WorkingDirectory -ne $folder -or $previous -eq $chosen) {
        throw 'The selected shortcut was customized. Keep it and review the Start menu.'
    }
    return [pscustomobject]@{Version=$chosen;Previous=$previous;Hash=$hash}
}
function Get-DayDreamInstalled([string]$version,[switch]$Complete) {
    if ($version -cnotmatch ('^'+$number+'$')) { throw 'Invalid version.' }
    $install=Join-Path $parent $version
    Test-DayDreamLocation
    $label="DayDream user install $version"
    $shortcut=Join-Path $programs "DayDream $version.lnk"
    foreach ($file in @($shortcut,(Join-Path $install '.daydream-installed'),
        (Join-Path $install 'daydream.cmd'),(Join-Path $install 'package.json'))) {
        $item=Get-Item -LiteralPath $file -Force
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Invalid version directory or Start menu item.'
        }
    }
    $startLink=$shell.CreateShortcut($shortcut)
    $meta=Read-DayDreamJson (Join-Path $install 'package.json')
    if ($meta.name -cne 'daydream' -or $meta.version -cne $version -or
        $startLink.Description -cne $label -or $startLink.Arguments -or
        $startLink.WorkingDirectory -ne $install -or $startLink.TargetPath -ne (Join-Path $install 'daydream.cmd')) {
        throw 'Missing or changed versioned launcher. Keep both installations.'
    }
    $marker=[IO.File]::ReadAllText((Join-Path $install '.daydream-installed'))
    $legacy=($version -eq '0.24.0' -and $marker.Trim() -ceq $label)
    if (-not $legacy) {
        $record=$marker | ConvertFrom-Json
        if ($record.format -ne 1 -or $record.label -cne $label -or -not $record.files.'daydream.cmd') {
            throw 'The version does not have a supported installation record.'
        }
        if ($Complete) { Test-DayDreamUnchanged $install $label -RequireComplete }
    }
    if ($Complete) {
        Test-DayDreamDirectory (Join-Path $install 'tools')
        $manifest=Get-Item -LiteralPath (Join-Path $install 'tools\release-files.json') -Force
        if ($manifest.PSIsContainer -or ($manifest.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Invalid package manifest.'
        }
        $files=Read-DayDreamJson $manifest.FullName
        if ($files -isnot [array]) { throw 'Expected an array of release filenames.' }
        Test-DayDreamPackage $install $files
    }
    return [pscustomobject]@{Version=$version;Legacy=$legacy;Folder=$install}
}
function Test-DayDreamSwitchReady {
    Test-DayDreamStopped
    # A transfer can span more than one process. Never finish or discard a
    # transfer here, even if no daemon is listening.
    $profileRoot=Join-Path $local 'ac'
    if ($env:AC_HOME) { $profileRoot=[IO.Path]::GetFullPath($env:AC_HOME) }
    Test-DayDreamDirectory $profileRoot
    if (Test-Path -LiteralPath $profileRoot -PathType Container) {
        foreach ($entry in (Get-ChildItem -LiteralPath $profileRoot -Force -File -Filter 'transfer-*.json')) {
            if ($entry.Name -match '^transfer-([a-f0-9-]{36})-(backup|verified|switched)\.json$') {
                $receipt=Join-Path $profileRoot ('transfer-'+$Matches[1]+'-confirmed.json')
                if (-not (Test-Path -LiteralPath $receipt -PathType Leaf)) {
                    throw 'Incomplete database transfer. Use daydream.cmd database inspect in the compatible version first.'
                }
            }
        }
    }
}
function Close-DayDreamProbe($probe) {
    if (-not $probe) { return }
    try {
        $probe.StandardInput.Close()
        [void]$probe.WaitForExit(3000)
    } finally { $probe.Dispose() }
}
function Start-DayDreamProbe($candidate) {
    $roots=@((Join-Path $local 'ac'))
    # A transient shell override may differ from the user's Start menu.
    foreach ($location in @($env:AC_HOME,[Environment]::GetEnvironmentVariable('AC_HOME','User'),
        [Environment]::GetEnvironmentVariable('AC_HOME','Machine'))) {
        if (-not $location) { continue }
        if ($location -notmatch '^[A-Za-z]:[\\/]') { throw 'AC_HOME must be an absolute local folder.' }
        $dir=[IO.Path]::GetFullPath($location).TrimEnd('\')
        if ($dir.Length -le 3) { throw 'AC_HOME must not be a drive root.' }
        if ($dir -notin $roots) { $roots+=$dir }
    }
    foreach ($dir in $roots) { Test-DayDreamDirectory $dir }
    $helper=Get-Item -LiteralPath (Join-Path $PSScriptRoot 'selection.mjs') -Force
    if ($helper.PSIsContainer -or ($helper.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Missing installer profile reader.'
    }
    $node=Get-Command -Name node.exe -CommandType Application | Select-Object -First 1
    $info=New-Object Diagnostics.ProcessStartInfo
    $info.FileName=$node.Source
    $info.WorkingDirectory=$source
    $info.Arguments='--no-warnings "'+$helper.FullName+'"'
    $info.CreateNoWindow=$true
    $info.UseShellExecute=$false
    $info.RedirectStandardInput=$true
    $info.RedirectStandardOutput=$true
    $info.RedirectStandardError=$true
    $info.EnvironmentVariables.Remove('NODE_OPTIONS')
    $info.EnvironmentVariables.Remove('NODE_PATH')
    $info.EnvironmentVariables['DAYDREAM_PROBE']=ConvertTo-Json -Compress -InputObject @{
        roots=$roots; registry=(Join-Path $local 'AgentCanvas-ownership'); candidate=$candidate.Folder
    }
    $probe=[Diagnostics.Process]::Start($info)
    try {
        $line=$probe.StandardOutput.ReadLineAsync()
        if (-not $line.Wait(60000) -or -not $line.Result) {
            throw '호환성 확인을 완료하지 못했습니다. 설치 도구와 지원 Node 버전을 확인하세요.'
        }
        $result=$line.Result | ConvertFrom-Json
        if (-not $result.ok) {
            switch ($result.reason) {
                'READER_UNKNOWN' { throw '대상 설치본의 프로필 판독 호환성을 확인할 수 없습니다. 보호 기록을 읽을 수 있는 설치본을 선택하세요.' }
                'PROFILE_BUSY' { throw '기존 설치본에서 데몬과 복구 작업을 모두 종료한 뒤 다시 전환하세요.' }
                'DATABASE_MISSING' { throw '프로필의 DB가 없습니다. 기존 자료와 백업을 보존하고 호환되는 버전에서 복구하세요.' }
                'TRANSFER_PENDING' { throw '프로필 이전이 중단됐습니다. 기존 버전에서 daydream.cmd database inspect로 확인하세요.' }
                'WORK_PENDING' { throw '미완료 작업 또는 쓰기 잠금이 있습니다. 기존 버전에서 작업을 마치고 daydream.cmd database inspect로 확인하세요.' }
                default { throw '프로필 또는 소유권 기록을 대조하지 못했습니다. 기존 설치본의 daydream.cmd database inspect로 확인하세요.' }
            }
        }
        if ($probe.HasExited -or $result.proof -cnotmatch '^[a-f0-9]{64}$') { throw 'Profile reader unavailable.' }
        return [pscustomobject]@{Process=$probe;Proof=$result.proof;Profiles=$result.profiles}
    } catch {
        Close-DayDreamProbe $probe
        throw
    }
}
function Save-DayDreamSelectionChange([string]$from,[string]$to,[string]$action) {
    # Only public release numbers and operation time belong to this log.
    try {
        $folder=Join-Path $parent 'selection-history'
        Test-DayDreamDirectory $folder
        [void][IO.Directory]::CreateDirectory($folder)
        Test-DayDreamDirectory $folder
        $stamp=[DateTime]::UtcNow
        $name=$stamp.ToString('yyyyMMddHHmmssfffffff')+'-'+[guid]::NewGuid().ToString('N')+'.json'
        $report=ConvertTo-Json -Compress -InputObject @{at=$stamp.ToString('o');previous=$from;selected=$to;action=$action}
        $file=[IO.File]::Open((Join-Path $folder $name),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write)
        try { $data=[Text.Encoding]::UTF8.GetBytes($report); $file.Write($data,0,$data.Length); $file.Flush($true) }
        finally { $file.Dispose() }
    } catch { Write-Warning '선택 변경은 완료했지만 전환 이력 저장에 실패했습니다. 현재 선택은 --versions로 확인하세요.' }
}
function Show-DayDreamSelectionHistory {
    $folder=Join-Path $parent 'selection-history'
    if (-not (Test-Path -LiteralPath $folder)) { return }
    Test-DayDreamDirectory $folder
    Write-Host '최근 전환 이력 (UTC)'
    foreach ($file in (Get-ChildItem -LiteralPath $folder -Filter '*.json' -File | Sort-Object Name -Descending | Select-Object -First 12)) {
        if ($file.Length -gt 2048 -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
        try {
            $row=Read-DayDreamJson $file.FullName
            if ($row.previous -cnotmatch ('^(-|'+$number+')$') -or $row.selected -cnotmatch ('^(-|'+$number+')$') -or
                $row.at -cnotmatch '^[0-9T:.Z-]+$' -or $row.action -cnotin @('clear','rollback','switch')) { continue }
            Write-Host "  $($row.at)  $($row.action)  $($row.previous) -> $($row.selected)"
        } catch { Write-Warning '읽을 수 없는 전환 이력 한 건을 건너뜁니다.' }
    }
}
function Test-DayDreamRemovable {
    $link=Join-Path $programs 'DayDream - Current.lnk'
    if (-not (Test-Path -LiteralPath $link)) { return }
    $item=Get-Item -LiteralPath $link -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Check the selected version shortcut in the Start menu before removal.'
    }
    $shell=New-Object -ComObject WScript.Shell
    if ($shell.CreateShortcut($link).TargetPath -eq (Join-Path $install 'daydream.cmd')) {
        throw 'This version is selected. Use install-daydream.cmd --switch or --clear-selection first.'
    }
}
function Select-DayDreamInstalled {
    $shell=New-Object -ComObject WScript.Shell
    $number='(?:0|[1-9][0-9]{0,6})\.(?:0|[1-9][0-9]{0,6})\.(?:0|[1-9][0-9]{0,6})'
    $aliasPath=Join-Path $programs 'DayDream - Current.lnk'
    $current=Read-DayDreamSelection $aliasPath
    if ($current) { Write-Host "선택 버전  $($current.Version)    직전 선택  $($current.Previous)" }
    else { Write-Host '선택된 버전이 없습니다. 버전별 바로 가기는 그대로 사용할 수 있습니다.' }
    if ($ClearSelection) {
        if (-not $current) { return }
        if ((Read-Host '선택용 바로 가기만 지우려면 CLEAR 입력') -cne 'CLEAR') { return }
        Test-DayDreamLocation
        if ((Read-DayDreamSelection $aliasPath).Hash -cne $current.Hash) { throw 'Selection changed.' }
        Remove-Item -LiteralPath $aliasPath
        Save-DayDreamSelectionChange $current.Version '-' 'clear'
        Write-Host '선택용 바로 가기만 해제했습니다.'
        return
    }
    $choices=@{}
    if (Test-Path -LiteralPath $parent -PathType Container) {
        foreach ($folder in (Get-ChildItem -LiteralPath $parent -Directory | Sort-Object Name)) {
            if ($folder.Name -cnotmatch ('^'+$number+'$')) { continue }
            try {
                $entry=Get-DayDreamInstalled $folder.Name
                $choices.Add($entry.Version,$entry)
                $kind=if ($entry.Legacy) { '기존 표식 · 설치 파일 해시 없음' } else { '설치 목록 있음' }
                Write-Host "  $($entry.Version)  $kind"
            } catch {
                Write-Host "  $($folder.Name)  선택 불가 · 설치 기록과 버전별 바로 가기를 확인하세요."
            }
        }
    }
    if ($ListVersions) { Show-DayDreamSelectionHistory; return }
    if ($Rollback) {
        if (-not $current -or $current.Previous -eq '-') { throw 'No previous selection. Use --switch to choose an installed version.' }
        $target=$current.Previous
    } else {
        $target=Read-Host '선택할 버전 번호를 입력하세요. 빈 입력은 취소합니다'
        if (-not $target) { return }
    }
    if (-not $choices.ContainsKey($target)) { throw 'That installed version is not available for selection.' }
    if ($target -eq $current.Version) { Write-Host '이미 선택된 버전입니다.'; return }
    Test-DayDreamSwitchReady
    $candidate=Get-DayDreamInstalled $target -Complete
    $summary=Start-DayDreamProbe $candidate
    try {
        foreach ($profileInfo in $summary.Profiles) {
            Write-Host "호환 프로필  형식 $($profileInfo.schema) · 실행 $($profileInfo.runs) · 영수증 및 묶음 $($profileInfo.receipts)"
        }
    } finally { Close-DayDreamProbe $summary.Process }
    $previous=if ($current) { $current.Version } else { '-' }
    Write-Host "DayDream - Current  $previous -> $target"
    Write-Host "대상  $($candidate.Folder)"
    Write-Host '선택용 바로 가기만 바꿉니다. 앱을 실행하거나 DB·작업 폴더·백업을 변경하지 않습니다.'
    Write-Host '확인 후 프로필과 보호 기록을 다시 대조합니다. 변경되면 기존 선택을 유지합니다.'
    if ($env:AC_HOME) { Write-Host '바로 가기에 AC_HOME을 저장하지 않습니다. 임시 환경 변수는 시작 메뉴에 전달되지 않습니다.' }
    $consent="SWITCH $target"
    if ($candidate.Legacy) {
        Write-Host 'v0.24.0 기존 설치 기록에는 해시가 없습니다. 신뢰하는 배포본과 대조한 경우에만 선택하세요.'
        $consent="LEGACY $target"
    }
    if ((Read-Host "전환하려면 $consent 입력") -cne $consent) { return }
    Test-DayDreamSwitchReady
    $fresh=Get-DayDreamInstalled $target -Complete
    if ($fresh.Legacy -ne $candidate.Legacy) { throw 'Installation record changed.' }
    $description="DayDream selection v1 $target previous $previous"
    $version=$fresh.Version
    $install=$fresh.Folder
    $stage=Join-Path $programs ('DayDream-select-'+[guid]::NewGuid().ToString('N')+'.lnk')
    New-DayDreamShortcut $stage (Join-Path $install 'daydream.cmd') '' $install
    $prepared=Read-DayDreamSelection $stage
    if ($prepared.Version -cne $target -or $prepared.Previous -cne $previous) { throw 'Cannot prepare the selection.' }
    $guard=$null
    try {
        Test-DayDreamLocation
        $guard=Start-DayDreamProbe $fresh
        if ($guard.Proof -cne $summary.Proof -or $guard.Process.HasExited) {
            throw '프로필 상태가 변경되었습니다. 현재 버전에서 진행 내역을 확인하고 다시 선택하세요.'
        }
        if ($current) {
            if ((Read-DayDreamSelection $aliasPath).Hash -cne $current.Hash) { throw 'Selection changed. Retry.' }
            [IO.File]::Replace($stage,$aliasPath,[System.Management.Automation.Language.NullString]::Value)
        } else {
            [IO.File]::Move($stage,$aliasPath)
        }
    } finally {
        if ($guard) { Close-DayDreamProbe $guard.Process }
        if ((Test-Path -LiteralPath $stage) -and (Read-DayDreamSelection $stage).Hash -ceq $prepared.Hash) {
            Remove-Item -LiteralPath $stage
        }
    }
    if ($Rollback) { Save-DayDreamSelectionChange $previous $target 'rollback' }
    else { Save-DayDreamSelectionChange $previous $target 'switch' }
    Write-Host "선택했습니다. 시작 메뉴에서 DayDream - Current를 열면 $target 버전이 실행됩니다."
}
try {
    $modes=@(@($CheckOnly,$Uninstall,$ListVersions,$SelectVersion,$Rollback,$ClearSelection) | Where-Object { $_.IsPresent })
    if ($modes.Count -gt 1) { throw 'Choose one installer action at a time.' }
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
    $power=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    Test-DayDreamLocation
    if ($ListVersions -or $SelectVersion -or $Rollback -or $ClearSelection) {
        Select-DayDreamInstalled
        exit 0
    }
    Write-Host "DayDream $version - Windows x64"
    Write-Host "설치 위치  $install"
    if ($Uninstall) {
        if ($CheckOnly -or $source -ne $install -or (Resolve-Path -LiteralPath $source).ProviderPath -ne $install) {
            throw 'Use the installed version-specific Start Menu shortcut.'
        }
        Test-DayDreamStopped
        Test-DayDreamRemovable
        Test-DayDreamUnchanged $install $description
        Write-Host '이 버전의 설치 폴더를 휴지통으로 보냅니다. 폴더 안에 보관할 파일이 있으면 취소하고 먼저 옮기세요.'
        Write-Host '다른 버전과 기본 프로필, 설치 위치 밖의 프로젝트와 백업은 유지합니다. 휴지통을 사용할 수 없다는 경고가 나타나면 취소하세요.'
        if ((Read-Host '표시된 폴더를 휴지통으로 보내려면 REMOVE 입력') -cne 'REMOVE') { exit 0 }
        Test-DayDreamLocation
        if ((Resolve-Path -LiteralPath $install).ProviderPath -ne $source) { throw 'Installation path changed.' }
        Test-DayDreamStopped
        Test-DayDreamRemovable
        Test-DayDreamUnchanged $install $description
        Add-Type -AssemblyName Microsoft.VisualBasic
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($install,'AllDialogs','SendToRecycleBin','ThrowException')
        $shell=New-Object -ComObject WScript.Shell
        foreach ($link in @($start,$remove)) {
            if ((Test-Path -LiteralPath $link -PathType Leaf) -and
                -not ((Get-Item -LiteralPath $link -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                $item=$shell.CreateShortcut($link)
                if ($item.Description -ceq $description -and
                    (($link -eq $start -and $item.TargetPath -eq (Join-Path $install 'daydream.cmd') -and -not $item.Arguments) -or
                     ($link -eq $remove -and $item.TargetPath -eq $power -and
                      $item.Arguments -match ('^-NoProfile -NoLogo(?: -ExecutionPolicy RemoteSigned)? -File "'+[regex]::Escape((Join-Path $install 'tools\installer.ps1'))+'" -Uninstall$')))) {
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
    Test-DayDreamStopped
    Test-DayDreamPackage $source $files
    [IO.Directory]::CreateDirectory($parent) | Out-Null
    Test-DayDreamLocation
    New-Item -ItemType Directory -Path $install -ErrorAction Stop | Out-Null
    Test-DayDreamLocation
    foreach ($name in $files) {
        $target=Join-Path $install $name
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
        [IO.File]::Copy((Join-Path $source $name),$target,$false)
    }
    Test-DayDreamPackage $install $files
    $original=Get-DayDreamInventory $install
    $shell=New-Object -ComObject WScript.Shell
    $policy=''
    if (-not (Get-ExecutionPolicy -List | Where-Object { $_.ExecutionPolicy -ne 'Undefined' })) {
        $policy=' -ExecutionPolicy RemoteSigned'
    }
    $arguments='-NoProfile -NoLogo'+$policy+' -File "'+(Join-Path $install 'tools\installer.ps1')+'" -Uninstall'
    New-DayDreamShortcut $remove $power $arguments $local
    try {
        & (Join-Path $install 'setup.cmd')
        $setupResult=$LASTEXITCODE
    } finally {
        Save-DayDreamInventory $install $description $original
    }
    if ($setupResult -ne 0) { throw 'Setup failed. Remove this version from Start Menu before reinstalling.' }
    New-DayDreamShortcut $start (Join-Path $install 'daydream.cmd') '' $install
    Write-Host "완료했습니다. 시작 메뉴에서 DayDream $version 항목을 여세요."
} catch {
    Write-Host ('[DayDream] '+$_.Exception.Message)
    if ($Uninstall) { Read-Host 'Press Enter to close' | Out-Null }
    exit 1
}

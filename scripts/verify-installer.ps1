#Requires -Version 5.1
# 主机只读预检。指定 -PrepareSandbox 后仅生成离线 Windows Sandbox 验收目录，不启动虚拟机
[CmdletBinding(DefaultParameterSetName = 'Inspect')]
param(
    [Parameter(ParameterSetName = 'Inspect')][string]$Baseline,
    [Parameter(ParameterSetName = 'Inspect')][string]$Candidate,
    [Parameter(ParameterSetName = 'Inspect')][switch]$PrepareSandbox,
    [Parameter(ParameterSetName = 'Guest')][ValidatePattern('^[a-fA-F0-9]{32}$')][string]$SandboxTicket
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:OS -ne 'Windows_NT' -or ![Environment]::Is64BitProcess) {
    throw 'Use 64-bit PowerShell on Windows.'
}

$upgradeCode = '{6E6FE8B5-B7E4-552F-8185-B3EC8CC38CE2}'
$guestInput = 'C:\LiteShellInput'
$guestOutput = 'C:\LiteShellResults'

function Read-MsiRows($Database, [string]$Table, [string[]]$Columns) {
    $fields = ($Columns | ForEach-Object { '`{0}`' -f $_ }) -join ','
    $view = $Database.OpenView(('SELECT {0} FROM `{1}`' -f $fields, $Table))
    try {
        [void]$view.Execute()
        while ($record = $view.Fetch()) {
            $row = @{}
            for ($index = 0; $index -lt $Columns.Count; $index++) {
                $row[$Columns[$index]] = $record.StringData($index + 1)
            }
            [pscustomobject]$row
        }
    } finally {
        [void]$view.Close()
    }
}

# Windows Installer 比较产品版本时仅使用前三段
function Get-MsiVersion([string]$Value) {
    if ($Value -notmatch '^\d+(\.\d+){0,3}$') { throw "Invalid MSI version $Value" }
    return [version](($Value.Split('.') + @('0','0'))[0..2] -join '.')
}

function Test-RemovalRange($Rules, [version]$Version) {
    foreach ($rule in $Rules) {
        $flags = [int]$rule.Attributes
        if ($rule.UpgradeCode -ne $upgradeCode -or ($flags -band 2) -or $rule.Remove) { continue }
        if ($rule.Language) {
            $matchesLanguage = $rule.Language.Split(',') -contains '1033'
            if ($matchesLanguage -eq [bool]($flags -band 1024)) { continue }
        }
        if ($rule.VersionMin) {
            $low = Get-MsiVersion $rule.VersionMin
            if ($Version -lt $low -or ($Version -eq $low -and !($flags -band 256))) { continue }
        }
        if ($rule.VersionMax) {
            $high = Get-MsiVersion $rule.VersionMax
            if ($Version -gt $high -or ($Version -eq $high -and !($flags -band 512))) { continue }
        }
        return $true
    }
    return $false
}

function Read-Installer([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:[\\/].+\.msi$' -or
        [IO.DriveInfo]::new($Path.Substring(0, 1)).DriveType -ne 'Fixed') {
        throw 'Supply an absolute MSI path on a local fixed drive.'
    }
    $path = (Get-Item -LiteralPath $Path -Force).FullName
    $db = $installer.OpenDatabase($path, 0)
    $properties = @{}
    Read-MsiRows $db Property Property,Value | ForEach-Object { $properties[$_.Property] = $_.Value }
    if ($properties.ProductName -cne 'LiteShell' -or $properties.Manufacturer -ne 'termarc' -or
        $properties.UpgradeCode -ne $upgradeCode -or $properties.ProductLanguage -ne '1033' -or
        $properties.ALLUSERS -ne '1' -or $db.SummaryInformation(0).Property(7) -notlike 'x64;*') {
        throw 'Expected a per-machine x64 en-US LiteShell MSI.'
    }
    $version = Get-MsiVersion $properties.ProductVersion
    $code = [Guid]::ParseExact($properties.ProductCode, 'B').ToString('B').ToUpperInvariant()
    $sequence = @{}
    Read-MsiRows $db InstallExecuteSequence Action,Sequence | ForEach-Object { $sequence[$_.Action] = [int]$_.Sequence }
    if (!($sequence.FindRelatedProducts -gt 0 -and $sequence.FindRelatedProducts -lt $sequence.InstallInitialize -and
          $sequence.InstallInitialize -lt $sequence.RemoveExistingProducts -and
          $sequence.RemoveExistingProducts -lt $sequence.InstallFinalize -and
          $sequence.RemoveFiles -and $sequence.RemoveRegistryValues -and $sequence.RemoveShortcuts)) {
        throw 'Unexpected upgrade or uninstall sequence.'
    }
    $files = @(Read-MsiRows $db File FileName,Version)
    $names = @($files | ForEach-Object { $_.FileName.Split('|')[-1] })
    # 旧版安装包未附许可证，按各自的文件清单校验升级前后的内容
    $payload = @('liteshell.exe', 'termarc-mcp-server.exe', 'sbom\LiteShell.spdx.json')
    if ($names -contains 'LICENSE.txt') { $payload += 'LICENSE.txt' }
    $desktop = $files | Where-Object { $_.FileName.Split('|')[-1] -eq 'liteshell.exe' }
    if ((Compare-Object $names ($payload | ForEach-Object { Split-Path $_ -Leaf })) -or
        (Get-MsiVersion $desktop.Version) -ne $version) {
        throw 'Unexpected payload or mismatched desktop version.'
    }
    $shortcuts = @(Read-MsiRows $db Shortcut Shortcut,Arguments)
    $uninstall = $shortcuts | Where-Object { $_.Shortcut -eq 'UninstallShortcut' }
    if ($shortcuts.Count -ne 3 -or $uninstall.Arguments -ne '/x [ProductCode]') {
        throw 'Unexpected MSI shortcuts.'
    }
    $rules = @(Read-MsiRows $db Upgrade UpgradeCode,VersionMin,VersionMax,Language,Attributes,Remove,ActionProperty)
    $conditions = @()
    if ($sequence['LaunchConditions'] -gt $sequence.FindRelatedProducts) {
        $conditions = @(Read-MsiRows $db LaunchCondition Condition | ForEach-Object { $_.Condition.Trim() })
    }
    $detectsNewer = @($rules | Where-Object {
        $_.UpgradeCode -eq $upgradeCode -and $_.ActionProperty -eq 'WIX_DOWNGRADE_DETECTED' -and
        $_.VersionMin -eq $version.ToString() -and !$_.VersionMax -and !$_.Language -and
        ([int]$_.Attributes -band 258) -eq 2
    }).Count -gt 0
    [pscustomobject]@{
        Path = $path
        Version = $version.ToString()
        ProductCode = $code
        Payload = $payload
        SHA256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash
        BlocksDowngrade = ($detectsNewer -and $conditions -contains 'NOT WIX_DOWNGRADE_DETECTED')
        SandboxOnly = [bool]($conditions -match 'LITESHELL_SANDBOX')
        Rules = $rules
    }
}

function Read-InstallerPair([string]$OldPath, [string]$NewPath) {
    $old = Read-Installer $OldPath
    $new = Read-Installer $NewPath
    if ($old.Payload -contains 'LICENSE.txt' -and $new.Payload -notcontains 'LICENSE.txt') {
        throw 'Upgrade would remove LICENSE.txt.'
    }
    if ([version]$new.Version -le [version]$old.Version -or $old.ProductCode -eq $new.ProductCode) {
        throw 'Expected a higher three-part version and a distinct ProductCode.'
    }
    if (!(Test-RemovalRange $new.Rules ([version]$old.Version))) {
        throw 'Candidate has no matching full upgrade rule for the baseline.'
    }
    [pscustomobject]@{
        Baseline = $old
        Candidate = $new
        BaselineCanRemoveCandidate = Test-RemovalRange $old.Rules ([version]$new.Version)
        CandidateCanRemoveHigherVersion = Test-RemovalRange $new.Rules ([version]'255.255.65535')
    }
}

function New-InstallerSandbox($Pair) {
    if (!$Pair.Candidate.BlocksDowngrade -or $Pair.CandidateCanRemoveHigherVersion) {
        throw 'Candidate must block downgrades before sandbox verification.'
    }
    # 两个 MSI 和旧库样本在只读目录，唯一的可写共享目录初始必须为空
    $ticket = [Guid]::NewGuid().ToString('N')
    $root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\docs\development\installer-$ticket"))
    $source = (New-Item -ItemType Directory -Path "$root\Input").FullName
    $results = (New-Item -ItemType Directory -Path "$root\Results").FullName
    Copy-Item -LiteralPath $PSCommandPath -Destination "$source\verify-installer.ps1"
    Copy-Item -LiteralPath $Pair.Baseline.Path -Destination "$source\baseline.msi.fixture"
    Copy-Item -LiteralPath $Pair.Candidate.Path -Destination "$source\candidate.msi.fixture"
    $schema = Join-Path $PSScriptRoot '..\crates\termarc-storage\migrations\0001_initial.sql'
    @'
import pathlib, sqlite3, sys
db = sqlite3.connect(sys.argv[2])
db.executescript(pathlib.Path(sys.argv[1]).read_text("utf-8"))
db.execute("INSERT INTO host_groups VALUES ('fixture','Sandbox only',1)")
db.execute("INSERT INTO hosts VALUES ('test','fixture','Sandbox','server.invalid',22,'test','password',NULL,'2026-01-01','2026-01-01')")
db.commit()
if db.execute("PRAGMA user_version").fetchone() != (1,) or db.execute("PRAGMA quick_check").fetchone() != ("ok",):
    raise RuntimeError("Invalid legacy database fixture")
db.close()
'@ | python.exe -I -B - $schema "$source\legacy.db"
    if ($LASTEXITCODE) { throw 'Unable to create a synthetic legacy SQLite database.' }
    @{
        Ticket = $ticket
        Baseline = $Pair.Baseline.SHA256
        Candidate = $Pair.Candidate.SHA256
        Database = (Get-FileHash -LiteralPath "$source\legacy.db").Hash
    } | ConvertTo-Json | Set-Content -Encoding Ascii -LiteralPath "$source\manifest.json"

    $sourceXml = [Security.SecurityElement]::Escape($source)
    $resultsXml = [Security.SecurityElement]::Escape($results)
    $config = "$root\LiteShell.wsb"
    @"
<Configuration>
  <Networking>Disable</Networking>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <AudioInput>Disable</AudioInput>
  <MappedFolders>
    <MappedFolder><HostFolder>$sourceXml</HostFolder><SandboxFolder>$guestInput</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$resultsXml</HostFolder><SandboxFolder>$guestOutput</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand>
    <Command>powershell.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File $guestInput\verify-installer.ps1 -SandboxTicket $ticket</Command>
  </LogonCommand>
</Configuration>
"@ | Set-Content -Encoding UTF8 -LiteralPath $config
    Write-Output "Prepared only. Open manually on a Windows Sandbox host: $config"
}

if ($PSCmdlet.ParameterSetName -eq 'Inspect') {
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $pair = Read-InstallerPair $Baseline $Candidate
    $pair | ConvertTo-Json -Depth 5
    if ($PrepareSandbox) { New-InstallerSandbox $pair }
    return
}

# 主机误调用必须在首次写入和启动 msiexec 之前拒绝
if ($PSScriptRoot -ne $guestInput -or
    [Security.Principal.WindowsIdentity]::GetCurrent().Name.Split('\')[-1] -ne 'WDAGUtilityAccount' -or
    !(Test-Path -LiteralPath $guestOutput -PathType Container) -or
    @(Get-ChildItem -LiteralPath $guestOutput -Force).Count) {
    throw 'Refused. Use the generated Windows Sandbox configuration and a fresh results directory.'
}
$manifest = Get-Content -Raw -LiteralPath "$guestInput\manifest.json" | ConvertFrom-Json
if ($SandboxTicket -cne $manifest.Ticket) { throw 'Sandbox ticket mismatch.' }

function Assert-IsolatedGuest {
    $machine = Get-CimInstance Win32_ComputerSystem
    if ($machine.Manufacturer -ne 'Microsoft Corporation' -or $machine.Model -ne 'Virtual Machine' -or
        [Net.NetworkInformation.NetworkInterface]::GetIsNetworkAvailable()) {
        throw 'Expected an offline Microsoft virtual machine.'
    }
    try {
        $probe = [IO.File]::Open("$guestInput\manifest.json", 'Open', 'Write', 'ReadWrite')
        $probe.Close()
        throw 'Expected a read-only input mapping.'
    } catch [UnauthorizedAccessException] {
        # 只读共享目录拒绝写入是预期结果
    }
}

$work = 'C:\LiteShellInstallerTest'
$installed = Join-Path $env:ProgramFiles 'LiteShell'
$settings = 'HKCU:\Software\termarc\LiteShell'
$arp = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'
$profileDir = Join-Path $env:APPDATA 'dev.termarc.desktop'
$dbPath = Join-Path $profileDir 'termarc.db'
$shortcuts = @(
    (Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'LiteShell.lnk')
    (Join-Path ([Environment]::GetFolderPath('CommonPrograms')) 'LiteShell\LiteShell.lnk')
    (Join-Path $installed 'Uninstall LiteShell.lnk')
)

function Invoke-GuestInstaller([string]$Step, [string[]]$Arguments) {
    Assert-IsolatedGuest
    # 工作目录和参数只含沙盒内的固定路径或已验证的产品 GUID
    $arguments += @('/qn', '/norestart', '/l*v', "$guestOutput\$Step.log")
    $process = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -ArgumentList $arguments `
        -WindowStyle Hidden -PassThru -Wait
    if ($process.ExitCode -ne 0) { throw "Windows Installer $Step exited $($process.ExitCode)." }
}

function Assert-TestData {
    if ((Get-FileHash -LiteralPath $dbPath).Hash -ne $manifest.Database) {
        throw 'Existing user data changed.'
    }
}

function Assert-Installation($Package, [string]$Image) {
    $code = $Package.ProductCode
    if ((Get-ItemPropertyValue -LiteralPath "$arp\$code" -Name DisplayVersion) -ne $Package.Version -or
        (Get-ItemPropertyValue -LiteralPath $settings -Name InstallDir).TrimEnd('\') -ne $installed) {
        throw 'Incorrect product registration or install directory.'
    }
    foreach ($file in $Package.Payload) {
        $expected = (Get-FileHash -LiteralPath "$Image\PFiles\LiteShell\$file").Hash
        if ((Get-FileHash -LiteralPath "$installed\$file").Hash -ne $expected) {
            throw "Installed file differs from the package: $file"
        }
    }
    $shell = New-Object -ComObject WScript.Shell
    foreach ($path in $shortcuts) {
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Shortcut missing: $path" }
        $link = $shell.CreateShortcut($path)
        if ($path -eq $shortcuts[2]) {
            if ($link.TargetPath -ne "$env:SystemRoot\System32\msiexec.exe" -or $link.Arguments -ne "/x $code") {
                throw 'Uninstall shortcut points to another product or executable.'
            }
        } elseif ((Get-FileHash -LiteralPath $link.TargetPath).Hash -ne
                  (Get-FileHash -LiteralPath "$installed\liteshell.exe").Hash) {
            throw "Incorrect shortcut target: $path"
        }
    }
    Assert-TestData
}

function Assert-NotInstalled {
    foreach ($path in $shortcuts + @($installed, "$arp\$oldCode", "$arp\$newCode")) {
        if (Test-Path -LiteralPath $path) { throw "Expected absent: $path" }
    }
    if ((Test-Path -LiteralPath $settings) -and (Get-Item -LiteralPath $settings).ValueCount -gt 0) {
        throw 'Installer registry values remain.'
    }
}

$report = [ordered]@{ Status = 'Failed'; Stages = @(); Ticket = $SandboxTicket }
try {
    Assert-IsolatedGuest
    $installer = New-Object -ComObject WindowsInstaller.Installer
    New-Item -ItemType Directory -Path $work | Out-Null
    foreach ($name in 'baseline', 'candidate') {
        Copy-Item -LiteralPath "$guestInput\$name.msi.fixture" -Destination "$work\$name.msi"
        if ((Get-FileHash -LiteralPath "$work\$name.msi").Hash -ne $manifest.$name) {
            throw "MSI hash mismatch: $name"
        }
    }
    $pair = Read-InstallerPair "$work\baseline.msi" "$work\candidate.msi"
    if (!$pair.Candidate.BlocksDowngrade -or $pair.CandidateCanRemoveHigherVersion) {
        throw 'Candidate downgrade protection missing.'
    }
    $report.Pair = $pair
    $oldCode = $pair.Baseline.ProductCode
    $newCode = $pair.Candidate.ProductCode
    Assert-NotInstalled
    New-Item -ItemType Directory -Path $profileDir | Out-Null
    Copy-Item -LiteralPath "$guestInput\legacy.db" -Destination $dbPath
    Assert-TestData
    $report.Stages += 'Clean guest and legacy database verified'

    foreach ($name in 'baseline', 'candidate') {
        Invoke-GuestInstaller "image-$name" @('/a', "$work\$name.msi", "TARGETDIR=$work\$name")
    }
    $report.Stages += 'Administrative images extracted'

    # 不伪造 WebView2 安装状态。沙盒断网且运行时缺失时，保留明确的阻塞结果
    $runtime = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    $versions = Get-ItemPropertyValue -LiteralPath @(
        "HKLM:\SOFTWARE\WOW6432Node\$runtime", "HKLM:\SOFTWARE\$runtime", "HKCU:\SOFTWARE\$runtime"
    ) -Name pv -ErrorAction SilentlyContinue
    if (!$versions) {
        $report.Status = 'Blocked'
        throw 'Offline sandbox does not include WebView2. No system installation attempted.'
    }

    Invoke-GuestInstaller install @('/i', "$work\baseline.msi")
    Assert-Installation $pair.Baseline "$work\baseline"
    $report.Stages += 'Baseline installed'

    $upgradeArgs = @('/i', "$work\candidate.msi")
    if ($pair.Candidate.SandboxOnly) { $upgradeArgs += 'LITESHELL_SANDBOX=1' }
    Invoke-GuestInstaller upgrade $upgradeArgs
    Assert-Installation $pair.Candidate "$work\candidate"
    if (Test-Path -LiteralPath "$arp\$oldCode") { throw 'Old product still registered.' }
    $report.Stages += 'Candidate upgraded in place'

    Invoke-GuestInstaller uninstall @('/x', $newCode)
    Assert-NotInstalled
    Assert-TestData
    $report.Stages += 'Uninstalled and legacy database preserved'
    $report.Status = 'Passed'
} catch {
    $report.Error = $_.Exception.Message
    throw
} finally {
    $report | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath "$guestOutput\result.json" -Encoding UTF8
}

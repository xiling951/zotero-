param(
    [switch]$Bootstrap,
    [switch]$DryRun,
    [string]$DryRunDir = '',
    [string]$Since = '',
    [switch]$NoLlm,
    [switch]$SkipDeeptutor,
    [switch]$SkipNotify,
    [switch]$NoToast,
    [string]$ZoteroRoot = '',
    [string]$BlogDraftsDir = '',
    [string]$DeepTutorDir = ''
)

$ErrorActionPreference = 'Stop'

function Get-IsoTimestamp {
    return (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
}

function Resolve-AbsolutePath {
    param([string]$InputPath)
    if ([string]::IsNullOrWhiteSpace($InputPath)) {
        return ''
    }
    $trimmed = $InputPath.Trim()
    if ([System.IO.Path]::IsPathRooted($trimmed)) {
        return [System.IO.Path]::GetFullPath($trimmed)
    }
    $baseDir = $PWD.ProviderPath
    return [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($baseDir, $trimmed))
}

function Write-FallbackSkippedLog {
    param([string]$Message)
    try {
        $localAppData = $env:LOCALAPPDATA
        if ([string]::IsNullOrWhiteSpace($localAppData)) {
            $localAppData = [Environment]::GetFolderPath('LocalApplicationData')
        }
        if ([string]::IsNullOrWhiteSpace($localAppData)) {
            $localAppData = $env:TEMP
        }
        $fallbackDir = [System.IO.Path]::Combine($localAppData, 'ZoteroNextWeekly')
        if (-not [System.IO.Directory]::Exists($fallbackDir)) {
            [void][System.IO.Directory]::CreateDirectory($fallbackDir)
        }
        $fallbackFile = [System.IO.Path]::Combine($fallbackDir, 'skipped.log')
        $line = "[{0}] SKIPPED: {1}" -f (Get-IsoTimestamp), $Message
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::AppendAllText($fallbackFile, $line + "`r`n", $utf8NoBom)
    }
    catch {
        # 兜底日志写入失败也保持安静退出，避免任务计划程序弹窗报错
    }
}

function Format-CommandLineArg {
    param([string]$Arg)
    if ($null -eq $Arg -or $Arg.Length -eq 0) {
        return '""'
    }
    if ($Arg -notmatch '[\s"]') {
        return $Arg
    }
    $escaped = $Arg -replace '(\\*)"', '$1$1\"'
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

function Test-Python311Candidate {
    param([string]$ExePath)
    if ([string]::IsNullOrWhiteSpace($ExePath) -or -not [System.IO.File]::Exists($ExePath)) {
        return $false
    }
    $proc = $null
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $ExePath
        $psi.Arguments = '-c "import sys; print(int(sys.version_info >= (3, 11)))"'
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
        $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        if (-not $proc.Start()) {
            return $false
        }
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit(5000)) {
            try { $proc.Kill() } catch {}
            return $false
        }
        $stdoutText = $stdoutTask.GetAwaiter().GetResult()
        [void]$stderrTask.GetAwaiter().GetResult()
        return ($proc.ExitCode -eq 0 -and $stdoutText.Trim() -eq '1')
    }
    catch {
        return $false
    }
    finally {
        if ($null -ne $proc) {
            try { $proc.Dispose() } catch {}
        }
    }
}

function Resolve-WeeklyPython {
    param([string]$RepoRoot)

    $candidates = New-Object System.Collections.Generic.List[string]

    $cmds = @(Get-Command python -All -ErrorAction SilentlyContinue)
    foreach ($cmd in $cmds) {
        if ($cmd -and $cmd.Source) {
            $candidates.Add($cmd.Source)
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $pyRoot = [System.IO.Path]::Combine($env:LOCALAPPDATA, 'Programs\Python')
        if ([System.IO.Directory]::Exists($pyRoot)) {
            $pyDirs = Get-ChildItem -LiteralPath $pyRoot -Directory -Filter 'Python3*' -ErrorAction SilentlyContinue |
                Sort-Object Name -Descending
            foreach ($dir in $pyDirs) {
                $exe = [System.IO.Path]::Combine($dir.FullName, 'python.exe')
                if ([System.IO.File]::Exists($exe)) {
                    $candidates.Add($exe)
                }
            }
        }
    }

    $venvPython = [System.IO.Path]::Combine($RepoRoot, 'pdf2zh\server\zotero-pdf2zh-next-venv\Scripts\python.exe')
    if ([System.IO.File]::Exists($venvPython)) {
        $candidates.Add($venvPython)
    }

    $seen = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($candidate in $candidates) {
        if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
        if (-not $seen.Add($candidate)) { continue }
        if (Test-Python311Candidate -ExePath $candidate) {
            return $candidate
        }
    }

    throw '未找到可用的 Python 3.11+ 解释器（已检查 PATH、LocalAppData 与本地虚拟环境）。'
}

function ConvertFrom-SummaryOutput {
    param([string]$StdoutText)

    if ([string]::IsNullOrWhiteSpace($StdoutText)) {
        return $null
    }

    $trimmed = $StdoutText.Trim()
    try {
        return ($trimmed | ConvertFrom-Json)
    }
    catch {}

    $lines = $StdoutText -split "\r?\n"
    for ($i = $lines.Length - 1; $i -ge 0; $i--) {
        $candidate = $lines[$i].Trim()
        if ($candidate.StartsWith('{') -and $candidate.EndsWith('}')) {
            try {
                return ($candidate | ConvertFrom-Json)
            }
            catch {}
        }
    }
    return $null
}

function Invoke-LogRotation {
    param(
        [string]$LogsDir,
        [int]$KeepCount = 20
    )
    if (-not [System.IO.Directory]::Exists($LogsDir)) {
        return
    }
    try {
        $files = @(Get-ChildItem -LiteralPath $LogsDir -Filter 'weekly-*.log' -File -ErrorAction SilentlyContinue |
            Sort-Object -Property @{ Expression = 'LastWriteTimeUtc'; Descending = $true }, @{ Expression = 'Name'; Descending = $true })
        if ($files.Count -gt $KeepCount) {
            $files | Select-Object -Skip $KeepCount | Remove-Item -Force -ErrorAction SilentlyContinue
        }
    }
    catch {}
}

function Send-DesktopNotification {
    param(
        [string]$Title,
        [string]$Body,
        [string]$SubText = ''
    )
    if ($NoToast) {
        return
    }
    $toastScript = [System.IO.Path]::Combine($PSScriptRoot, 'Send-WeeklyToast.ps1')
    if (-not [System.IO.File]::Exists($toastScript)) {
        return
    }
    try {
        & $toastScript -Title $Title -Body $Body -SubText $SubText
    }
    catch {
        Write-Warning ("调用 Send-WeeklyToast.ps1 失败（已忽略）：" + $_.Exception.Message)
    }
}

# 1. 路径规范化（将相对路径转为绝对路径）与挂载守卫
if ([string]::IsNullOrWhiteSpace($ZoteroRoot)) {
    $ZoteroRoot = Split-Path -Parent $PSScriptRoot
}
else {
    $ZoteroRoot = Resolve-AbsolutePath -InputPath $ZoteroRoot
}

if (-not [string]::IsNullOrWhiteSpace($DryRunDir)) {
    $DryRunDir = Resolve-AbsolutePath -InputPath $DryRunDir
}
if (-not [string]::IsNullOrWhiteSpace($BlogDraftsDir)) {
    $BlogDraftsDir = Resolve-AbsolutePath -InputPath $BlogDraftsDir
}
if (-not [string]::IsNullOrWhiteSpace($DeepTutorDir)) {
    $DeepTutorDir = Resolve-AbsolutePath -InputPath $DeepTutorDir
}

$zoteroSqlite = [System.IO.Path]::Combine($ZoteroRoot, 'runtime\library\zotero.sqlite')
if (-not [System.IO.Directory]::Exists($ZoteroRoot) -or -not [System.IO.File]::Exists($zoteroSqlite)) {
    Write-FallbackSkippedLog ("Zotero 根目录或数据库缺失（外置盘可能未挂载）：ZoteroRoot={0}，Sqlite={1}" -f $ZoteroRoot, $zoteroSqlite)
    exit 0
}

if (-not $DryRun) {
    $blogCheckPath = if (-not [string]::IsNullOrWhiteSpace($BlogDraftsDir)) {
        [System.IO.Path]::GetPathRoot($BlogDraftsDir)
    }
    elseif (-not [string]::IsNullOrWhiteSpace($env:ZOTERO_WEEKLY_BLOG_DRAFTS_DIR)) {
        [System.IO.Path]::GetPathRoot((Resolve-AbsolutePath -InputPath $env:ZOTERO_WEEKLY_BLOG_DRAFTS_DIR))
    }
    else {
        [System.IO.Path]::Combine($ZoteroRoot, 'runtime')
    }
    if (-not [string]::IsNullOrWhiteSpace($blogCheckPath) -and -not [System.IO.Directory]::Exists($blogCheckPath)) {
        Write-FallbackSkippedLog ("博客目录或盘符不可用：{0}" -f $blogCheckPath)
        exit 0
    }

    if (-not $SkipDeeptutor) {
        $effectiveDeepTutorDir = if (-not [string]::IsNullOrWhiteSpace($DeepTutorDir)) {
            $DeepTutorDir
        }
        elseif (-not [string]::IsNullOrWhiteSpace($env:ZOTERO_WEEKLY_DEEPTUTOR_HOME)) {
            Resolve-AbsolutePath -InputPath $env:ZOTERO_WEEKLY_DEEPTUTOR_HOME
        }
        elseif (-not [string]::IsNullOrWhiteSpace($env:DEEPTUTOR_HOME)) {
            Resolve-AbsolutePath -InputPath $env:DEEPTUTOR_HOME
        }
        else {
            Split-Path -Parent $ZoteroRoot
        }

        if (-not [System.IO.Directory]::Exists($effectiveDeepTutorDir)) {
            Write-FallbackSkippedLog ("DeepTutor 目录不可用（外置盘可能未挂载）：{0}" -f $effectiveDeepTutorDir)
            exit 0
        }
    }
}

# 2. 初始化运行目录与日志文件
$runtimeDir = [System.IO.Path]::Combine($ZoteroRoot, 'runtime\weekly-automation')
$logsDir = [System.IO.Path]::Combine($runtimeDir, 'logs')
if (-not [System.IO.Directory]::Exists($runtimeDir)) {
    [void][System.IO.Directory]::CreateDirectory($runtimeDir)
}
if (-not [System.IO.Directory]::Exists($logsDir)) {
    [void][System.IO.Directory]::CreateDirectory($logsDir)
}

$logStamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$logFile = [System.IO.Path]::Combine($logsDir, ("weekly-{0}.log" -f $logStamp))
$logFileName = [System.IO.Path]::GetFileName($logFile)
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-RunLog {
    param(
        [string]$Message,
        [string]$Level = 'INFO'
    )
    $line = "[{0}] [{1}] {2}" -f (Get-IsoTimestamp), $Level, $Message
    try {
        [System.IO.File]::AppendAllText($logFile, $line + "`r`n", $utf8NoBom)
    }
    catch {}
    Write-Host $line
}

# 3. 防重入锁（进程全程持有 OS 级文件句柄锁，杜绝 TOCTOU 竞态与 PID 复用误判）
$lockFile = [System.IO.Path]::Combine($runtimeDir, 'run.lock')
$lockStream = $null

function Try-AcquireRunLock {
    $stream = $null
    try {
        $stream = [System.IO.File]::Open(
            $lockFile,
            [System.IO.FileMode]::OpenOrCreate,
            [System.IO.FileAccess]::ReadWrite,
            [System.IO.FileShare]::Read
        )
        $payload = (@{
                pid       = $PID
                startedAt = (Get-IsoTimestamp)
                host      = $env:COMPUTERNAME
            } | ConvertTo-Json -Compress)
        $bytes = $utf8NoBom.GetBytes($payload + "`r`n")
        $stream.SetLength(0)
        $stream.Position = 0
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush()
        return $stream
    }
    catch [System.IO.IOException] {
        if ($null -ne $stream) {
            try { $stream.Dispose() } catch {}
        }
        $holderInfo = ''
        try {
            $readStream = [System.IO.File]::Open(
                $lockFile,
                [System.IO.FileMode]::Open,
                [System.IO.FileAccess]::Read,
                [System.IO.FileShare]::ReadWrite
            )
            try {
                $reader = New-Object System.IO.StreamReader($readStream, [System.Text.Encoding]::UTF8)
                $rawHolder = $reader.ReadToEnd().Trim()
                if (-not [string]::IsNullOrWhiteSpace($rawHolder)) {
                    $holderInfo = "（当前持锁信息：$rawHolder）"
                }
            }
            finally {
                $readStream.Dispose()
            }
        }
        catch {}

        Write-RunLog ("检测到另一个每周自动化实例正在运行{0}，本次安全跳过。" -f $holderInfo) 'WARN'
        return $null
    }
}

$exitCode = 0
try {
    Write-RunLog ("开始执行 Zotero 每周自动化：ZoteroRoot={0}，DryRun={1}，Bootstrap={2}，NoLlm={3}" -f $ZoteroRoot, [bool]$DryRun, [bool]$Bootstrap, [bool]$NoLlm)

    $lockStream = Try-AcquireRunLock
    if ($null -eq $lockStream) {
        $exitCode = 0
    }
    else {
        $pythonExe = Resolve-WeeklyPython -RepoRoot $ZoteroRoot
        Write-RunLog ("使用 Python 解释器：{0}" -f $pythonExe)

        $cliArgs = New-Object System.Collections.Generic.List[string]
        $cliArgs.Add('-m')
        $cliArgs.Add('weekly_automation.cli')
        $cliArgs.Add('--json-summary')
        $cliArgs.Add('--zotero-sqlite')
        $cliArgs.Add($zoteroSqlite)
        $cliArgs.Add('--runtime-dir')
        $cliArgs.Add($runtimeDir)

        if ($Bootstrap) { $cliArgs.Add('--bootstrap') }
        if ($DryRun) { $cliArgs.Add('--dry-run') }
        if (-not [string]::IsNullOrWhiteSpace($DryRunDir)) {
            $cliArgs.Add('--dry-run-dir')
            $cliArgs.Add($DryRunDir)
        }
        if (-not [string]::IsNullOrWhiteSpace($Since)) {
            $cliArgs.Add('--since')
            $cliArgs.Add($Since)
        }
        if ($NoLlm) { $cliArgs.Add('--no-llm') }
        if ($SkipDeeptutor) { $cliArgs.Add('--skip-deeptutor') }
        if ($SkipNotify) { $cliArgs.Add('--skip-notify') }
        if (-not [string]::IsNullOrWhiteSpace($BlogDraftsDir)) {
            $cliArgs.Add('--blog-drafts-dir')
            $cliArgs.Add($BlogDraftsDir)
        }
        if (-not [string]::IsNullOrWhiteSpace($DeepTutorDir)) {
            $cliArgs.Add('--deeptutor-home')
            $cliArgs.Add($DeepTutorDir)
        }

        $argString = ($cliArgs | ForEach-Object { Format-CommandLineArg $_ }) -join ' '
        Write-RunLog ("启动流水线命令：{0} {1}" -f $pythonExe, $argString)

        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $pythonExe
        $psi.Arguments = $argString
        $psi.WorkingDirectory = $ZoteroRoot
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
        $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
        $psi.EnvironmentVariables['PYTHONUTF8'] = '1'
        $psi.EnvironmentVariables['PYTHONIOENCODING'] = 'utf-8'
        $psi.EnvironmentVariables['ZOTERO_WEEKLY_REPO_ROOT'] = $ZoteroRoot

        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        [void]$proc.Start()
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        $proc.WaitForExit()

        $stdoutText = $stdoutTask.GetAwaiter().GetResult()
        $stderrText = $stderrTask.GetAwaiter().GetResult()
        $pyExitCode = $proc.ExitCode
        $proc.Dispose()

        if (-not [string]::IsNullOrWhiteSpace($stdoutText)) {
            Write-RunLog ("Python stdout:`r`n" + $stdoutText.TrimEnd())
        }
        if (-not [string]::IsNullOrWhiteSpace($stderrText)) {
            Write-RunLog ("Python stderr:`r`n" + $stderrText.TrimEnd()) 'WARN'
        }

        $summary = ConvertFrom-SummaryOutput -StdoutText $stdoutText

        if ($pyExitCode -eq 0 -and $null -ne $summary -and $summary.ok -eq $true) {
            $draftsCount = [int]$summary.blogDraftsCount
            $outlinesCount = [int]$summary.deeptutorOutlinesCount
            $pendingCount = [int]$summary.pendingOpsCount
            $batchId = [string]$summary.batchId
            $modeText = [string]$summary.mode
            $stateUpdated = [bool]$summary.stateUpdated
            $warningsList = if ($null -ne $summary.warnings) { @($summary.warnings) } else { @() }
            $warningsCount = $warningsList.Count
            $stateNotUpdatedAlert = (-not $DryRun) -and (-not $stateUpdated)

            $titleTags = New-Object System.Collections.Generic.List[string]
            if ($DryRun) { $titleTags.Add('Dry-Run') }
            if ($warningsCount -gt 0) { $titleTags.Add(("含 {0} 条告警" -f $warningsCount)) }
            if ($stateNotUpdatedAlert) { $titleTags.Add('水位线未更新') }

            $toastTitle = if ($DryRun) { 'Zotero 每周自动化演练完成' } else { 'Zotero 每周自动化已完成' }
            if ($titleTags.Count -gt 0) {
                $toastTitle = "{0}（{1}）" -f $toastTitle, ($titleTags -join '，')
            }

            $toastBody = "本周生成 {0} 篇草稿、{1} 份复习提纲，Zotero 有 {2} 项待确认提案" -f $draftsCount, $outlinesCount, $pendingCount
            if ($stateNotUpdatedAlert) {
                $toastBody = "{0}；水位线未更新，下次自动重试" -f $toastBody
            }

            $subParts = New-Object System.Collections.Generic.List[string]
            $subParts.Add(("批次 {0}" -f $batchId))
            if ($warningsCount -gt 0) {
                $subParts.Add(("含 {0} 条告警" -f $warningsCount))
            }
            else {
                $subParts.Add(("模式：{0}" -f $modeText))
            }
            if ($warningsCount -gt 0 -or $stateNotUpdatedAlert) {
                $subParts.Add(("日志：{0}" -f $logFileName))
            }
            $toastSub = $subParts -join ' | '

            Write-RunLog ("执行成功：{0}（{1}，stateUpdated={2}，warnings={3}）" -f $toastBody, $toastSub, $stateUpdated, $warningsCount)
            Send-DesktopNotification -Title $toastTitle -Body $toastBody -SubText $toastSub
            $exitCode = 0
        }
        else {
            $errDetail = ''
            if ($null -ne $summary -and -not [string]::IsNullOrWhiteSpace([string]$summary.error)) {
                $errDetail = [string]$summary.error
            }
            elseif (-not [string]::IsNullOrWhiteSpace($stderrText)) {
                $errDetail = (($stderrText -split "\r?\n") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Last 1)
            }
            else {
                $errDetail = "退出码 $pyExitCode"
            }

            Write-RunLog ("流水线执行失败（ExitCode={0}）：{1}" -f $pyExitCode, $errDetail) 'ERROR'
            Send-DesktopNotification -Title 'Zotero 每周自动化运行失败' -Body ("失败原因：{0}" -f $errDetail) -SubText ("日志：{0}" -f $logFile)
            $exitCode = if ($pyExitCode -ne 0) { $pyExitCode } else { 1 }
        }
    }
}
catch {
    $errMsg = $_.Exception.Message
    Write-RunLog ("入口脚本异常：{0}" -f $errMsg) 'ERROR'
    Send-DesktopNotification -Title 'Zotero 每周自动化运行失败' -Body ("入口异常：{0}" -f $errMsg) -SubText ("日志：{0}" -f $logFile)
    $exitCode = 1
}
finally {
    if ($null -ne $lockStream) {
        try { $lockStream.Dispose() } catch {}
        $lockStream = $null
        Remove-Item -LiteralPath $lockFile -Force -ErrorAction SilentlyContinue
    }
    Invoke-LogRotation -LogsDir $logsDir -KeepCount 20
}

exit $exitCode

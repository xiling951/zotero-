[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$TaskName = 'ZoteroNextWeeklyAutomation',

    [ValidateSet('Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday')]
    [string]$DayOfWeek = 'Sunday',

    [string]$At = '21:00'
)

$ErrorActionPreference = 'Stop'

# 校验时间格式
[DateTime]$parsedTime = [DateTime]::MinValue
[string[]]$timeFormats = @('H:mm', 'HH:mm', 'H:mm:ss', 'HH:mm:ss')
$okTime = [DateTime]::TryParseExact(
    $At,
    $timeFormats,
    [System.Globalization.CultureInfo]::InvariantCulture,
    [System.Globalization.DateTimeStyles]::None,
    [ref]$parsedTime
)
if (-not $okTime) {
    throw ("时间参数 -At 格式无效：'{0}'，请使用 24 小时制格式如 '21:00'。" -f $At)
}

$runScriptPath = Join-Path $PSScriptRoot 'Run-WeeklyAutomation.ps1'
if (-not (Test-Path -LiteralPath $runScriptPath)) {
    throw ("未找到入口脚本：{0}" -f $runScriptPath)
}
$runScriptAbs = (Resolve-Path -LiteralPath $runScriptPath).Path
$escapedScriptPath = $runScriptAbs -replace "'", "''"

$powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$workingDir = $env:LOCALAPPDATA
if ([string]::IsNullOrWhiteSpace($workingDir)) {
    $workingDir = [Environment]::GetFolderPath('LocalApplicationData')
}

# 内联盘符/文件守卫：外置盘未挂载时先写兜底日志并退出 0，避免任务计划程序报 0x8007010B 或找不到入口脚本
$inlineCommand = "& { `$s = '$escapedScriptPath'; if ([System.IO.File]::Exists(`$s)) { `$global:LASTEXITCODE = 0; & `$s; if (`$null -ne `$LASTEXITCODE) { exit `$LASTEXITCODE } else { exit 0 } } `$d = Join-Path `$env:LOCALAPPDATA 'ZoteroNextWeekly'; if (-not [System.IO.Directory]::Exists(`$d)) { [void][System.IO.Directory]::CreateDirectory(`$d) }; `$line = '[' + (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz') + '] SKIPPED: Entry script unavailable (drive not mounted): ' + `$s + [Environment]::NewLine; [System.IO.File]::AppendAllText((Join-Path `$d 'skipped.log'), `$line, (New-Object System.Text.UTF8Encoding(`$false))); exit 0 }"
$actionArgs = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "{0}"' -f $inlineCommand

$action = New-ScheduledTaskAction -Execute $powershellExe -Argument $actionArgs -WorkingDirectory $workingDir
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek $DayOfWeek -At $parsedTime
$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew
$currentUserId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal `
    -UserId $currentUserId `
    -LogonType Interactive `
    -RunLevel Limited
$description = 'Zotero 每周自动化：文献库只读体检与提案、Astro 博客草稿与周报、DeepTutor 学科复习提纲同步'

Write-Output '即将注册 Windows 计划任务，参数预览如下：'
Write-Output ("  任务名称    : {0}" -f $TaskName)
Write-Output ("  触发计划    : 每周 {0} {1}" -f $DayOfWeek, $parsedTime.ToString('HH:mm'))
Write-Output ("  执行程序    : {0}" -f $powershellExe)
Write-Output ("  执行参数    : {0}" -f $actionArgs)
Write-Output ("  入口脚本    : {0}" -f $runScriptAbs)
Write-Output ("  工作目录    : {0}" -f $workingDir)
Write-Output ("  运行主体    : {0}（LogonType=Interactive, RunLevel=Limited）" -f $currentUserId)
Write-Output '  任务策略    : StartWhenAvailable=True, AllowStartIfOnBatteries=True, DontStopIfGoingOnBatteries=True, MultipleInstances=IgnoreNew'

if ($PSCmdlet.ShouldProcess($TaskName, ("注册计划任务（每周 {0} {1}）" -f $DayOfWeek, $parsedTime.ToString('HH:mm')))) {
    $registered = Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Principal $principal `
        -Description $description `
        -Force

    Write-Output ("计划任务 '{0}' 已成功注册。" -f $registered.TaskName)
    try {
        $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($null -ne $info -and $null -ne $info.NextRunTime) {
            Write-Output ("下次预计运行时间：{0}" -f $info.NextRunTime)
        }
    }
    catch {}
}
else {
    Write-Output '（预览模式：未写入系统计划任务。）'
}

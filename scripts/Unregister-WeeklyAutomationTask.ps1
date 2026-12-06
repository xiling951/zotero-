[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$TaskName = 'ZoteroNextWeeklyAutomation'
)

$ErrorActionPreference = 'Stop'

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($null -eq $existing) {
    Write-Output ("计划任务 '{0}' 不存在，无需卸载。" -f $TaskName)
    exit 0
}

if ($PSCmdlet.ShouldProcess($TaskName, '卸载每周自动化计划任务')) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output ("计划任务 '{0}' 已成功卸载。" -f $TaskName)
}
else {
    Write-Output ("（预览模式：未卸载计划任务 '{0}'。）" -f $TaskName)
}

param([int]$TimeoutSec=360,[string]$Mode='live')
$ErrorActionPreference='Stop'
$taskRoot=Split-Path $PSScriptRoot -Parent
$taskControl=Join-Path $taskRoot 'runtime\terminology-integration'
$taskReport=Join-Path $taskControl ('native-'+$Mode+'.json')
$taskDeadline=(Get-Date).AddSeconds($TimeoutSec)
while((Get-Date) -lt $taskDeadline){
 if(Test-Path -LiteralPath $taskReport){
  $taskState=Get-Content -LiteralPath $taskReport -Raw -Encoding UTF8 | ConvertFrom-Json
  if($taskState.phase -in @('light','dark')){
   $taskMarker=Join-Path $taskControl ('captured-'+$taskState.phase)
   if(-not(Test-Path -LiteralPath $taskMarker)){
    & (Join-Path $PSScriptRoot 'capture_terminology_window.ps1') -OutputPath (Join-Path $taskControl ('final-'+$taskState.phase+'.png'))
    Set-Content -LiteralPath $taskMarker -Value 'captured' -Encoding ascii
   }
  }
  if($taskState.completed){Write-Output 'Native terminology acceptance completed.';exit 0}
  if($taskState.failure){Write-Output 'Native terminology acceptance reported an incomplete check.';exit 1}
  if($taskState.finishedAt){Write-Output 'Native terminology acceptance finished with an incomplete check.';exit 1}
 }
 Start-Sleep -Milliseconds 400
}
Write-Output 'Native terminology acceptance monitoring timed out.'
exit 1

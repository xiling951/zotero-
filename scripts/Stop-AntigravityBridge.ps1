param([int]$Port=8895,[switch]$Quiet)
$ErrorActionPreference='Stop'
$projectRoot=Split-Path $PSScriptRoot -Parent
$pidFile=Join-Path $projectRoot 'runtime\antigravity-bridge.pid'

if(-not(Test-Path -LiteralPath $pidFile)){
 if(-not $Quiet){Write-Output 'No Antigravity bridge PID file found.'}
 exit 0
}

$rawPid=(Get-Content -LiteralPath $pidFile -Raw).Trim()
$bridgeId=0
if(-not [int]::TryParse($rawPid,[ref]$bridgeId) -or $bridgeId -le 0){
 Remove-Item -LiteralPath $pidFile -ErrorAction SilentlyContinue
 if(-not $Quiet){Write-Output 'Removed invalid Antigravity bridge PID file.'}
 exit 0
}

$proc=Get-Process -Id $bridgeId -ErrorAction SilentlyContinue
$verified=$false
if($proc){
 try{
  $cim=Get-CimInstance Win32_Process -Filter ('ProcessId='+$bridgeId) -ErrorAction SilentlyContinue
  $cmdLine=if($cim -and $cim.CommandLine){[string]$cim.CommandLine}else{''}
  if($cmdLine -match 'antigravity_bridge\.server'){
   $verified=$true
  }
 }catch{}
 if(-not $verified){
  try{
   $health=Invoke-RestMethod ('http://127.0.0.1:'+$Port+'/health') -TimeoutSec 2
   if($health -and $health.service -eq 'zotero-antigravity-bridge' -and $proc.ProcessName -match '^python'){
    $verified=$true
   }
  }catch{}
 }
}

if($proc -and $verified){
 # Best-effort graceful session/process cleanup before ending the bridge tree.
 try{
  $null=Invoke-RestMethod -Method Post -Uri ('http://127.0.0.1:'+$Port+'/v1/sessions/reset') -ContentType 'application/json' -Body '{"shutdownProcess":true}' -TimeoutSec 3
 }catch{}
 $null=& cmd.exe /c ('taskkill /PID '+$bridgeId+' /T /F >nul 2>&1')
 if(-not $Quiet){Write-Output ('Stopped Antigravity bridge (PID '+$bridgeId+').')}
}else{
 if(-not $Quiet){Write-Output 'The recorded Antigravity bridge is no longer running (or PID was reused).'}
}

Remove-Item -LiteralPath $pidFile -ErrorAction SilentlyContinue

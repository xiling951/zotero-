param(
 [int]$Port=8895,
 [int]$TimeoutSec=15,
 [int]$IdleTimeoutSec=600,
 [switch]$Quiet
)
$ErrorActionPreference='Stop'
$projectRoot=Split-Path $PSScriptRoot -Parent
$runtime=Join-Path $projectRoot 'runtime'
if(-not(Test-Path -LiteralPath $runtime)){New-Item -ItemType Directory -Path $runtime -Force | Out-Null}
$pidFile=Join-Path $runtime 'antigravity-bridge.pid'
$healthUrl='http://127.0.0.1:'+$Port+'/health'

function Test-OwnBridge($health){
 return $null -ne $health -and $health.service -eq 'zotero-antigravity-bridge'
}

function Resolve-BridgePython(){
 $venvPython=Join-Path $projectRoot 'pdf2zh\server\zotero-pdf2zh-next-venv\Scripts\python.exe'
 $candidates=@()
 $cmd=Get-Command python -ErrorAction SilentlyContinue
 if($cmd -and $cmd.Source){$candidates+=$cmd.Source}
 if(Test-Path -LiteralPath $venvPython){$candidates+=$venvPython}
 foreach($candidate in $candidates){
  if(-not(Test-Path -LiteralPath $candidate)){continue}
  try{
   $ver=& $candidate -c "import sys; print(int(sys.version_info >= (3, 11)))" 2>$null
   if($LASTEXITCODE -eq 0 -and ($ver -join '').Trim() -eq '1'){return $candidate}
  }catch{}
 }
 throw 'Python 3.11+ is required to run antigravity_bridge/server.py.'
}

$portInUse=$false
$connection=[Net.Sockets.TcpClient]::new()
try{$connection.Connect('127.0.0.1',$Port);$portInUse=$true}catch{}finally{$connection.Dispose()}
if($portInUse){
 $health=$null
 try{$health=Invoke-RestMethod $healthUrl -TimeoutSec 3}catch{}
 if(-not(Test-OwnBridge $health)){
  throw ('Port '+$Port+' belongs to a different service. Choose -Port; no process was stopped.')
 }
 if(-not $Quiet){Write-Output ('Reusing Antigravity bridge already running on port '+$Port+'.')}
 exit 0
}

$python=Resolve-BridgePython
$env:PYTHONUTF8='1'
$env:PYTHONIOENCODING='utf-8'
$log=Join-Path $runtime 'antigravity-bridge.log'
$errorLog=Join-Path $runtime 'antigravity-bridge-error.log'
foreach($file in @($log,$errorLog)){
 if(Test-Path -LiteralPath $file){Move-Item -LiteralPath $file -Destination ($file+'.1') -Force}
}

$args=@('-u','-m','antigravity_bridge.server','--port',([string]$Port),'--idle-timeout',([string]$IdleTimeoutSec))
$proc=Start-Process -FilePath $python -WorkingDirectory $projectRoot -ArgumentList $args -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $errorLog -PassThru
$null=$proc.Handle
Set-Content -LiteralPath $pidFile -Value $proc.Id -Encoding ascii

$ready=$false
$deadline=(Get-Date).AddSeconds([Math]::Max(5,$TimeoutSec))
if(-not $Quiet){Write-Output ('Starting Antigravity bridge on port '+$Port+' ...')}
while((Get-Date) -lt $deadline){
 if($proc.HasExited){break}
 try{
  $health=Invoke-RestMethod $healthUrl -TimeoutSec 2
  if(Test-OwnBridge $health){$ready=$true;break}
 }catch{}
 Start-Sleep -Milliseconds 300
}

if(-not $ready){
 $tail=''
 if(Test-Path -LiteralPath $errorLog){$tail=(Get-Content -LiteralPath $errorLog -Tail 15 -Encoding UTF8) -join [Environment]::NewLine}
 if(-not $proc.HasExited){$null=& cmd.exe /c ('taskkill /PID '+$proc.Id+' /T /F >nul 2>&1')}
 Remove-Item -LiteralPath $pidFile -ErrorAction SilentlyContinue
 $reason=if($proc.HasExited){'exited with code '+$proc.ExitCode}else{'did not answer within '+$TimeoutSec+' s'}
 throw ('Antigravity bridge '+$reason+'. Logs: '+$errorLog+[Environment]::NewLine+$tail)
}

if(-not $Quiet){Write-Output ('Antigravity bridge ready: http://127.0.0.1:'+$Port+'/')}

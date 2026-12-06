"""Create user-launched acceptance entry: 2 baseline, 10 candidate, 5 live rounds.

No application is started here. All profiles are isolated; the existing signed-in
trial profile is used only after it is closed, keeping its protected credentials.
"""
from pathlib import Path
import json
import shutil
import zipfile

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / 'runtime/chatgpt-integration'


def diagnostic(destination):
    meta = {'manifest_version': 2, 'name': 'ChatGPT Isolated Acceptance', 'version': '1.1.0',
            'applications': {'zotero': {'id': 'chatgpt-trial-diagnostics@local', 'strict_min_version': '10.0',
                                      'strict_max_version': '10.*', 'update_url': 'https://localhost/chatgpt-trial/updates.json'}}}
    with zipfile.ZipFile(destination, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('manifest.json', json.dumps(meta))
        archive.write(ROOT / 'tests/zotero-integration/chatgpt-trial-diagnostics.js', 'bootstrap.js')


SCRIPT = r'''$ErrorActionPreference='Stop'
$taskTranscript=Join-Path $PSScriptRoot 'validation\launcher-transcript.log'
Start-Transcript -LiteralPath $taskTranscript -Append | Out-Null
$taskRoot=Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$taskTrial=Join-Path $PSScriptRoot 'trial-v2\profile'
$taskExe=Join-Path $taskRoot 'app\Zotero_win-x64\zotero.exe'
$taskLock=Join-Path $taskTrial 'parent.lock'
if(Test-Path -LiteralPath $taskLock){
 try{[IO.File]::Open($taskLock,'Open','ReadWrite','None').Dispose()}
 catch{Write-Host 'Please close the isolated trial Zotero, then run this validation entry again.'; Read-Host 'Press Enter to close';exit 1}
}
function Run-Acceptance([string]$taskProfile,[string]$taskLabel,[int]$taskTimeout){
 $taskReport=Join-Path $taskProfile 'chatgpt-acceptance.json'
 if(Test-Path -LiteralPath $taskReport){Move-Item -LiteralPath $taskReport -Destination ($taskReport+'.previous') -Force}
 Write-Host ('Checking '+$taskLabel+' ...')
 $taskProcess=Start-Process -FilePath $taskExe -ArgumentList @('-no-remote','-profile',('"'+$taskProfile+'"')) -WindowStyle Hidden -PassThru
 $null=$taskProcess.Handle
 $taskDeadline=(Get-Date).AddSeconds($taskTimeout)
 while((Get-Date) -lt $taskDeadline){
  if(Test-Path -LiteralPath $taskReport){
   $taskResult=Get-Content -LiteralPath $taskReport -Raw -Encoding UTF8 | ConvertFrom-Json
   if($taskResult.finishedAt -or $taskResult.completed){
    # Firefox/Zotero can hand off to a child and end the launcher early.
    # The profile lock, not the launcher's lifetime, is authoritative.
    $taskCloseDeadline=(Get-Date).AddSeconds(30)
    $taskUnlocked=$false
    $taskProfileLock=Join-Path $taskProfile 'parent.lock'
    while((Get-Date) -lt $taskCloseDeadline){
     try{
      if(Test-Path -LiteralPath $taskProfileLock){[IO.File]::Open($taskProfileLock,'Open','ReadWrite','None').Dispose()}
      $taskUnlocked=$true;break
     }catch{Start-Sleep -Milliseconds 250}
    }
    if(-not $taskUnlocked){throw ('Test profile did not close cleanly: '+$taskLabel+'. No process was forcibly stopped.')}
    return $taskResult
   }
  }
  Start-Sleep -Milliseconds 500
 }
 throw ('Test timed out: '+$taskLabel+'. Please close only the isolated test Zotero; no process was forcibly stopped.')
}
$taskResults=@()
foreach($taskIndex in 1..12){
 $taskProfile=Join-Path $PSScriptRoot ('validation\startup-'+$taskIndex+'\profile')
 $taskResults+=Run-Acceptance $taskProfile ('startup '+$taskIndex+'/12') 120
}
$taskCandidate=Join-Path $taskRoot 'plugins\zotero-ai-sidebar@local.xpi'
$taskInstalled=Join-Path $taskTrial 'extensions\zotero-ai-sidebar@local.xpi'
$taskProbe=Join-Path $taskTrial 'extensions\chatgpt-trial-diagnostics@local.xpi'
$taskUser=Join-Path $taskTrial 'user.js'
Copy-Item -LiteralPath $taskProbe -Destination ($taskProbe+'.before-acceptance') -Force
Copy-Item -LiteralPath $taskUser -Destination ($taskUser+'.before-acceptance') -Force
Copy-Item -LiteralPath $taskCandidate -Destination $taskInstalled -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'validation\acceptance.xpi') -Destination $taskProbe -Force
$taskLive=$null
try{
 Add-Content -LiteralPath $taskUser -Encoding UTF8 -Value 'user_pref("extensions.zotero-ai-sidebar.trialAutomation", true);'
 Add-Content -LiteralPath $taskUser -Encoding UTF8 -Value 'user_pref("extensions.zotero-ai-sidebar.acceptanceMode", "synthetic-live");'
 $taskLive=Run-Acceptance $taskTrial 'five signed-in reading rounds and local tools' 600
}finally{
 # The test add-on closes its own process; restore the normal trial entry afterwards.
 if($taskLive){
  Copy-Item -LiteralPath ($taskProbe+'.before-acceptance') -Destination $taskProbe -Force
  Copy-Item -LiteralPath ($taskUser+'.before-acceptance') -Destination $taskUser -Force
 }
}
$taskSummary=@{startups=$taskResults;live=$taskLive;finishedAt=(Get-Date).ToUniversalTime().ToString('o')}
$taskSummary | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'validation\summary.json') -Encoding UTF8
Write-Host 'Validation finished. Reports contain checks and counts, not login credentials or answer text.'
Stop-Transcript | Out-Null
'''


def main():
    target = BASE / 'validation'
    target.mkdir(parents=True, exist_ok=True)
    diagnostic(target / 'acceptance.xpi')
    for ordinal in range(1, 13):
        case = target / f'startup-{ordinal}'
        profile, library = case / 'profile', case / 'library'
        extensions = profile / 'extensions'
        extensions.mkdir(parents=True, exist_ok=True)
        library.mkdir(exist_ok=True)
        source = ROOT / 'runtime/chatgpt-integration/baseline/plugins/zotero-ai-sidebar@local.xpi' if ordinal <= 2 else ROOT / 'plugins/zotero-ai-sidebar@local.xpi'
        shutil.copy2(source, extensions / 'zotero-ai-sidebar@local.xpi')
        shutil.copy2(ROOT / 'plugins/zotero-ai-sidebar-dark-mode@local.xpi', extensions / 'zotero-ai-sidebar-dark-mode@local.xpi')
        shutil.copy2(target / 'acceptance.xpi', extensions / 'chatgpt-trial-diagnostics@local.xpi')
        prefs = {'extensions.zotero.dataDir': str(library), 'extensions.zotero.useDataDir': True,
                 'extensions.autoDisableScopes': 0, 'extensions.zotero.firstRun2': False,
                 'extensions.zotero.firstRunGuidance': False, 'extensions.zotero-ai-sidebar.acceptanceMode': 'baseline-start' if ordinal <= 2 else 'cold-start',
                 'network.manage-offline-status': False, 'network.online': ordinal <= 7, 'browser.offline': ordinal > 7,
                 'extensions.zotero-ai-sidebar.acceptanceOffline': ordinal > 7}
        (profile / 'user.js').write_text(''.join('user_pref('+json.dumps(k)+', '+json.dumps(v)+');\n' for k, v in prefs.items()), encoding='utf-8')
    (BASE / 'Validate-ChatGPT.ps1').write_text(SCRIPT.replace('\\"', '"'), encoding='utf-8-sig')
    (BASE / 'Validate-ChatGPT.cmd').write_bytes(b'@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Validate-ChatGPT.ps1"\r\necho.\r\necho Validation window will remain open; details are saved under validation.\r\npause\r\n')
    print('Acceptance entry prepared. No Zotero process started; no live user profile changed.')


if __name__ == '__main__':
    main()

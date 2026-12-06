param(
 [string]$DataDirectory=(Join-Path $env:LOCALAPPDATA 'metasequoiaime'),
 [string]$InstallDirectory=(Join-Path $env:LOCALAPPDATA 'ZoteroReaderTools\ShuiQuickAdd'),
 [string]$ServerDirectory='C:\Program Files\metasequoiaime\server',
 [switch]$NoStart,[switch]$NoAutostart
)
$ErrorActionPreference='Stop'
$taskRoot=Split-Path $PSScriptRoot -Parent
if(-not(Test-Path -LiteralPath (Join-Path $DataDirectory '.metasequoiaime-data'))){throw 'Valid Shui data directory required'}
$taskPython=(Get-Command python -ErrorAction Stop).Source
$taskCompiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if(-not(Test-Path -LiteralPath $taskCompiler)){throw '.NET Framework C# compiler unavailable'}
New-Item -ItemType Directory -Path $InstallDirectory -Force | Out-Null
$InstallDirectory=(& $taskPython -c 'from pathlib import Path; import sys; print(Path(sys.argv[1]).resolve())' $InstallDirectory).Trim()
Copy-Item -LiteralPath (Join-Path $taskRoot 'ime\quick_add.py') -Destination (Join-Path $InstallDirectory 'quick_add.py')
$taskSettings=@{python=$taskPython;dataDirectory=(Resolve-Path -LiteralPath $DataDirectory).Path;dictionaryDirectory=(Join-Path $ServerDirectory 'dict\mandarin')}
$taskSettings | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $InstallDirectory 'settings.json') -Encoding UTF8
$taskReferences=@('System.dll','System.Core.dll','System.Drawing.dll','System.Windows.Forms.dll','System.Web.Extensions.dll')
foreach($taskAssembly in @('UIAutomationClient','UIAutomationTypes','WindowsBase')){
 $taskResolved=Get-ChildItem -LiteralPath (Join-Path $env:WINDIR ('Microsoft.NET\assembly\GAC_MSIL\'+$taskAssembly)) -Recurse -Filter ($taskAssembly+'.dll') | Where-Object {$_.Length -gt 1000} | Select-Object -First 1
 if(-not $taskResolved){throw ('Required .NET assembly missing: '+$taskAssembly)}
 $taskReferences+=$taskResolved.FullName
}
$taskArgs=@('/nologo','/target:winexe',('/out:'+(Join-Path $InstallDirectory 'ShuiQuickAdd.exe')))
foreach($taskReference in $taskReferences){$taskArgs+=('/reference:'+$taskReference)}
$taskArgs+=(Join-Path $taskRoot 'ime\ShuiQuickAdd.cs')
& $taskCompiler @taskArgs
if($LASTEXITCODE -ne 0){throw 'Selection helper compilation failed'}
& $taskPython (Join-Path $InstallDirectory 'quick_add.py') backup --data-dir $DataDirectory --dictionary-dir (Join-Path $ServerDirectory 'dict\mandarin') --state-dir (Join-Path $InstallDirectory 'state')
if($LASTEXITCODE -ne 0){throw 'Dictionary backup failed; helper was not started'}
if(-not $NoAutostart){
 $taskShell=New-Object -ComObject WScript.Shell
 $taskStartup=[Environment]::GetFolderPath('Startup')
 $taskShortcut=$taskShell.CreateShortcut((Join-Path $taskStartup '水杉选词入库.lnk'))
 $taskShortcut.TargetPath=Join-Path $InstallDirectory 'ShuiQuickAdd.exe'
 $taskShortcut.WorkingDirectory=$InstallDirectory
 $taskShortcut.Description='选择词组后按 Ctrl+I，核对拼音后入库'
 $taskShortcut.Save()
}
if(-not $NoStart){Start-Process -FilePath (Join-Path $InstallDirectory 'ShuiQuickAdd.exe') -WorkingDirectory $InstallDirectory -WindowStyle Hidden}
Write-Output 'Shui selection helper installed with a private dictionary backup. Shortcut: Ctrl+I.'

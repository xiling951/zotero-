param([string]$UvPath='uv')
$ErrorActionPreference='Stop'
$projectRoot=Split-Path $PSScriptRoot -Parent
$environment=Join-Path $projectRoot 'ocr\runtime'
$python=Join-Path $environment 'Scripts\python.exe'
Get-Command $UvPath -ErrorAction Stop | Out-Null
if(-not(Test-Path -LiteralPath $python)) {
 & $UvPath venv $environment --python 3.11
 if($LASTEXITCODE){throw 'Could not create OCR environment'}
}
& $UvPath pip install --python $python -r (Join-Path $projectRoot 'ocr\requirements.lock')
if($LASTEXITCODE){throw 'Could not install OCR dependencies'}
Write-Output 'Local OCR environment is ready. The Zotero OCR menu does not require a server or API key.'

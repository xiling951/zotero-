param([Parameter(Mandatory=$true)][ValidateSet('Protect','Unprotect')][string]$Operation)
# One-time, same-Windows-user profile transfer. Plaintext is pipe-only, never argv or a file.
$ErrorActionPreference='Stop'
try {
 [Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
 [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
 Add-Type -AssemblyName System.Security
 $taskInput=[Console]::In.ReadToEnd()
 if($taskInput.Length -gt 262144){throw 'Input too large'}
 $taskEntropy=[Text.Encoding]::UTF8.GetBytes('Zotero AI Sidebar SIWC profile transfer v1')
 if($Operation -eq 'Protect'){
  $taskBytes=[Text.Encoding]::UTF8.GetBytes($taskInput)
  $taskProtected=[Security.Cryptography.ProtectedData]::Protect($taskBytes,$taskEntropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write([Convert]::ToBase64String($taskProtected))
 }else{
  $taskProtected=[Convert]::FromBase64String($taskInput.Trim())
  $taskBytes=[Security.Cryptography.ProtectedData]::Unprotect($taskProtected,$taskEntropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write([Text.Encoding]::UTF8.GetString($taskBytes))
 }
 exit 0
}catch{
 [Console]::Error.Write('Protected profile transfer failed. No credential details are logged.')
 exit 1
}

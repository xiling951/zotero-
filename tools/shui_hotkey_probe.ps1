param([switch]$Confirm,[switch]$RefreshCache)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;using System.Runtime.InteropServices;
public class ShuiProbe {
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c,string title);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern void keybd_event(byte vk,byte scan,uint flags,UIntPtr extra);
}
'@
if($RefreshCache){
 foreach($taskKey in @(0x11,0x12,0x10,0x43)){[ShuiProbe]::keybd_event($taskKey,0,0,[UIntPtr]::Zero)}
 foreach($taskKey in @(0x43,0x10,0x12,0x11)){[ShuiProbe]::keybd_event($taskKey,0,2,[UIntPtr]::Zero)}
}elseif($Confirm){
 $taskWindow=[ShuiProbe]::FindWindow([NullString]::Value,'水杉 · 选词入库')
 if($taskWindow -eq [IntPtr]::Zero){throw 'Controlled confirmation window not found'}
 [void][ShuiProbe]::SetForegroundWindow($taskWindow)
 Start-Sleep -Milliseconds 200
 [ShuiProbe]::keybd_event(0x0D,0,0,[UIntPtr]::Zero)
 [ShuiProbe]::keybd_event(0x0D,0,2,[UIntPtr]::Zero)
}else{
 $taskWindow=[ShuiProbe]::FindWindow([NullString]::Value,'Shui selected text fixture')
 if($taskWindow -eq [IntPtr]::Zero){throw 'Controlled selection fixture not found'}
 [void][ShuiProbe]::SetForegroundWindow($taskWindow)
 Start-Sleep -Milliseconds 200
 foreach($taskKey in @(0x11,0x49)){[ShuiProbe]::keybd_event($taskKey,0,0,[UIntPtr]::Zero)}
 foreach($taskKey in @(0x49,0x11)){[ShuiProbe]::keybd_event($taskKey,0,2,[UIntPtr]::Zero)}
}
Write-Output 'Controlled hotkey input sent.'

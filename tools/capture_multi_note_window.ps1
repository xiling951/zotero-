param([Parameter(Mandatory=$true)][string]$OutputPath,[Parameter(Mandatory=$true)][int]$TaskProcessID,[ValidateSet('zotero','ShuiQuickAdd')][string]$ExpectedProcessName='zotero')
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;using System.Runtime.InteropServices;
public class MultiNoteCapture {
 [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left,Top,Right,Bottom; }
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int cmd);
}
'@
$taskProcess=Get-Process -Id $TaskProcessID
if($taskProcess.ProcessName -ne $ExpectedProcessName -or $taskProcess.MainWindowHandle -eq 0){throw 'Controlled window unavailable'}
if([MultiNoteCapture]::IsIconic($taskProcess.MainWindowHandle)){
 [void][MultiNoteCapture]::ShowWindow($taskProcess.MainWindowHandle,9)
 Start-Sleep -Milliseconds 400
}
$taskRect=[MultiNoteCapture+Rect]::new()
[void][MultiNoteCapture]::GetWindowRect($taskProcess.MainWindowHandle,[ref]$taskRect)
if(($taskRect.Right-$taskRect.Left) -lt 400 -or ($taskRect.Bottom-$taskRect.Top) -lt 240){throw 'Controlled capture is too small to review'}
$taskBitmap=[Drawing.Bitmap]::new($taskRect.Right-$taskRect.Left,$taskRect.Bottom-$taskRect.Top)
$taskGraphics=[Drawing.Graphics]::FromImage($taskBitmap)
$taskDC=$taskGraphics.GetHdc()
try{$taskCaptured=[MultiNoteCapture]::PrintWindow($taskProcess.MainWindowHandle,$taskDC,2)}finally{$taskGraphics.ReleaseHdc($taskDC)}
try{
 if(-not $taskCaptured){throw 'Controlled note window capture failed'}
 $taskBitmap.Save($OutputPath)
}finally{$taskGraphics.Dispose();$taskBitmap.Dispose()}
Write-Output 'Controlled multi-note capture saved.'

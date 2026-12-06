param([Parameter(Mandatory=$true)][string]$OutputPath)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;using System.Text;using System.Runtime.InteropServices;
public class ChatGPTSettingsCapture {
 public delegate bool Callback(IntPtr h,IntPtr p);
 [StructLayout(LayoutKind.Sequential)] public struct Rect {public int Left,Top,Right,Bottom;}
 [DllImport("user32.dll")] public static extern bool EnumWindows(Callback c,IntPtr p);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
}
'@
$script:taskHandles=[Collections.Generic.List[IntPtr]]::new()
[void][ChatGPTSettingsCapture]::EnumWindows({param($h,$p)
 $t=[Text.StringBuilder]::new(128)
 [void][ChatGPTSettingsCapture]::GetWindowText($h,$t,128)
 if($t.ToString() -eq 'ChatGPT 订阅连接'){$script:taskHandles.Add($h)}
 return $true
},[IntPtr]::Zero)
if($script:taskHandles.Count -ne 1){throw 'Expected one controlled settings window'}
$taskRect=[ChatGPTSettingsCapture+Rect]::new()
[void][ChatGPTSettingsCapture]::GetWindowRect($script:taskHandles[0],[ref]$taskRect)
$taskBitmap=[Drawing.Bitmap]::new($taskRect.Right-$taskRect.Left,$taskRect.Bottom-$taskRect.Top)
$taskGraphics=[Drawing.Graphics]::FromImage($taskBitmap)
$taskDC=$taskGraphics.GetHdc()
try{$taskCaptured=[ChatGPTSettingsCapture]::PrintWindow($script:taskHandles[0],$taskDC,2)}finally{$taskGraphics.ReleaseHdc($taskDC)}
try{
 if(-not $taskCaptured){throw 'Controlled window capture failed'}
 $taskBitmap.Save($OutputPath)
}finally{$taskGraphics.Dispose();$taskBitmap.Dispose()}
Write-Output 'Controlled settings capture saved.'

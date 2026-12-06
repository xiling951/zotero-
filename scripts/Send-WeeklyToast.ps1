param(
    [Parameter(Mandatory = $true)]
    [string]$Title,

    [Parameter(Mandatory = $true)]
    [string]$Body,

    [string]$SubText = '',

    [switch]$NoNotify
)

$ErrorActionPreference = 'Stop'

if ($NoNotify) {
    exit 0
}

function Send-WinRtToast {
    param(
        [string]$ToastTitle,
        [string]$ToastBody,
        [string]$ToastSubText
    )

    $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'

    [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    [void][Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
    [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]

    $escapedTitle = [System.Security.SecurityElement]::Escape($ToastTitle)
    $escapedBody = [System.Security.SecurityElement]::Escape($ToastBody)
    $subTextNode = ''
    if (-not [string]::IsNullOrWhiteSpace($ToastSubText)) {
        $escapedSubText = [System.Security.SecurityElement]::Escape($ToastSubText)
        $subTextNode = "`r`n      <text placement=`"attribution`">$escapedSubText</text>"
    }

    $toastXml = @"
<toast>
  <visual>
    <binding template="ToastGeneric">
      <text>$escapedTitle</text>
      <text>$escapedBody</text>$subTextNode
    </binding>
  </visual>
</toast>
"@

    $xmlDoc = New-Object Windows.Data.Xml.Dom.XmlDocument
    $xmlDoc.LoadXml($toastXml)

    $toast = New-Object Windows.UI.Notifications.ToastNotification $xmlDoc
    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
    $notifier.Show($toast)
}

function Send-NotifyIconFallback {
    param(
        [string]$TipTitle,
        [string]$TipBody,
        [string]$TipSubText
    )

    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing

    $notifyIcon = $null
    try {
        $notifyIcon = New-Object System.Windows.Forms.NotifyIcon
        $notifyIcon.Icon = [System.Drawing.SystemIcons]::Information
        $notifyIcon.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Info
        $notifyIcon.BalloonTipTitle = $TipTitle

        $fullText = $TipBody
        if (-not [string]::IsNullOrWhiteSpace($TipSubText)) {
            $fullText = "$TipBody`r`n$TipSubText"
        }
        $notifyIcon.BalloonTipText = $fullText
        $notifyIcon.Visible = $true
        $notifyIcon.ShowBalloonTip(5000)
        Start-Sleep -Milliseconds 300
    }
    finally {
        if ($null -ne $notifyIcon) {
            try { $notifyIcon.Visible = $false } catch {}
            try { $notifyIcon.Dispose() } catch {}
        }
    }
}

try {
    Send-WinRtToast -ToastTitle $Title -ToastBody $Body -ToastSubText $SubText
    exit 0
}
catch {
    $winrtErr = $_.Exception.Message
    try {
        Send-NotifyIconFallback -TipTitle $Title -TipBody $Body -TipSubText $SubText
        exit 0
    }
    catch {
        $fallbackErr = $_.Exception.Message
        Write-Warning ("桌面通知发送失败（已忽略，不影响主流程）：WinRT={0}；NotifyIcon={1}" -f $winrtErr, $fallbackErr)
        exit 0
    }
}

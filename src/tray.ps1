param(
  [Parameter(Mandatory=$true)][string]$Url,
  [Parameter(Mandatory=$true)][int]$Port,
  [Parameter(Mandatory=$true)][string]$Profile,
  [Parameter(Mandatory=$true)][string]$Browser
)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$bmp = New-Object System.Drawing.Bitmap 32, 32
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)
$brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(12,122,98))
$g.FillEllipse($brush, 1, 1, 30, 30)
$font = New-Object System.Drawing.Font('Segoe UI', 15, [System.Drawing.FontStyle]::Bold)
$g.DrawString('Z', $font, [System.Drawing.Brushes]::White, 8, 4)
$g.Dispose()
$icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $icon
$notify.Text = 'ZhsMastery'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$openItem = $menu.Items.Add('打开面板')
$winScript = Join-Path (Split-Path -Parent $PSCommandPath) 'window.ps1'
function Show-Panel {
  $ok = $false
  if (Test-Path $winScript) {
    try {
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $winScript -Title '智慧树 · 掌握度助手' -Action activate
      if ($out -contains 'ok') { $ok = $true }
    } catch {}
  }
  if (-not $ok) {
    Start-Process -FilePath $Browser -ArgumentList @('--app=' + $Url, '--user-data-dir=' + $Profile, '--no-first-run')
  }
}
$openItem.Add_Click({ Show-Panel })
$exitItem = $menu.Items.Add('退出')
$exitItem.Add_Click({
  try { Invoke-WebRequest -Uri ('http://127.0.0.1:' + $Port + '/api/quit') -UseBasicParsing -TimeoutSec 3 | Out-Null } catch {}
  $notify.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})
$notify.ContextMenuStrip = $menu
$notify.Add_DoubleClick({ Show-Panel })

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 3000
$timer.Add_Tick({
  try { Invoke-WebRequest -Uri ('http://127.0.0.1:' + $Port + '/api/ping') -UseBasicParsing -TimeoutSec 1 | Out-Null }
  catch {
    $notify.Visible = $false
    [System.Windows.Forms.Application]::Exit()
  }
})
$timer.Start()
[System.Windows.Forms.Application]::Run()

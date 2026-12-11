param(
  [string]$Title = '',
  [int]$Dark = 0,
  [string]$Caption = 'FAFBFD',
  [string]$Text = '16212C',
  [string]$Border = 'E3E8EE'
)
$src = @"
using System;
using System.Runtime.InteropServices;
public class ZW {
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);
  [DllImport("dwmapi.dll")]
  public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
}
"@
Add-Type -TypeDefinition $src -ErrorAction SilentlyContinue
$h = [IntPtr]::Zero
for ($i = 0; $i -lt 50; $i++) {
  $h = [ZW]::FindWindow($null, $Title)
  if ($h -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 300
}
if ($h -eq [IntPtr]::Zero) { Write-Output 'window-not-found'; exit 1 }
function ToColor([string]$hex) {
  $r = [Convert]::ToInt32($hex.Substring(0,2),16)
  $g = [Convert]::ToInt32($hex.Substring(2,2),16)
  $b = [Convert]::ToInt32($hex.Substring(4,2),16)
  return (($b -shl 16) -bor ($g -shl 8) -bor $r)
}
$d = $Dark
[void][ZW]::DwmSetWindowAttribute($h, 20, [ref]$d, 4)
$c = ToColor $Caption; [void][ZW]::DwmSetWindowAttribute($h, 35, [ref]$c, 4)
$t = ToColor $Text;    [void][ZW]::DwmSetWindowAttribute($h, 36, [ref]$t, 4)
$b2 = ToColor $Border; [void][ZW]::DwmSetWindowAttribute($h, 34, [ref]$b2, 4)
Write-Output 'ok'
exit 0

param(
  [string]$Title = '',
  [string]$Action = 'activate'
)
$src = @"
using System;
using System.Runtime.InteropServices;
public class ZWin {
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern IntPtr FindWindow(string cls, string name);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
Add-Type -TypeDefinition $src -ErrorAction SilentlyContinue
$h = [ZWin]::FindWindow($null, $Title)
if ($h -eq [IntPtr]::Zero) { Write-Output 'notfound'; exit 1 }
if ($Action -eq 'activate') {
  if ([ZWin]::IsIconic($h)) { [void][ZWin]::ShowWindow($h, 9) }
  [void][ZWin]::SetForegroundWindow($h)
  Write-Output 'ok'
  exit 0
}
Write-Output 'found'
exit 0

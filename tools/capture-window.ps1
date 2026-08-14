# Captures the app's main window to a PNG so the shell can be verified
# visually rather than through HTTP, which the app's browser-trust fence
# answers differently for non-browser clients.
#
# Uses PrintWindow with PW_RENDERFULLCONTENT rather than a screen-region grab:
# the window renders itself into an off-screen DC, so an occluding window is
# never captured and nothing unrelated to the app leaks into the image.

param(
    # Dev runs report as "electron"; an installed build reports as its productName.
    [string[]]$ProcessName = @('DeepSeek Harness', 'electron')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

Add-Type @'
using System;
using System.Runtime.InteropServices;
public struct RECT { public int Left, Top, Right, Bottom; }
public class Win32 {
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
'@

$target = Get-Process -Name $ProcessName -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowTitle } | Select-Object -First 1
if (-not $target) { throw "no window found for: $($ProcessName -join ', ')" }

$handle = $target.MainWindowHandle
# A minimized window has nothing to render; restore without stealing focus.
if ([Win32]::IsIconic($handle)) {
    [Win32]::ShowWindow($handle, 4) | Out-Null   # SW_SHOWNOACTIVATE
    Start-Sleep -Milliseconds 700
}

$rect = New-Object RECT
[Win32]::GetWindowRect($handle, [ref]$rect) | Out-Null
$width  = $rect.Right - $rect.Left
$height = $rect.Bottom - $rect.Top

$bmp = New-Object System.Drawing.Bitmap($width, $height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [Win32]::PrintWindow($handle, $hdc, 2)     # PW_RENDERFULLCONTENT
$g.ReleaseHdc($hdc)
$g.Dispose()
if (-not $ok) { $bmp.Dispose(); throw 'PrintWindow failed' }

$out = Join-Path $env:TEMP 'dsh-window.png'
$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

Write-Host "title=$($target.MainWindowTitle) size=${width}x${height} -> $out"

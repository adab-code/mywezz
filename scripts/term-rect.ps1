# Devuelve el rectángulo exacto del viewport del terminal integrado de VS Code.
#
# La fuente primaria es el árbol de UI Automation: xterm.js publica el elemento
# `xterm-screen` con sus bounds en píxeles físicos, que es exactamente el
# sistema de coordenadas que entrega el hook WH_MOUSE_LL. No depende del tema
# ni del tamaño del panel.
#
# Requiere `editor.accessibilitySupport: "on"` (la extensión lo activa sola).
# Como respaldo, si UIA no está disponible, se mantiene la detección por color.
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

function Get-UiaRect {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $code = Get-Process Code -ErrorAction SilentlyContinue |
          Where-Object { $_.MainWindowHandle -ne 0 } |
          Select-Object -First 1
  if (-not $code) { return $null }
  $winCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $code.Id)
  $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $winCond)
  if (-not $win) { return $null }
  $screenCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ClassNameProperty, 'xterm-screen')
  $screens = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $screenCond)
  if (-not $screens -or $screens.Count -eq 0) { return $null }
  # Si hay varios paneles, elegir el que tiene el foco (o el más grande).
  $best = $null
  foreach ($s in $screens) {
    $rr = $s.Current.BoundingRectangle
    if ($rr.Width -lt 100 -or $rr.Height -lt 40) { continue }
    if (-not $best -or ($rr.Width * $rr.Height) -gt ($best.Width * $best.Height)) { $best = $rr }
  }
  if (-not $best) { return $null }
  return [pscustomobject]@{
    X = [int]$best.X; Y = [int]$best.Y
    W = [int]$best.Width; H = [int]$best.Height
  }
}

$rect = Get-UiaRect
if ($rect) {
  Write-Output ("RECT " + $rect.X + " " + $rect.Y + " " + $rect.W + " " + $rect.H)
  exit 0
}

# --- respaldo: detección por color (tema por defecto) ---
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class TermRectNative {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left,Top,Right,Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[TermRectNative]::SetProcessDPIAware() | Out-Null
$code = Get-Process Code -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $code) { exit 1 }
$r = New-Object TermRectNative+RECT
[TermRectNative]::GetWindowRect([IntPtr]$code.MainWindowHandle, [ref]$r) | Out-Null
$w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
if ($w -lt 200 -or $h -lt 200) { exit 1 }
$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
$g.Dispose()
$editor = $bmp.GetPixel([int]($w / 2), [int]($h / 3))
function Same([object]$p, [object]$q, [int]$tol) {
  return (([Math]::Abs($p.R - $q.R) -le $tol) -and
          ([Math]::Abs($p.G - $q.G) -le $tol) -and
          ([Math]::Abs($p.B - $q.B) -le $tol))
}
$rows = New-Object System.Collections.ArrayList
for ($y = $h - 4; $y -ge [int]($h * 0.45); $y -= 2) {
  $counts = @{}; $total = 0
  for ($x = 110; $x -lt $w - 4; $x += 8) {
    $p = $bmp.GetPixel($x, $y); $key = "$($p.R),$($p.G),$($p.B)"
    if (-not $counts.ContainsKey($key)) { $counts[$key] = 0 }
    $counts[$key]++; $total++
  }
  if ($total -lt 10) { continue }
  $top = $counts.GetEnumerator() | Sort-Object -Property Value -Descending | Select-Object -First 1
  if (($top.Value / $total) -lt 0.6) { continue }
  $parts = $top.Key -split ','
  $color = [pscustomobject]@{ R=[int]$parts[0]; G=[int]$parts[1]; B=[int]$parts[2] }
  if (Same $color $editor 3) { continue }
  [void]$rows.Add([pscustomobject]@{ Y=$y; Key=$top.Key; Color=$color })
}
if ($rows.Count -lt 8) { $bmp.Dispose(); exit 1 }
$groups = New-Object System.Collections.ArrayList
$cur = New-Object System.Collections.ArrayList
foreach ($row in $rows) {
  if ($cur.Count -eq 0 -or ($cur[$cur.Count-1].Key -eq $row.Key -and
      $cur[$cur.Count-1].Y - $row.Y -le 6)) { [void]$cur.Add($row) }
  else {
    [void]$groups.Add([pscustomobject]@{ Key=$cur[0].Key; Color=$cur[0].Color;
      Top=$cur[$cur.Count-1].Y; Bottom=$cur[0].Y; Rows=$cur.Count })
    $cur = New-Object System.Collections.ArrayList
    [void]$cur.Add($row)
  }
}
if ($cur.Count -gt 0) {
  [void]$groups.Add([pscustomobject]@{ Key=$cur[0].Key; Color=$cur[0].Color;
    Top=$cur[$cur.Count-1].Y; Bottom=$cur[0].Y; Rows=$cur.Count })
}
$best = $groups | Sort-Object -Property Rows -Descending | Select-Object -First 1
$span = $best.Bottom - $best.Top + 1
if ($span -lt 40) { $bmp.Dispose(); exit 1 }
$mid = [int](($best.Top + $best.Bottom) / 2)
$left = -1; $right = -1
for ($x = 100; $x -lt $w; $x += 2) {
  if (Same $bmp.GetPixel($x, $mid) $best.Color 3) {
    if ($left -lt 0) { $left = $x }
    $right = $x
  }
}
$bmp.Dispose()
if ($left -lt 0 -or $right -le $left + 100) { exit 1 }
Write-Output ("RECT " + ($r.Left + $left) + " " + ($r.Top + $best.Top) + " " +
              ($right - $left + 1) + " " + $span)

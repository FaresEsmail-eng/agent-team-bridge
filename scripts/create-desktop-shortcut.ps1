param(
  [string]$ShortcutName = "Agent Team Bridge"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$AssetsDir = Join-Path $RepoRoot "assets"
$IcoPath = Join-Path $AssetsDir "app.ico"
$VbsPath = Join-Path $RepoRoot "scripts\launch-ui.vbs"
$DesktopDir = [Environment]::GetFolderPath("Desktop")
$ShortcutPath = Join-Path $DesktopDir "$ShortcutName.lnk"

# Generate assets\app.ico cleanly if not already present (64x64 PNG-in-ICO, supported on Windows Vista+)
if (-not (Test-Path $IcoPath)) {
  Add-Type -AssemblyName System.Drawing
  $size = 64
  $bmp = New-Object System.Drawing.Bitmap($size, $size)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)

  # Rounded dark navy background
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $r = 14
  $rect = New-Object System.Drawing.Rectangle(4, 4, 56, 56)
  $path.AddArc($rect.X, $rect.Y, $r, $r, 180, 90)
  $path.AddArc($rect.Right - $r, $rect.Y, $r, $r, 270, 90)
  $path.AddArc($rect.Right - $r, $rect.Bottom - $r, $r, $r, 0, 90)
  $path.AddArc($rect.X, $rect.Bottom - $r, $r, $r, 90, 90)
  $path.CloseFigure()

  $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 15, 23, 42))
  $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 56, 189, 248), 2.5)
  $g.FillPath($bgBrush, $path)
  $g.DrawPath($borderPen, $path)

  # Connecting team lines
  $linePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(220, 226, 232, 240), 2.5)
  $g.DrawLine($linePen, 21, 23, 43, 23)
  $g.DrawLine($linePen, 21, 23, 32, 43)
  $g.DrawLine($linePen, 43, 23, 32, 43)

  # Three agent nodes (Antigravity sky, Claude amber, Codex emerald)
  $skyBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 56, 189, 248))
  $amberBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 245, 158, 11))
  $emeraldBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 16, 185, 129))
  $g.FillEllipse($skyBrush, 14, 16, 14, 14)
  $g.FillEllipse($amberBrush, 36, 16, 14, 14)
  $g.FillEllipse($emeraldBrush, 25, 36, 14, 14)

  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngBytes = $ms.ToArray()

  # Write valid single-image ICO container wrapping the 64x64 PNG
  $icoStream = [System.IO.File]::Create($IcoPath)
  $bw = New-Object System.IO.BinaryWriter($icoStream)
  $bw.Write([UInt16]0)            # Reserved
  $bw.Write([UInt16]1)            # Type: Icon
  $bw.Write([UInt16]1)            # Image count
  $bw.Write([Byte]64)             # Width
  $bw.Write([Byte]64)             # Height
  $bw.Write([Byte]0)              # Color count
  $bw.Write([Byte]0)              # Reserved
  $bw.Write([UInt16]1)            # Planes
  $bw.Write([UInt16]32)           # BitCount
  $bw.Write([UInt32]$pngBytes.Length)
  $bw.Write([UInt32]22)           # Offset to PNG data (6 + 16)
  $bw.Write($pngBytes)
  $bw.Dispose()
  $icoStream.Dispose()
  $ms.Dispose()
  $g.Dispose()
  $bmp.Dispose()
}

$wsh = New-Object -ComObject WScript.Shell
$shortcut = $wsh.CreateShortcut($ShortcutPath)
$shortcut.TargetPath = "wscript.exe"
$shortcut.Arguments = "`"$VbsPath`""
$shortcut.WorkingDirectory = $RepoRoot
$shortcut.IconLocation = "$IcoPath,0"
$shortcut.Description = "Launch Agent Team Bridge Control Center"
$shortcut.Save()

Write-Host "Created Desktop shortcut: $ShortcutPath"
Write-Host "Icon: $IcoPath"

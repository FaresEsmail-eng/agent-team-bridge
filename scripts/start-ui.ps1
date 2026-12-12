param(
  [int]$Port = 4310,
  [string]$Cwd = (Get-Location).Path
)

$RepoRoot = Split-Path -Parent $PSScriptRoot
$Url = "http://127.0.0.1:$Port"

Write-Host "Starting Agent Team Bridge Control Center at $Url ..."
Start-Process $Url
& node (Join-Path $RepoRoot "ui\server.mjs") --port $Port --cwd $Cwd

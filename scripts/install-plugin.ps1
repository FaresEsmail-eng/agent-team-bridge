param(
  [string]$TargetDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\agent-team-bridge")
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

Write-Host "Installing agent-team-bridge plugin from $RepoRoot -> $TargetDir"
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

$items = @(
  "plugin.json",
  "mcp_config.json",
  "README.md",
  "LICENSE",
  "assets",
  "server",
  "ui",
  "skills",
  "rules"
)

foreach ($item in $items) {
  $src = Join-Path $RepoRoot $item
  $dst = Join-Path $TargetDir $item
  if (Test-Path $dst) {
    Remove-Item -Recurse -Force $dst
  }
  Copy-Item -Recurse -Force $src $dst
}

Write-Host "Done! Installed agent-team-bridge to $TargetDir"

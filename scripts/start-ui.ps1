param(
  [int]$Port = 4310,
  [string]$Cwd = ""
)

$RepoRoot = Split-Path -Parent $PSScriptRoot
$Url = "http://127.0.0.1:$Port"
$HealthUrl = "$Url/api/health"

function Test-ServerAlive {
  try {
    $res = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 1 -ErrorAction Stop
    return [bool]$res.ok
  } catch {
    return $false
  }
}

if (-not (Test-ServerAlive)) {
  $serverScript = Join-Path $RepoRoot "ui\server.mjs"
  $nodeArgs = @("`"$serverScript`"", "--port", "$Port")
  if ($Cwd -and (Test-Path $Cwd)) {
    $nodeArgs += @("--cwd", "`"$Cwd`"")
  }
  Start-Process -FilePath "node" -ArgumentList ($nodeArgs -join " ") -WorkingDirectory $RepoRoot -WindowStyle Hidden

  for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 200
    if (Test-ServerAlive) { break }
  }
}

Start-Process $Url

$ErrorActionPreference = 'Stop'

try {
  $root = Split-Path -Parent $PSScriptRoot
  $manifest = Join-Path $root 'dist\latest.json'
  if (-not (Test-Path -LiteralPath $manifest)) {
    throw 'No current build found. Run npm run package in this repository first.'
  }
  $latest = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
  $executable = [System.IO.Path]::GetFullPath((Join-Path $root $latest.executable))
  $releases = [System.IO.Path]::GetFullPath((Join-Path $root 'dist\releases'))
  if (-not $executable.StartsWith($releases + '\', [System.StringComparison]::OrdinalIgnoreCase) -or
      [System.IO.Path]::GetFileName($executable) -ne 'ai-usage-tracker.exe' -or
      -not (Test-Path -LiteralPath $executable -PathType Leaf)) {
    throw 'The current build is missing or invalid. Run npm run package again.'
  }
  $older = Get-Process -Name 'ai-usage-tracker' -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $_.Path -ne $executable }
  if ($older) {
    throw 'An older AI Usage Tracker is still running. Choose Menu > Quit in its tray menu, then open this launcher again.'
  }
  Start-Process -FilePath $executable -WorkingDirectory (Split-Path -Parent $executable) -WindowStyle Hidden
} catch {
  Write-Host $_.Exception.Message
  exit 1
}

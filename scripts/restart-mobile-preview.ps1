# Rebuild the Flutter web bundle and restart the preview on :8090.
#   powershell -ExecutionPolicy Bypass -File scripts\restart-mobile-preview.ps1
#   powershell -File scripts\restart-mobile-preview.ps1 -SkipBuild
#
# `serve-mobile.js` serves `apps/mobile/build/web`, which is a *built artefact* —
# editing a screen changes nothing until it is rebuilt. Exactly the same trap as
# `next start` serving a stale build, and worth a script rather than a habit.
param([switch]$SkipBuild)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$mobile = Join-Path $root 'apps\mobile'

if (-not $SkipBuild) {
  Write-Host '  building flutter web…'
  Push-Location $mobile
  & flutter build web --release 2>&1 | Select-String -Pattern 'Built|Error|error' | ForEach-Object { "    $_" }
  $ok = $LASTEXITCODE -eq 0
  Pop-Location
  if (-not $ok) { Write-Host '  BUILD FAILED'; exit 1 }
}

foreach ($c in (Get-NetTCPConnection -LocalPort 8090 -State Listen -ErrorAction SilentlyContinue)) {
  Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
}
Start-Sleep 1

Start-Process -FilePath 'node' -ArgumentList "`"$root\serve-mobile.js`"" -WorkingDirectory $root -WindowStyle Hidden
for ($i = 0; $i -lt 15; $i++) {
  if (Test-NetConnection -ComputerName 127.0.0.1 -Port 8090 -InformationLevel Quiet -WarningAction SilentlyContinue) { break }
  Start-Sleep 1
}
$up = Test-NetConnection -ComputerName 127.0.0.1 -Port 8090 -InformationLevel Quiet -WarningAction SilentlyContinue
Write-Host ("  mobile  " + $(if ($up) { 'UP on http://localhost:8090' } else { 'DOWN' }))

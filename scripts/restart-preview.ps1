# Rebuild the fixture-backed preview and restart it on :8091.
#   powershell -ExecutionPolicy Bypass -File scripts\restart-preview.ps1
#   powershell -File scripts\restart-preview.ps1 -SkipBuild
#
# The preview is a *separate* Flutter entrypoint (lib/preview/preview_main.dart)
# built to build/preview, so it never shares a directory or a port with the real
# app on :8090. Reviewing the wrong build and not noticing is exactly the failure
# this harness exists to prevent.
param([switch]$SkipBuild)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$mobile = Join-Path $root 'apps\mobile'

if (-not $SkipBuild) {
  Write-Host '  building preview...'
  Push-Location $mobile
  & flutter build web --target lib/preview/preview_main.dart --output build/preview --release 2>&1 |
    Select-String -Pattern 'Built|Error|error' | ForEach-Object { "    $_" }
  $ok = $LASTEXITCODE -eq 0
  Pop-Location
  if (-not $ok) { Write-Host '  BUILD FAILED'; exit 1 }
}

foreach ($c in (Get-NetTCPConnection -LocalPort 8091 -State Listen -ErrorAction SilentlyContinue)) {
  Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
}
Start-Sleep 1

# Quoted: the repo path contains a space, and an unquoted argument silently
# starts node with two arguments and no server.
Start-Process -FilePath 'node' -ArgumentList "`"$root\serve-preview.js`"" -WorkingDirectory $root -WindowStyle Hidden
for ($i = 0; $i -lt 15; $i++) {
  if (Test-NetConnection -ComputerName 127.0.0.1 -Port 8091 -InformationLevel Quiet -WarningAction SilentlyContinue) { break }
  Start-Sleep 1
}
$up = Test-NetConnection -ComputerName 127.0.0.1 -Port 8091 -InformationLevel Quiet -WarningAction SilentlyContinue
Write-Host ("  preview " + $(if ($up) { 'UP on http://localhost:8091' } else { 'DOWN' }))

# Is the bundle actually newer than the code it claims to be?
#
# Twice now a screen has looked broken - blank body, no spinner, no error - and
# twice the cause was reviewing a build made before the fix. A rebuild that runs
# longer than the tool waiting on it looks exactly like a rebuild that finished,
# because the port comes back up either way.
#
# So state it plainly rather than trusting timing. `-SkipBuild` is the usual way
# to get here: it restarts the server without rebuilding, which is only correct
# if nothing changed since the last build.
$bundle = Join-Path $mobile 'build\preview\main.dart.js'
if (Test-Path $bundle) {
  $built = (Get-Item $bundle).LastWriteTime
  $newest = Get-ChildItem (Join-Path $mobile 'lib') -Recurse -File -Include *.dart |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  Write-Host ("  bundle  built " + $built.ToString('HH:mm:ss'))
  if ($newest -and $newest.LastWriteTime -gt $built) {
    Write-Host ("  STALE   " + $newest.Name + " changed at " + $newest.LastWriteTime.ToString('HH:mm:ss') + " - rebuild before reviewing") -ForegroundColor Yellow
  } else {
    Write-Host '  bundle  current'
  }
} else {
  Write-Host '  STALE   no bundle - run without -SkipBuild' -ForegroundColor Yellow
}

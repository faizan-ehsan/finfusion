# Does `restart-all.ps1` leave the web app alone?
#
# One-shot probe, kept because the answer used to be no and the symptom lied.
# `.ports.json` is shared between the two restart scripts: `restart-web.ps1`
# merges `web` into it, and `restart-all.ps1` read every numeric property of
# that file as "a port to free" — so starting the web app armed the other script
# to kill it. The battery then reported
#
#     web routes  FAIL — The web app is not answering on http://localhost:3000
#
# which reads like the web app crashed. It cost two runs in P5.10.
#
#   powershell -ExecutionPolicy Bypass -File scripts\probe-restart-keeps-web.ps1
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root

function WebState {
  try {
    $r = Invoke-WebRequest 'http://localhost:3000' -UseBasicParsing -TimeoutSec 10
    return "UP ($($r.StatusCode))"
  } catch {
    return 'DOWN'
  }
}

Write-Output ''
Write-Output '  starting the web app...'
& powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'restart-web.ps1') *> $null
Start-Sleep -Seconds 25
$before = WebState
Write-Output "  before restart-all:  $before"

Write-Output '  running restart-all...'
& powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'restart-all.ps1') *> $null
Start-Sleep -Seconds 10
$after = WebState
Write-Output "  after  restart-all:  $after"

Write-Output ''
if ($before -like 'UP*' -and $after -like 'UP*') {
  Write-Output '  PASS - restart-all left the web app running'
  Pop-Location
  exit 0
}
if ($before -notlike 'UP*') {
  Write-Output '  INCONCLUSIVE - the web app never came up, so nothing was proved'
  Pop-Location
  exit 2
}
Write-Output '  FAIL - restart-all stopped the web app'
Pop-Location
exit 1

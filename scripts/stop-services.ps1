# Stop the backend services, leaving infra (postgres, redis, minio) up.
#   powershell -ExecutionPolicy Bypass -File scripts\stop-services.ps1
#
# Needed before running any service integration suite: the services poll the same
# database the tests use, and a background job will advance a test's row out from
# under it. See docs/known-gaps.md.
#
# ## Two things this script used to get wrong
#
# It listed 3002-3007 and 8080 as literals. That meant:
#
#   1. **card-issuing (3008) was never stopped.** Added in M05 and never added
#      here, so the card integration suite refused to run with a message about
#      the service still listening -- immediately after this script had said
#      "services stopped". The guard was right and the stopper was wrong.
#
#   2. **On a machine where Windows reserved the default ports it stopped
#      nothing.** `restart-all.ps1` relocates services into the 13000 band and
#      records where they went; this script did not read that, so it killed
#      whatever happened to be on 3002-3007 (nothing) and reported success.
#
# So: ports come from `.ports.json` where it exists, and the script says what it
# actually stopped rather than asserting an outcome.
$root = Split-Path -Parent $PSScriptRoot
$portsFile = Join-Path $root '.ports.json'

# Documented defaults, used when nothing has been recorded.
$services = [ordered]@{
  auth           = 3002
  'identity-kyc' = 3003
  'user-profile' = 3004
  notification   = 3005
  money          = 3006
  payments       = 3007
  'card-issuing' = 3008
  merchant       = 3009
  # engagement (M07) was missing until the Phase 7 audit -- the same slip as
  # card-issuing above: the stack 'stopped' with one service still running.
  engagement     = 3010
  'api-gateway'  = 8080
}

$recorded = $null
if (Test-Path $portsFile) {
  try { $recorded = Get-Content $portsFile -Raw | ConvertFrom-Json } catch { }
}

$stopped = @()
foreach ($name in $services.Keys) {
  # Both the recorded port and the default: a service started before the last
  # relocation may still be holding the old one.
  $ports = @($services[$name])
  if ($recorded -and ($recorded.PSObject.Properties.Name -contains $name)) {
    $ports += [int]$recorded.$name
  }

  foreach ($p in ($ports | Select-Object -Unique)) {
    foreach ($c in (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)) {
      Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
      $stopped += "$name ($p)"
    }
  }
}
Start-Sleep 2

if ($stopped.Count -eq 0) {
  'nothing was listening -- services were already stopped'
} else {
  'stopped: ' + (($stopped | Select-Object -Unique) -join ', ')
}
'infra left running'

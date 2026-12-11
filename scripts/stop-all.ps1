# Stop every backend service and report which ports are clear.
#   powershell -ExecutionPolicy Bypass -File scripts\stop-all.ps1
#
# Needed before a `pnpm install` that rebuilds node_modules: the services are
# running out of those folders, and deleting them underneath a live process is
# how you get a half-broken stack that looks like a code problem.
$ErrorActionPreference = 'Continue'

$svcs = [ordered]@{
  auth           = 3002
  'identity-kyc' = 3003
  'user-profile' = 3004
  notification   = 3005
  money          = 3006
  payments       = 3007
  'card-issuing' = 3008
  merchant       = 3009
  engagement     = 3010
  'api-gateway'  = 8080
}

foreach ($p in $svcs.Values) {
  foreach ($c in (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)) {
    Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
  }
}
Start-Sleep 2

foreach ($s in $svcs.Keys) {
  $p = $svcs[$s]
  $up = Test-NetConnection -ComputerName 127.0.0.1 -Port $p -WarningAction SilentlyContinue -InformationLevel Quiet
  Write-Output ('{0,-14} {1,-6} {2}' -f $s, $p, $(if ($up) { 'STILL UP' } else { 'stopped' }))
}

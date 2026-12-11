# Which services are currently listening. Read-only.
#   powershell -ExecutionPolicy Bypass -File scripts\ports.ps1
#
# Ports come from `.ports.json` where it exists, because on Windows the defaults
# below are not facts -- Hyper-V/WinNAT reserves blocks of TCP ports and
# `restart-all.ps1` relocates around them. A status board that reads the
# documented port and reports DOWN because the service is on 13004 is worse than
# no status board: it is a false alarm that sends someone debugging a healthy
# system.
#
# Rows are a list rather than a hashtable keyed by port. An [ordered] hashtable
# indexed with an integer reads it as a *position*, not a key, so `$ports[3002]`
# threw ArgumentOutOfRangeException on every service row while the infrastructure
# rows -- added with literal keys and never re-read -- printed fine.
$root = Split-Path -Parent $PSScriptRoot

$rows = [System.Collections.Generic.List[object]]::new()
$add = { param($port, $label) $rows.Add([pscustomobject]@{ Port = [int]$port; Label = $label }) }

# Infrastructure: fixed by docker-compose, so these really are constants.
& $add 5433 'postgres'
& $add 6379 'redis'
# Receipts live in object storage. When this is down, receipt PDFs answer 202
# "still being made" forever and nothing else looks wrong -- so it belongs on the
# list that gets checked, not left to be discovered.
& $add 9000 'minio'
& $add 9090 'prometheus'
& $add 3001 'grafana'
& $add 8090 'mobile'
& $add 8091 'preview'

# Services: key in .ports.json -> label, documented default.
$services = [ordered]@{
  auth           = @{ Label = 'auth';         Default = 3002 }
  'identity-kyc' = @{ Label = 'identity-kyc'; Default = 3003 }
  'user-profile' = @{ Label = 'user-profile'; Default = 3004 }
  notification   = @{ Label = 'notification'; Default = 3005 }
  money          = @{ Label = 'money';        Default = 3006 }
  payments       = @{ Label = 'payments';     Default = 3007 }
  'card-issuing' = @{ Label = 'card-issuing'; Default = 3008 }
  merchant       = @{ Label = 'merchant';     Default = 3009 }
  engagement     = @{ Label = 'engagement';   Default = 3010 }
  'api-gateway'  = @{ Label = 'gateway';      Default = 8080 }
  web            = @{ Label = 'web';          Default = 3000 }
}

$recorded = $null
$portsFile = Join-Path $root '.ports.json'
if (Test-Path $portsFile) {
  try { $recorded = Get-Content $portsFile -Raw | ConvertFrom-Json } catch { }
}

foreach ($name in $services.Keys) {
  $s = $services[$name]
  $p = $s.Default
  if ($recorded -and ($recorded.PSObject.Properties.Name -contains $name)) { $p = [int]$recorded.$name }
  $label = $s.Label
  if ($p -ne $s.Default) { $label = "$label (moved from $($s.Default))" }
  & $add $p $label
}

foreach ($r in ($rows | Sort-Object Port)) {
  $up = Test-NetConnection -ComputerName 127.0.0.1 -Port $r.Port -InformationLevel Quiet -WarningAction SilentlyContinue
  '{0,-6} {1,-30} {2}' -f $r.Port, $r.Label, $(if ($up) { 'UP' } else { '--' })
}

# Restart named backend services after a rebuild.
#   powershell -File scripts\restart-svc.ps1 money notification
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Services)
$root = Split-Path -Parent $PSScriptRoot
$map = @{ auth = 3002; 'identity-kyc' = 3003; 'user-profile' = 3004; notification = 3005; money = 3006; payments = 3007; 'card-issuing' = 3008; merchant = 3009; engagement = 3010; 'api-gateway' = 8080 }

# The ports the stack is actually on, when `restart-all.ps1` has recorded them.
# `card-issuing` was missing from the table above until P5.11, so
# `restart-svc.ps1 card-issuing` answered "unknown service" and restarted
# nothing — and a fix deployed that way was a fix still running the old build.
$portsFile = Join-Path $root '.ports.json'
if (Test-Path $portsFile) {
  try {
    $recorded = Get-Content $portsFile -Raw | ConvertFrom-Json
    foreach ($name in @($map.Keys)) {
      $v = $recorded.$name
      if ($v -is [int] -or "$v" -match '^\d+$') { $map[$name] = [int]$v }
    }
  } catch { }
}

function Test-Port($port) {
  Test-NetConnection -ComputerName 127.0.0.1 -Port $port -WarningAction SilentlyContinue -InformationLevel Quiet
}

foreach ($svc in $Services) {
  $p = $map[$svc]
  if (-not $p) { Write-Output "unknown service: $svc"; continue }
  foreach ($c in (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)) {
    Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
  }
}
Start-Sleep 2
foreach ($svc in $Services) {
  $p = $map[$svc]
  if (-not $p) { continue }
  Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', "cd /d `"$root\services\$svc`" && node --env-file=`"$root\.env`" dist\main.js > run.log 2>&1" -WindowStyle Hidden
}
for ($i = 0; $i -lt 20; $i++) {
  $allUp = $true
  foreach ($svc in $Services) { if ($map[$svc] -and -not (Test-Port $map[$svc])) { $allUp = $false } }
  if ($allUp) { break }
  Start-Sleep 2
}
foreach ($svc in $Services) {
  if ($map[$svc]) { Write-Output ("{0,-14} {1}" -f $svc, $(if (Test-Port $map[$svc]) { 'UP' } else { 'DOWN' })) }
}

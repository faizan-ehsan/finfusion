# Stop everything FinFusion runs locally, including the frontends and Docker.
#   powershell -ExecutionPolicy Bypass -File scripts\shutdown.ps1
#
# `stop-all.ps1` covers the backend services only. This also takes down the web
# app, the mobile preview server and the postgres/redis
# containers, so nothing is left holding a port or eating memory between
# sessions.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot

$ports = @{
  3000 = 'web'
  3002 = 'auth'
  3003 = 'identity-kyc'
  3004 = 'user-profile'
  3005 = 'notification'
  3006 = 'money'
  3007 = 'payments'
  3008 = 'card-issuing'
  3009 = 'merchant'
  3010 = 'engagement'
  8080 = 'api-gateway'
  8090 = 'mobile preview'
}

foreach ($port in $ports.Keys) {
  foreach ($c in (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)) {
    Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
  }
}
Start-Sleep 3

Write-Host ''
foreach ($port in ($ports.Keys | Sort-Object)) {
  $up = Test-NetConnection -ComputerName 127.0.0.1 -Port $port -InformationLevel Quiet -WarningAction SilentlyContinue
  Write-Host ("  {0,-5} {1,-16} {2}" -f $port, $ports[$port], $(if ($up) { 'STILL UP' } else { 'stopped' }))
}

Write-Host ''
Write-Host '  infra (postgres + redis)'
Push-Location "$root\infra\docker-compose"
docker compose stop postgres redis *> $null
Pop-Location
foreach ($port in 5433, 6379) {
  $up = Test-NetConnection -ComputerName 127.0.0.1 -Port $port -InformationLevel Quiet -WarningAction SilentlyContinue
  Write-Host ("  {0,-5} {1,-16} {2}" -f $port, $(if ($port -eq 5433) { 'postgres' } else { 'redis' }), $(if ($up) { 'STILL UP' } else { 'stopped' }))
}
Write-Host ''
Write-Host '  Bring it all back with:  powershell -File scripts\start-all.ps1'
Write-Host ''

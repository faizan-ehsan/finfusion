# FinFusion — bring up the whole project.
#   powershell -ExecutionPolicy Bypass -File scripts\start-all.ps1
# Safe to re-run: only starts what is down. Retries ride out Docker port-proxy flaps.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot

function Test-Port($port) {
  Test-NetConnection -ComputerName 127.0.0.1 -Port $port -WarningAction SilentlyContinue -InformationLevel Quiet
}

Write-Host '== 1/3 infra (postgres + redis + minio) =='
# MinIO belongs here, and its absence was invisible.
#
# Receipt PDFs are written to object storage. Without MinIO the receipts worker
# never completes, so `GET /activity/:id/receipt` answers 202 "still being
# made" — forever. Nothing errors, no service crashes, and the only symptom is
# a receipt that never arrives. `verify-activity.js` went from 49/49 to 32/49
# with seventeen failures that all traced back to this one missing container.
#
# It passed earlier only because MinIO happened to still be running from an
# older `docker compose up`. A start script that leaves a dependency to luck is
# a start script that works until the day someone restarts Docker.
#
# MailHog joined the list in P6.5, for the same reason MinIO did: the
# notification service sends email (an invoice to a customer with no FinFusion
# account goes nowhere else), and with nothing on :1025 every send fails and the
# merchant outbox retries it until it is dead-lettered. MailHog had been in the
# compose file since Phase 0 and was never started by anything.
if (-not (Test-Port 5433) -or -not (Test-Port 9000) -or -not (Test-Port 1025)) {
  Push-Location "$root\infra\docker-compose"
  docker compose up -d postgres redis minio mailhog *> $null
  Pop-Location
  for ($i = 0; $i -lt 20 -and -not (Test-Port 5433); $i++) { Start-Sleep 2 }
  for ($i = 0; $i -lt 15 -and -not (Test-Port 9000); $i++) { Start-Sleep 2 }
  for ($i = 0; $i -lt 10 -and -not (Test-Port 1025); $i++) { Start-Sleep 2 }
}
Write-Host ("   postgres: " + $(if (Test-Port 5433) { 'UP' } else { 'DOWN' }) +
            " | minio: " + $(if (Test-Port 9000) { 'UP' } else { 'DOWN' }) +
            " | mailhog: " + $(if (Test-Port 1025) { 'UP' } else { 'DOWN' }))

# A Docker that lost the D: drive starts every container and then serves
# Postgres from a 125 MB scratch disk; see check-docker-mounts.ps1.
& powershell -ExecutionPolicy Bypass -File "$root\scripts\check-docker-mounts.ps1" -Root $root
if ($LASTEXITCODE -ne 0) { exit 1 }

Write-Host '== 2/3 backend services =='
# All nine services and the gateway. Phase 0-7 audit: this list stopped at
# payments, so the "one-command launcher" never started card-issuing, merchant
# or engagement - every Phase 5-7 screen answered 502 after a fresh start-all,
# while restart-all.ps1 (which the gates use) had all nine and hid it.
$svcs = [ordered]@{
  auth = 3002; 'identity-kyc' = 3003; 'user-profile' = 3004; notification = 3005; money = 3006; payments = 3007
  'card-issuing' = 3008; merchant = 3009; engagement = 3010; 'api-gateway' = 8080
}
for ($attempt = 1; $attempt -le 5; $attempt++) {
  foreach ($svc in $svcs.Keys) {
    if (-not (Test-Port $svcs[$svc])) {
      # Launch `node` directly, not through `cmd.exe /c`.
      #
      # Via cmd, the node process is a *grandchild*: the launching shell spawns
      # cmd, cmd spawns node. When the launching shell belongs to a Windows job
      # object configured to kill on close — which any tool-driven or CI shell
      # may be — the whole tree goes with it, and node dies silently with a
      # run.log that ends at "listening" and no error. That is exactly what was
      # happening: services came up, then vanished minutes later, repeatedly,
      # and the logs said nothing because nothing crashed.
      #
      # The proof was already on screen: the frontends below are started as
      # direct `node` children and stayed up across the same events that killed
      # every backend service. Same machine, same session, different launch
      # path.
      #
      # `-RedirectStandardOutput` replaces the shell redirect that cmd was
      # providing. Stdout and stderr must go to *different* files — Windows will
      # not let one process hold both handles on the same path.
      Start-Process -FilePath 'node' `
        -ArgumentList "--env-file=`"$root\.env`"", 'dist\main.js' `
        -WorkingDirectory "$root\services\$svc" `
        -RedirectStandardOutput "$root\services\$svc\run.log" `
        -RedirectStandardError "$root\services\$svc\run.err.log" `
        -WindowStyle Hidden
    }
  }
  Start-Sleep 9
  $up = 0; foreach ($p in $svcs.Values) { if (Test-Port $p) { $up++ } }
  Write-Host ("   attempt ${attempt}: $up/$($svcs.Count) up")
  if ($up -eq $svcs.Count) { break }
}

Write-Host '== 3/3 frontends =='
if (-not (Test-Port 3000)) {
  $next = "$root\apps\web\node_modules\next\dist\bin\next"
  Start-Process -FilePath 'node' -ArgumentList "`"$next`"", 'start', '-p', '3000' -WorkingDirectory "$root\apps\web" -WindowStyle Minimized
}
if (-not (Test-Port 8090)) {
  Start-Process -FilePath 'node' -ArgumentList "`"$root\serve-mobile.js`"" -WindowStyle Minimized
}
for ($i = 0; $i -lt 12 -and -not ((Test-Port 3000) -and (Test-Port 8090)); $i++) { Start-Sleep 2 }
Write-Host ("   web: " + $(if (Test-Port 3000) { 'UP' } else { 'DOWN' }) + " | mobile: " + $(if (Test-Port 8090) { 'UP' } else { 'DOWN' }))

Write-Host ''
Write-Host '  Web app     ->  http://localhost:3000'
Write-Host '  Merchant    ->  http://localhost:3000/m'
Write-Host '  Agent       ->  http://localhost:3000/a'
Write-Host '  Admin       ->  http://localhost:3000/admin/login'
Write-Host '  Mobile      ->  http://localhost:8090'
Write-Host '  Gateway     ->  http://localhost:8080/api/v1'
Write-Host ''
Start-Process 'http://localhost:3000'

# Restart every backend service from its built `dist`, then report ports.
#   powershell -ExecutionPolicy Bypass -File scripts\restart-all.ps1
# Used after a rebuild: kills whatever is listening, starts fresh, waits, reports.
#
# ## Why this script knows about Windows port reservations
#
# On 2026-09-13 every service except the gateway died at boot with
# `EACCES: permission denied 0.0.0.0:3002`. Nothing was listening on 3002 — the
# port was *reserved*. Hyper-V/WinNAT (which Docker Desktop brings up) claims
# blocks of TCP ports for its own dynamic use, and on this machine it had taken
# 2922-3321: a single range that swallows 3000 and 3002-3007, i.e. the whole
# service map and the Next.js port, while leaving 8080 alone.
#
# `netsh interface ipv4 show excludedportrange protocol=tcp` is the ground truth.
#
# The reservation moves around between reboots and Docker restarts, so hard-coded
# ports are a standing trip hazard on Windows, not a one-off. Three fixes exist
# and two of them are wrong here:
#
#   - `net stop winnat` / `net start winnat` — needs admin, and stopping the NAT
#     service mid-session disrupts Docker's own networking.
#   - `netsh int ipv4 add excludedportrange ... store=persistent` to claim the
#     ports first — needs admin, and permanently edits the machine's network
#     configuration to suit one project.
#   - Bind somewhere else. Needs nothing, changes nothing, and every port in this
#     repo is already env-driven (`AUTH_SERVICE_PORT`, `MONEY_SERVICE_URL`, ...).
#
# So: detect the reservation, relocate only the ports that are actually blocked,
# and tell the gateway where its upstreams went. Process environment beats
# `--env-file` in Node, so this overrides `.env` without editing it.
#
# The chosen map is written to `.ports.json` so the verify scripts, the k6 runs
# and the Playwright suite can find the stack instead of assuming 3006.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot

# Before anything else: a Docker that lost the D: drive looks, from here, like
# nine services that cannot reach Postgres. Say the real cause instead.
& powershell -ExecutionPolicy Bypass -File "$root\scripts\check-docker-mounts.ps1" -Root $root
if ($LASTEXITCODE -ne 0) { exit 1 }

# name -> @{ Port = default; PortVar = env var the service reads for its own port;
#            UrlVar = env var callers read; UrlAliases = other names for the same URL }
#
# `UrlAliases` is not decoration. One service is known by two env-var names: the
# gateway resolves it as `PROFILE_SERVICE_URL` (routes.ts) while payments resolves
# it as `USER_PROFILE_SERVICE_URL` (config/env.ts). Setting only the gateway's
# name relocated the gateway correctly and left payments pointed at the old
# default, so `/payments/p2p` answered `503 Recipient lookup unavailable` — a
# failure that reads as a broken product and is really one unset variable.
# Every alias in this table was read off the services' own env schemas.
$svcs = [ordered]@{
  auth           = @{ Port = 3002; PortVar = 'AUTH_SERVICE_PORT';         UrlVar = 'AUTH_SERVICE_URL' }
  'identity-kyc' = @{ Port = 3003; PortVar = 'KYC_SERVICE_PORT';          UrlVar = 'KYC_SERVICE_URL' }
  'user-profile' = @{ Port = 3004; PortVar = 'PROFILE_SERVICE_PORT';      UrlVar = 'PROFILE_SERVICE_URL'; UrlAliases = @('USER_PROFILE_SERVICE_URL') }
  notification   = @{ Port = 3005; PortVar = 'NOTIFICATION_SERVICE_PORT'; UrlVar = 'NOTIFICATION_SERVICE_URL' }
  money          = @{ Port = 3006; PortVar = 'MONEY_SERVICE_PORT';        UrlVar = 'MONEY_SERVICE_URL' }
  payments       = @{ Port = 3007; PortVar = 'PAYMENTS_SERVICE_PORT';     UrlVar = 'PAYMENTS_SERVICE_URL' }
  'card-issuing' = @{ Port = 3008; PortVar = 'CARD_SERVICE_PORT';          UrlVar = 'CARD_SERVICE_URL' }
  merchant       = @{ Port = 3009; PortVar = 'MERCHANT_SERVICE_PORT';      UrlVar = 'MERCHANT_SERVICE_URL' }
  engagement     = @{ Port = 3010; PortVar = 'ENGAGEMENT_SERVICE_PORT';    UrlVar = 'ENGAGEMENT_SERVICE_URL' }
  'api-gateway'  = @{ Port = 8080; PortVar = 'GATEWAY_PORT';              UrlVar = $null }
}

function Test-Port($port) {
  Test-NetConnection -ComputerName 127.0.0.1 -Port $port -WarningAction SilentlyContinue -InformationLevel Quiet
}

# --- Which ports has Windows reserved out from under us? ---------------------
function Get-ExcludedRanges {
  $out = @()
  try {
    $raw = & "$env:SystemRoot\System32\netsh.exe" interface ipv4 show excludedportrange protocol=tcp 2>$null
    foreach ($line in $raw) {
      if ($line -match '^\s*(\d+)\s+(\d+)') {
        $out += [pscustomobject]@{ Start = [int]$Matches[1]; End = [int]$Matches[2] }
      }
    }
  } catch {
    # netsh missing or refused: treat as "nothing reserved" and let the bind
    # error speak for itself rather than guessing.
  }
  return $out
}

$excluded = Get-ExcludedRanges
function Test-Reserved($port) {
  foreach ($r in $excluded) { if ($port -ge $r.Start -and $port -le $r.End) { return $true } }
  return $false
}

# Relocation band: clear of the ranges Hyper-V uses in practice and of the
# ephemeral range. Each candidate is still checked, because "I assumed it was
# free" is the mistake this whole block exists to stop repeating.
function Find-FreePort($preferred, [ref]$taken) {
  if (-not (Test-Reserved $preferred) -and -not ($taken.Value -contains $preferred)) { return $preferred }
  for ($p = 13000; $p -lt 13400; $p++) {
    if ((Test-Reserved $p) -or ($taken.Value -contains $p) -or (Test-Port $p)) { continue }
    return $p
  }
  throw "No free TCP port available for the service that wanted $preferred."
}

# --- Stop the *previous* run before choosing ports ---------------------------
#
# Order matters here, and getting it wrong is self-inflicted. The kill step used
# to run after allocation and only knew about the default ports plus the ports
# it had just chosen. So a second run found the first run's services still
# listening on 13000-13005, skipped those as "in use", and allocated 13006-13011
# — leaving six orphaned services behind and drifting the band upward on every
# restart. Whatever the last run recorded in `.ports.json` gets cleaned up first,
# so `restart-all` is idempotent rather than accumulating.
#
# **Only the ports of services this script manages.** `.ports.json` is shared:
# `restart-web.ps1` merges `web` and `webUrl` into it so the verification
# scripts can find the Next.js app. This loop used to take *every* numeric
# property in the file, which meant `web` — so `restart-all.ps1` killed the web
# app on every run and never restarted it, and the two scripts had a silent
# one-way relationship where starting the web app armed the other one to stop
# it.
#
# The symptom is the battery's first line going red with "The web app is not
# answering on http://localhost:3000 (fetch failed)", which reads exactly like
# the web app crashed. It cost two runs in P5.10, the first of which was
# re-launched without diagnosing it — the tell that the message was blaming the
# wrong thing.
#
# The loop's purpose is idempotency: clean up wherever *these services* were put
# by a previous relocation. That is `$svcs.Keys`, and nothing else in the file.
$previous = @()
$portsFile = Join-Path $root '.ports.json'
if (Test-Path $portsFile) {
  try {
    $prev = Get-Content $portsFile -Raw | ConvertFrom-Json
    foreach ($p in $prev.PSObject.Properties) {
      if ($svcs.Keys -notcontains $p.Name) { continue }
      if ($p.Value -is [int] -or $p.Value -match '^\d+$') { $previous += [int]$p.Value }
    }
  } catch { }
}
foreach ($name in $svcs.Keys) { $previous += $svcs[$name].Port }
foreach ($p in ($previous | Select-Object -Unique)) {
  foreach ($c in (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)) {
    Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
  }
}
Start-Sleep 2

$taken = @()
$relocated = @()
foreach ($name in $svcs.Keys) {
  $want = $svcs[$name].Port
  $got = Find-FreePort $want ([ref]$taken)
  $taken += $got
  $svcs[$name].Actual = $got
  if ($got -ne $want) { $relocated += "$name ${want}->${got}" }
}

if ($relocated.Count -gt 0) {
  Write-Output ''
  Write-Output 'Windows has reserved some of the default ports (Hyper-V/WinNAT).'
  Write-Output 'Relocating rather than changing machine settings:'
  foreach ($r in $relocated) { Write-Output "  $r" }
  Write-Output ''
}

# --- Stop whatever is already listening --------------------------------------
foreach ($name in $svcs.Keys) {
  foreach ($p in @($svcs[$name].Port, $svcs[$name].Actual) | Select-Object -Unique) {
    foreach ($c in (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)) {
      Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
    }
  }
}
Start-Sleep 2

# --- The environment every service is started with ---------------------------
# Upstream URLs go to all of them, not just the gateway: a service that calls a
# sibling (money -> notification, payments -> money) needs the same map, and
# working out which needs which is a guess that would silently half-work.
$common = @{}
foreach ($name in $svcs.Keys) {
  $s = $svcs[$name]
  $common[$s.PortVar] = "$($s.Actual)"
  if ($s.UrlVar) { $common[$s.UrlVar] = "http://localhost:$($s.Actual)" }
  foreach ($alias in @($s.UrlAliases)) {
    if ($alias) { $common[$alias] = "http://localhost:$($s.Actual)" }
  }
}

# --- Discovery, so the alias table above cannot silently go stale -------------
#
# The table is hand-written, and a hand-written list of every name every service
# uses for every sibling is a list that will be wrong the first time somebody
# adds a service. It was already wrong once (`USER_PROFILE_SERVICE_URL`).
#
# So: read the services' own env schemas and the gateway's route table, pull out
# every `*_SERVICE_URL` together with the `localhost:<port>` default sitting next
# to it, and use that default to work out which service the variable names. A
# variable defaulting to 3004 means user-profile no matter what it is called.
#
# This finds aliases nobody remembered to declare, and it reports anything it
# cannot place rather than quietly skipping it.
$byDefaultPort = @{}
foreach ($name in $svcs.Keys) { $byDefaultPort["$($svcs[$name].Port)"] = $svcs[$name].Actual }

$sources = @()
$sources += Get-ChildItem -Path (Join-Path $root 'services') -Recurse -Filter 'env.ts' -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -notmatch '__tests__|node_modules' }
$sources += Get-ChildItem -Path (Join-Path $root 'services\api-gateway\src') -Filter 'routes.ts' -ErrorAction SilentlyContinue

$unplaced = @()
foreach ($f in $sources) {
  foreach ($line in (Get-Content $f.FullName -ErrorAction SilentlyContinue)) {
    if ($line -match '([A-Z][A-Z0-9_]*_SERVICE_URL)') {
      $var = $Matches[1]
      if ($line -match 'localhost:(\d+)') {
        $def = $Matches[1]
        if ($byDefaultPort.ContainsKey($def)) {
          $common[$var] = "http://localhost:$($byDefaultPort[$def])"
        } else {
          $unplaced += "$var (default port $def, not a known service)"
        }
      }
    }
  }
}
if ($unplaced.Count -gt 0) {
  Write-Output 'Note: these service URLs could not be mapped to a known service and were left at their defaults:'
  foreach ($u in ($unplaced | Select-Object -Unique)) { Write-Output "  $u" }
  Write-Output ''
}
$common['GATEWAY_URL'] = "http://localhost:$($svcs['api-gateway'].Actual)"

# Recorded for the verify scripts, k6 and Playwright, so nothing has to assume.
$map = [ordered]@{}
foreach ($name in $svcs.Keys) { $map[$name] = $svcs[$name].Actual }
$map['gatewayUrl'] = $common['GATEWAY_URL']
$map['apiBase'] = "$($common['GATEWAY_URL'])/api/v1"
$map | ConvertTo-Json | Set-Content -Path (Join-Path $root '.ports.json') -Encoding utf8

foreach ($name in $svcs.Keys) {
  $setters = ($common.GetEnumerator() | ForEach-Object { 'set "' + $_.Key + '=' + $_.Value + '"' }) -join ' && '
  $cmd = 'cd /d "' + $root + '\services\' + $name + '" && ' + $setters +
         ' && node --env-file="' + $root + '\.env" dist\main.js > run.log 2>&1'
  Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $cmd -WindowStyle Hidden
}

for ($i = 0; $i -lt 20; $i++) {
  $up = 0; foreach ($name in $svcs.Keys) { if (Test-Port $svcs[$name].Actual) { $up++ } }
  if ($up -eq $svcs.Count) { break }
  Start-Sleep 2
}

$down = 0
foreach ($name in $svcs.Keys) {
  $p = $svcs[$name].Actual
  $ok = Test-Port $p
  if (-not $ok) { $down++ }
  Write-Output ('{0,-14} {1,-6} {2}' -f $name, $p, $(if ($ok) { 'UP' } else { 'DOWN' }))
}

if ($down -gt 0) {
  Write-Output ''
  Write-Output "$down service(s) did not come up. Their reason is in services\<name>\run.log."
  exit 1
}
Write-Output ''
Write-Output "All services up. API base: $($map['apiBase'])  (also written to .ports.json)"

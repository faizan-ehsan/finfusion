# Rebuild-free restart of the Next.js server, on a port that can actually bind.
#   powershell -ExecutionPolicy Bypass -File scripts\restart-web.ps1
#
# `next start` serves the build that existed when it booted, so a rebuild is
# invisible until the process is replaced. Forgetting that means reviewing the
# previous build and believing it is the current one.
#
# ## Why this script no longer hard-codes 3000
#
# It used to start the app on 3000 and wait for 3000, unconditionally. On this
# machine Hyper-V/WinNAT reserves 2922-3321 -- which contains 3000 -- so the
# process died at boot with EACCES and the script reported "web DOWN" with no
# reason. `restart-all.ps1` learned this in September and relocates every backend
# service around the reservation; the web app was simply never taught the same
# thing, so it was the one piece of the stack that could not be started by its
# own script.
#
# The cost of that was not the web app. It was `verify-web-routes.mjs`, which
# defaults to localhost:3000 and reported twelve routes as `fetch failed` -- a
# result that reads as twelve broken screens and is really one unbindable port.
#
# So: choose a port the same way restart-all.ps1 does, and record it in
# `.ports.json` next to the service ports so nothing downstream has to guess.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$web = Join-Path $root 'apps\web'
$portsFile = Join-Path $root '.ports.json'

# --- Which ports has Windows reserved out from under us? ---------------------
# Same ground truth as restart-all.ps1: netsh is the only thing that knows.
function Get-ExcludedRanges {
  $out = @()
  try {
    $raw = & "$env:SystemRoot\System32\netsh.exe" interface ipv4 show excludedportrange protocol=tcp 2>$null
    foreach ($line in $raw) {
      if ($line -match '^\s*(\d+)\s+(\d+)') {
        $out += [pscustomobject]@{ Start = [int]$Matches[1]; End = [int]$Matches[2] }
      }
    }
  } catch { }
  return $out
}
$excluded = Get-ExcludedRanges
function Test-Reserved($port) {
  foreach ($r in $excluded) { if ($port -ge $r.Start -and $port -le $r.End) { return $true } }
  return $false
}
function Test-Port($port) {
  Test-NetConnection -ComputerName 127.0.0.1 -Port $port -InformationLevel Quiet -WarningAction SilentlyContinue
}

# --- Read what the last run recorded, so this one can clean up after it -------
$recorded = $null
if (Test-Path $portsFile) {
  try { $recorded = Get-Content $portsFile -Raw | ConvertFrom-Json } catch { }
}

# Precedence, matching scripts/ports.mjs: an explicit override, then what the
# last run recorded, then the documented default.
$want = 3000
if ($env:WEB_PORT) { $want = [int]$env:WEB_PORT }
elseif ($recorded -and $recorded.web) { $want = [int]$recorded.web }

# 13100 is the band Playwright's config already settled on, kept in step so the
# suite and this script do not disagree about where the app lives.
$port = $want
if (Test-Reserved $port) {
  $port = 0
  for ($p = 13100; $p -lt 13400; $p++) {
    if ((Test-Reserved $p) -or (Test-Port $p)) { continue }
    $port = $p; break
  }
  if ($port -eq 0) { throw "No free TCP port available for the web app (wanted $want)." }
  Write-Output "Windows has reserved port $want (Hyper-V/WinNAT). Using $port instead."
}

# --- Stop whatever is there, including the previous run's port ----------------
foreach ($p in @($want, $port) | Select-Object -Unique) {
  foreach ($c in (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)) {
    Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
  }
}
Start-Sleep 2

# The gateway may itself have been relocated; pass its recorded URL through so
# the Next.js rewrite proxies to a port that exists.
$gateway = if ($recorded -and $recorded.gatewayUrl) { $recorded.gatewayUrl } else { 'http://localhost:8080' }

# --- Hand the child its environment, then put ours back ----------------------
#
# `Start-Process` inherits this process's environment, so the usual idiom is to
# set `$env:` and start. That leaks: dot-sourcing or `&`-invoking this script
# from a session leaves `GATEWAY_URL` set in *that* session, and every child it
# starts afterwards inherits it too.
#
# The cost is not hypothetical. `$gateway` here is `http://localhost:8080` with
# no `/api/v1`, and the verify scripts read `process.env.GATEWAY_URL ??
# 'http://localhost:8080/api/v1'` — so a battery launched from a session that
# had run this script asked the gateway for `/auth/step-up` instead of
# `/api/v1/auth/step-up`. Four walks failed with `step-up 404` and
# `Unexpected token '<', "<!DOCTYPE"` — the gateway's HTML 404 page parsed as
# JSON — and none of it was a product fault.
#
# (`gatewayApi()` in ports.mjs normalises the suffix, and the walks now do too;
# this half is so the variable does not escape in the first place.)
$previousPort = $env:PORT
$previousGateway = $env:GATEWAY_URL
$env:PORT = "$port"
$env:GATEWAY_URL = $gateway
try {
  Start-Process -FilePath 'node' `
    -ArgumentList "`"$web\node_modules\next\dist\bin\next`"", 'start', '-p', "$port" `
    -WorkingDirectory $web -WindowStyle Hidden
} finally {
  $env:PORT = $previousPort
  $env:GATEWAY_URL = $previousGateway
}

for ($i = 0; $i -lt 25; $i++) {
  if (Test-Port $port) { break }
  Start-Sleep 2
}
$up = Test-Port $port

# --- Record it, merging rather than replacing ---------------------------------
# `.ports.json` is written by restart-all.ps1 and owned by nobody in particular.
# Rewriting it wholesale here would erase every service port the moment the web
# app is restarted on its own, which is the usual order of operations.
if ($up) {
  $map = [ordered]@{}
  if ($recorded) {
    foreach ($p in $recorded.PSObject.Properties) { $map[$p.Name] = $p.Value }
  }
  $map['web'] = $port
  $map['webUrl'] = "http://localhost:$port"
  $map | ConvertTo-Json | Set-Content -Path $portsFile -Encoding utf8
}

Write-Output ("web  " + $(if ($up) { "UP on http://localhost:$port  (recorded in .ports.json)" } else { "DOWN on $port -- reason in the console window, or run next start by hand" }))
if (-not $up) { exit 1 }

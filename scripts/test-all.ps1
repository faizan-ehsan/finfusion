# The full gate battery, in the order that makes failures mean something.
#   powershell -ExecutionPolicy Bypass -File scripts\test-all.ps1
#
# ## Why this script exists at all
#
# Phase 4 was reported complete several times on the strength of the
# `verify-*.mjs` scripts, which all passed. The **test suites were not being
# run**. When they finally were, `@finfusion/payments-service` had nine
# failures — one of them a real double-counting bug that stalled every
# thousand-row payout batch. A battery that leaves out the tests is a battery
# that reports green on a red tree, which is worse than not having one.
#
# ## Why it stops the stack first
#
# The integration suites point at the same Postgres the running services use,
# and those services run background workers: `PayoutsJobs`, `ReceiptJobs`,
# `TransfersJobs`, the outbox relay. With the stack up, a test batch is worked
# on by the service under test *and* by the live worker at the same time. That
# produced payout items with two terminal transitions, transfers advancing
# under the test that was asserting on them, and a receipts queue with 3,157
# pending rows left behind by the relay — five red tests in a file nobody had
# touched.
#
# Six of the nine "failures" were that. Stopping the stack is not tidiness; it
# is the difference between a test result and a coin toss.
param(
  [switch]$KeepStackUp
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$failed = @()
function Step($name, [scriptblock]$body) {
  Write-Output ''
  Write-Output ('=' * 64)
  Write-Output "  $name"
  Write-Output ('=' * 64)
  & $body
  if ($LASTEXITCODE -ne 0) { $script:failed += $name }
}

if (-not $KeepStackUp) {
  Write-Output 'Stopping the stack so the integration suites own the database...'
  $ports = @(8080, 13100)
  $portsFile = Join-Path $root '.ports.json'
  if (Test-Path $portsFile) {
    try {
      $prev = Get-Content $portsFile -Raw | ConvertFrom-Json
      foreach ($p in $prev.PSObject.Properties) {
        if ($p.Value -is [int] -or $p.Value -match '^\d+$') { $ports += [int]$p.Value }
      }
    } catch { }
  }
  # Every service port, including the Phase 5–7 services (card-issuing 3008,
  # merchant 3009, engagement 3010) in case .ports.json is missing.
  $ports += 3000, 3002, 3003, 3004, 3005, 3006, 3007, 3008, 3009, 3010
  foreach ($p in ($ports | Select-Object -Unique)) {
    foreach ($c in (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)) {
      Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
    }
  }
  Start-Sleep 3
}

Step 'typecheck' { pnpm -w typecheck }
Step 'lint' { pnpm -w lint }
Step 'unit + integration tests' { pnpm -w test }
# Flutter's Windows wrapper reads %PROGRAMFILES(X86)%, which a process started
# from some tools (Desktop Commander's node host) does not carry; `flutter test`
# then dies before running anything. Set it when missing (Phase 0–7 audit).
if (-not ${env:ProgramFiles(x86)}) { ${env:ProgramFiles(x86)} = 'C:\Program Files (x86)' }
Step 'flutter analyze' { Push-Location apps/mobile; flutter analyze; Pop-Location }
Step 'flutter test' { Push-Location apps/mobile; flutter test; Pop-Location }

Write-Output ''
Write-Output ('=' * 64)
if ($failed.Count) {
  Write-Output "FAILED: $($failed -join ', ')"
  Write-Output ''
  Write-Output 'The stack is stopped. Bring it back with:'
  Write-Output '  powershell -File scripts\restart-all.ps1'
  exit 1
}
Write-Output 'All gates passed.'
Write-Output ''
Write-Output 'The stack is stopped. The live-stack gates need it back:'
Write-Output '  powershell -File scripts\restart-all.ps1 ; node scripts\seed.js'
Write-Output 'then:'
Write-Output '  node scripts\verify-web-screens.mjs'
Write-Output '  node scripts\verify-mobile-screens.mjs'
Write-Output '  node scripts\verify-api-standards.js'
Write-Output '  node scripts\verify-docs.mjs'
Write-Output '  node scripts\verify-phase4-acceptance.mjs'
Write-Output '  pnpm --filter @finfusion/web test:e2e'

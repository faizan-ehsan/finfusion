# Rebuild named services (and optionally the web app) and restart them.
#   powershell -File scripts\rebuild.ps1 payments user-profile
#   powershell -File scripts\rebuild.ps1 payments -Web
# Exists because "did I actually restart it after building?" is the question
# behind most of an hour spent reviewing the previous build.
param(
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Services,
  [switch]$Web
)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot

foreach ($svc in $Services) {
  $dir = Join-Path $root "services\$svc"
  if (-not (Test-Path $dir)) { Write-Output "no such service: $svc"; continue }
  Push-Location $dir
  # `npx tsc` here fails with "could not determine executable to run" under
  # -File, so the compiler is invoked through node directly. pnpm's layout means
  # it may be hoisted to the workspace root rather than the service.
  $tsc = @(
    (Join-Path $dir 'node_modules\typescript\bin\tsc'),
    (Join-Path $root 'node_modules\typescript\bin\tsc')
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $tsc) { Write-Output 'cannot find tsc'; Pop-Location; exit 1 }
  & node $tsc -p tsconfig.json
  if ($LASTEXITCODE -ne 0) { Write-Output "BUILD FAILED: $svc"; Pop-Location; exit 1 }
  & node "$root\scripts\copy-assets.mjs" .
  Pop-Location
  Write-Output "built $svc"
}

if ($Services) {
  & powershell -ExecutionPolicy Bypass -File "$root\scripts\restart-svc.ps1" @Services
}

if ($Web) {
  Push-Location "$root\apps\web"
  & node node_modules\next\dist\bin\next build
  $ok = $LASTEXITCODE -eq 0
  Pop-Location
  if (-not $ok) { Write-Output 'BUILD FAILED: web'; exit 1 }
  & powershell -ExecutionPolicy Bypass -File "$root\scripts\restart-web.ps1"
}

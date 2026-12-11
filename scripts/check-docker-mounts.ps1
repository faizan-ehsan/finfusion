# Fail fast when Docker Desktop has lost the host drive behind the bind mounts.
#   powershell -ExecutionPolicy Bypass -File scripts\check-docker-mounts.ps1
#
# Postgres, MinIO and Redis keep their data in infra/docker-compose/volumes/ on
# the D: drive. Three times now (twice in Phase 4, once in the Phase 0-7 audit)
# Docker Desktop came back from a restart with that path mounted as a ~125 MB
# device inside its VM instead of the host drive. Nothing reports it: the
# containers start, Postgres finds an empty directory, initialises a *new*
# cluster there, fills the 125 MB and then crash-loops on
#   could not write to file "pg_wal/xlogtemp": No space left on device
# while D: shows hundreds of GB free. Every service then fails to connect to
# 5433, and the first symptom anyone sees is a wall of ECONNREFUSED.
#
# The real data is untouched on D: the whole time. `docker desktop restart`
# re-attaches the drive. This script checks the size of what the container
# actually sees, so the start scripts can stop with that sentence instead.
param([string]$Root = (Split-Path -Parent $PSScriptRoot))

$vol = Join-Path $Root 'infra\docker-compose\volumes'
# The postgres image is always present (the stack needs it), so no extra pull.
$out = & docker run --rm --entrypoint df -v "${vol}:/d" postgres:16-alpine -Pk /d 2>$null
if ($LASTEXITCODE -ne 0 -or -not $out) {
  Write-Host '  mount check skipped: could not run a container (is Docker up?)'
  exit 0
}
$fields = (($out | Select-Object -Last 1) -split '\s+')
$sizeKb = [int64]$fields[1]
if ($sizeKb -lt 2 * 1024 * 1024) {
  Write-Host ("  FAIL  Docker mounted $vol as a {0} MB device, not the host drive." -f [math]::Round($sizeKb / 1024))
  Write-Host '        Postgres would write a fresh cluster into it and crash-loop on'
  Write-Host '        "No space left on device". The real data on D: is untouched.'
  Write-Host '        Fix:  docker desktop restart   (then run this script again)'
  exit 1
}
Write-Host ("  docker bind mounts reach the host drive ({0} GB)" -f [math]::Round($sizeKb / 1024 / 1024))
exit 0

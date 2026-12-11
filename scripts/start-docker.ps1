# Start Docker Desktop and wait for its engine to answer.
#   powershell -ExecutionPolicy Bypass -File scripts\start-docker.ps1
#
# The rest of the stack cannot come up without it: postgres, redis and minio are
# containers, and `start-all.ps1` fails opaquely when the daemon is absent —
# the compose error mentions a named pipe rather than saying "Docker is not
# running", which is not obvious the first time you meet it.
$exe = 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
if (-not (Test-Path $exe)) {
  Write-Host "  Docker Desktop not found at $exe"
  exit 1
}

if (-not (Get-Process 'Docker Desktop' -ErrorAction SilentlyContinue)) {
  Write-Host '  starting Docker Desktop...'
  Start-Process $exe
}

# The process appears long before the engine accepts commands, so poll the
# daemon rather than the window.
for ($i = 0; $i -lt 60; $i++) {
  & docker info *> $null
  if ($LASTEXITCODE -eq 0) {
    Write-Host '  docker engine UP'
    exit 0
  }
  Start-Sleep 5
}
Write-Host '  docker engine did not come up within 5 minutes'
exit 1

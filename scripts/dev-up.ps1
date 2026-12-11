# Windows PowerShell helper — equivalent of `make up` for those without `make`.
# Usage:  ./scripts/dev-up.ps1            (start infrastructure)
#         ./scripts/dev-up.ps1 -All       (infrastructure + apps)
param(
    [switch]$All
)

$ErrorActionPreference = "Stop"
$compose = "docker compose -f infra/docker-compose/docker-compose.yml"

if (-not (Test-Path ".env")) {
    Copy-Item ".env.example" ".env"
    Write-Host "Created .env from .env.example" -ForegroundColor Green
    node scripts/generate-keys.mjs
}

if ($All) {
    Invoke-Expression "$compose --profile infra --profile apps up -d"
} else {
    Invoke-Expression "$compose --profile infra up -d"
}

Write-Host "`nFinFusion local stack starting. Useful URLs:" -ForegroundColor Cyan
Write-Host "  Redpanda console : http://localhost:8082"
Write-Host "  Grafana          : http://localhost:3001  (admin / admin)"
Write-Host "  Prometheus       : http://localhost:9090"
Write-Host "  MailHog          : http://localhost:8025"
Write-Host "  MinIO console    : http://localhost:9001  (finfusion / finfusion_dev_pw)"
Write-Host "  Kibana           : http://localhost:5601"

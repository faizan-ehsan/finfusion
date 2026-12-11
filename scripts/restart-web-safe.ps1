# Stop the web app and let start-all bring it back.
#   powershell -ExecutionPolicy Bypass -File scripts\restart-web-safe.ps1
#
# `restart-web.ps1` launches Next through `cmd.exe /c`, which makes node a
# grandchild of the launching shell — so it dies with that shell and reports UP
# moments before going down. That bug cost a debugging round when it took auth
# offline mid-flow. This kills the port and hands the start to `start-all.ps1`,
# which already launches node directly and correctly.
$root = Split-Path -Parent $PSScriptRoot
foreach ($c in (Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue)) {
  Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
}
Start-Sleep 2
& "$root\scripts\start-all.ps1" *> $null
& "$root\scripts\ports.ps1"

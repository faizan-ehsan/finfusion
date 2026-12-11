# Restart money service (3006) + web (3000) after a rebuild.
param([int[]]$Ports = @(3006, 3000))
$root = Split-Path -Parent $PSScriptRoot

function Test-Port($port) {
  Test-NetConnection -ComputerName 127.0.0.1 -Port $port -WarningAction SilentlyContinue -InformationLevel Quiet
}

foreach ($p in $Ports) {
  $conns = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    Write-Output ("killing pid {0} on port {1}" -f $c.OwningProcess, $p)
    Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
  }
}
Start-Sleep 2

if ($Ports -contains 3006) {
  Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', "cd /d `"$root\services\money`" && node --env-file=`"$root\.env`" dist\main.js > run.log 2>&1" -WindowStyle Hidden
}
if ($Ports -contains 3000) {
  $next = "$root\apps\web\node_modules\next\dist\bin\next"
  Start-Process -FilePath 'node' -ArgumentList "`"$next`"", 'start', '-p', '3000' -WorkingDirectory "$root\apps\web" -WindowStyle Minimized
}

for ($i = 0; $i -lt 20; $i++) {
  $allUp = $true
  foreach ($p in $Ports) { if (-not (Test-Port $p)) { $allUp = $false } }
  if ($allUp) { break }
  Start-Sleep 2
}
foreach ($p in $Ports) {
  Write-Output ("{0,-6} {1}" -f $p, $(if (Test-Port $p) { 'UP' } else { 'DOWN' }))
}

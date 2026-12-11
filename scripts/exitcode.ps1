# Report the exit code of a node script. Used to prove a verification script
# actually fails — a checker that always exits 0 reports PASS on broken input,
# which is worse than having no checker.
#   powershell -File scripts\exitcode.ps1 scripts\verify-posting-schemes.mjs
param([Parameter(Mandatory = $true)][string]$Script)
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
& node $Script | Out-Null
$code = $LASTEXITCODE
Pop-Location
Write-Host ("exit code: " + $code)

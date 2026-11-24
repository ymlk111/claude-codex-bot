# Starts the bot and restarts it if it crashes. Used by the Startup shortcut.
# Exit codes from the bot: 0 = normal stop, 2 = config error, 3 = already running -> do not restart.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir 'bot.log'

while ($true) {
    if ((Test-Path $log) -and ((Get-Item $log).Length -gt 10MB)) {
        Move-Item -Force $log "$log.old"
    }
    Add-Content -Path $log -Value "==== $(Get-Date -Format s) start ====" -Encoding UTF8
    cmd /c "node --env-file=.env src\index.js >> `"$log`" 2>&1"
    $code = $LASTEXITCODE
    Add-Content -Path $log -Value "==== $(Get-Date -Format s) exit $code ====" -Encoding UTF8
    if ($code -eq 0 -or $code -eq 2 -or $code -eq 3) { break }
    Start-Sleep -Seconds 15
}

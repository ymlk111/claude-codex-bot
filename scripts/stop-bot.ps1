# Stops the running bot: first the restart loop (run-bot.ps1), then the node process recorded in data\bot.pid.
$root = Split-Path -Parent $PSScriptRoot
$runner = Join-Path $PSScriptRoot 'run-bot.ps1'
$stopped = $false

$loops = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*$runner*" }
foreach ($p in $loops) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host "Stopped restart loop (PID $($p.ProcessId))"
    $stopped = $true
}

$pidFile = Join-Path $root 'data\bot.pid'
if (Test-Path $pidFile) {
    $botPid = [int](Get-Content $pidFile -TotalCount 1)
    $proc = Get-Process -Id $botPid -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq 'node') {
        & taskkill /pid $botPid /T /F | Out-Null
        Write-Host "Stopped bot (PID $botPid)"
        $stopped = $true
    }
    Remove-Item $pidFile -ErrorAction SilentlyContinue
}

if (-not $stopped) { Write-Host 'Bot is not running.' }

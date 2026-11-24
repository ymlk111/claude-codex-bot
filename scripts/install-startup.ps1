# Registers the bot in the Windows Startup folder so it starts at logon (no admin rights needed).
# Usage: powershell -ExecutionPolicy Bypass -File scripts\install-startup.ps1 [-StartNow]
param([switch]$StartNow)

$root = Split-Path -Parent $PSScriptRoot
$runner = Join-Path $PSScriptRoot 'run-bot.ps1'
$psArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runner`""

if (-not (Test-Path (Join-Path $root '.env'))) {
    Write-Warning ".env not found. Copy env.example to .env and fill it in first."
}

$startup = [Environment]::GetFolderPath('Startup')
$lnkPath = Join-Path $startup 'ClaudeCodexBot.lnk'
$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($lnkPath)
$lnk.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$lnk.Arguments = $psArgs
$lnk.WorkingDirectory = $root
$lnk.WindowStyle = 7
$lnk.Description = 'Claude / Codex Discord bot'
$lnk.Save()
Write-Host "Registered: $lnkPath"

if ($StartNow) {
    Start-Process -FilePath $lnk.TargetPath -ArgumentList $psArgs -WorkingDirectory $root -WindowStyle Hidden
    Write-Host "Started. Log: $(Join-Path $root 'logs\bot.log')"
}

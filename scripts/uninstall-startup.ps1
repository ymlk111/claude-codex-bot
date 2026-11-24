# Removes the Startup shortcut created by install-startup.ps1 (does not stop a running bot; use stop-bot.ps1).
$lnkPath = Join-Path ([Environment]::GetFolderPath('Startup')) 'ClaudeCodexBot.lnk'
if (Test-Path $lnkPath) {
    Remove-Item $lnkPath
    Write-Host "Removed: $lnkPath"
} else {
    Write-Host "Not registered."
}

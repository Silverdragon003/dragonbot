@echo off
setlocal DisableDelayedExpansion
set "NODE_OPTIONS="
set "NODE_PATH="
set "DRAGONBOT_ROOT=%~dp0"
set "DRAGONBOT_MODE=%~1"
(
  "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -Command "try { & ([ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path $env:DRAGONBOT_ROOT 'scripts\start.ps1')))) -Update } catch { Write-Host $_.Exception.Message -ForegroundColor Red; exit 1 }"
  if errorlevel 1 (
    if not defined DRAGONBOT_MODE pause
    exit /b 1
  )
  if not defined DRAGONBOT_MODE pause
  exit /b 0
)

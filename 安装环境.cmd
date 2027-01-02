@echo off
setlocal DisableDelayedExpansion
set "DRAGONBOT_ROOT=%~dp0"
set "DRAGONBOT_MODE=%~1"
if not "%~2"=="" set "DRAGONBOT_SOURCE=%~2"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -Command "try { if ([Console]::IsOutputRedirected) { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) }; & ([ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path $env:DRAGONBOT_ROOT 'scripts\setup.ps1')))) } catch { Write-Host $_.Exception.Message -ForegroundColor Red; exit 1 }"
set "RESULT=%ERRORLEVEL%"
if not defined DRAGONBOT_MODE pause
exit /b %RESULT%

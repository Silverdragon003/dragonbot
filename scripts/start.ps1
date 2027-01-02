# Loaded as UTF-8 by the Windows launcher. No WPF or 2.x fallback.
$ErrorActionPreference='Stop'
$root=$env:DRAGONBOT_ROOT
if(!$root){$root=Split-Path -Parent $PSScriptRoot}
Set-Location -LiteralPath $root
$pin=Join-Path $root 'local\node-path.txt'
$installed=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$candidates=@()
if([IO.File]::Exists($pin)){$candidates+=[IO.File]::ReadAllText($pin).Trim()}
$candidates+=$installed.Source
foreach($exe in $candidates){
    if(!$exe -or $exe -notmatch '^(?:[a-z]:\\|\\\\).*\\node\.exe$' -or ![IO.File]::Exists($exe)){continue}
    $v=[Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
    if($v.FileMajorPart -lt 22 -or ($v.FileMajorPart -eq 22 -and $v.FileMinorPart -lt 13)){continue}
    & $exe (Join-Path $root 'scripts\desktop.mjs') --configured
    exit $LASTEXITCODE
}
throw '未找到 Node.js 22.13 或以上版本。请先双击「安装环境.cmd」安装基础环境。'

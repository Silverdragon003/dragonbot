# Loaded as UTF-8 by the Windows launcher. No WPF or 2.x fallback.
param([switch]$Update)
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
    if($Update){
        $mode=$env:DRAGONBOT_MODE
        if($mode -notin @($null,'','--check','--yes')){throw '请双击更新脚本，或指定 --check 仅检查、--yes 确认安装。'}
        if(![IO.File]::Exists((Join-Path $root 'node_modules\fflate\package.json'))){throw '请先双击「安装环境.cmd」完成基础安装。'}
        $arguments=@()
        if($mode){$arguments+=$mode}
        $env:PATH=[IO.Path]::GetDirectoryName($exe)+';'+$env:PATH
        & $exe (Join-Path $root 'scripts\update.mjs') @arguments
        exit $LASTEXITCODE
    }
    & $exe (Join-Path $root 'scripts\desktop.mjs') --configured
    exit $LASTEXITCODE
}
throw '未找到 Node.js 22.13 或以上版本。请先双击「安装环境.cmd」安装基础环境。'

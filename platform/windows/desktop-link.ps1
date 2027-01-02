$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
. ([ScriptBlock]::Create([IO.File]::ReadAllText($env:DRAGONBOT_LINKS)))
$request=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())) | ConvertFrom-Json
$desktop=[Environment]::GetFolderPath('DesktopDirectory')
# Explicit destination is for isolated tests. Never accepted over panel IPC.
if($request.desktop){$desktop=$request.desktop}
if(!$desktop -or ![IO.Directory]::Exists($desktop)){throw 'desktop'}
$folder=[IO.DirectoryInfo]::new($desktop)
if($folder.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'desktop'}
$chosen=$null
foreach($name in 'DragonBot','DragonBot 3.0'){
    $file=[IO.Path]::Combine($desktop,$name+'.lnk')
    $item=$folder.GetFileSystemInfos($name+'.lnk')
    if(!$item.Length){
        if(!$chosen){$chosen=@{name=$name;file=$file}}
        continue
    }
    if($item.Length -ne 1 -or ($item[0].Attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Directory))){continue}
    try{$entry=Get-DragonShortcut $file}catch{continue}
    if($entry.target -ne $request.target){continue}
    $sameProfile=$request.profile -and $entry.args -match '^"[^"]+" "--dragon-node=[^"]+" --root "([^"]+)"(?: --app "[^"]+")?( --online)?$' -and
        $Matches[1] -eq $request.profile -and [bool]$Matches[2] -eq $request.online
    if($entry.args.EndsWith(' --configured') -or $sameProfile){
        $chosen=@{name=$name;file=$file;bytes=[IO.File]::ReadAllBytes($file)}
        break
    }
}
if(!$chosen){throw 'conflict'}
$stage=[IO.Path]::Combine($desktop,'.dragonbot-'+[Guid]::NewGuid().ToString('N')+'.lnk')
$link=New-DragonShellLink
try{
    $link.Save($stage,$request.target,$request.args,$request.icon,'DragonBot 3.0',$request.root,1)
    $check=Get-DragonShortcut $stage
    if($check.target -ne $request.target -or $check.args -cne $request.args){throw 'link'}
    if($chosen.bytes){
        if(([IO.File]::GetAttributes($chosen.file) -band [IO.FileAttributes]::ReparsePoint) -or
           ![Linq.Enumerable]::SequenceEqual([byte[]]$chosen.bytes,[IO.File]::ReadAllBytes($chosen.file))){throw 'changed'}
        [IO.File]::Replace($stage,$chosen.file,[NullString]::Value)
    }else{
        [IO.File]::Move($stage,$chosen.file)
    }
    [Console]::WriteLine($chosen.name)
}finally{
    $link.Dispose()
    if([IO.File]::Exists($stage)){[IO.File]::Delete($stage)}
}

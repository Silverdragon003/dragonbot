# This helper only inspects shell links and renders replacement bytes in a
# private staging directory. The caller owns the lease and the atomic swap.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$inputBytes=[Convert]::FromBase64String([Console]::ReadLine())
$request=[Text.Encoding]::UTF8.GetString($inputBytes) | ConvertFrom-Json

function New-DragonEntry([string]$arguments){
    $path=[IO.Path]::Combine($request.staging,[Guid]::NewGuid().ToString('N')+'.lnk')
    $link=New-DragonShellLink
    try{
        $link.Save($path,$request.node,$arguments,$request.node,'DragonBot 3.0')
        $saved=Get-DragonShortcut $path
        if($saved.target -ne $request.node -or $saved.args -cne $arguments){throw 'link'}
        return [Convert]::ToBase64String([IO.File]::ReadAllBytes($path))
    }finally{
        $link.Dispose()
        if([IO.File]::Exists($path)){[IO.File]::Delete($path)}
    }
}

if($request.operation -ceq 'folder'){
    # Read Explorer's policy during the existing one-time folder lookup.
    # A failed lookup disables editing, never the backend or its rollback.
    $result=@{directory=[Environment]::GetFolderPath('Startup')}
    try{
        $disabled=@(foreach($name in 'DragonBot.lnk','Astra QQ.lnk'){
            foreach($hive in 'HKEY_CURRENT_USER','HKEY_LOCAL_MACHINE'){
                $reg=$hive+'\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'
                $value=[Microsoft.Win32.Registry]::GetValue($reg,$name,$null)
                if($value -and $value[0] -in @(3,7)){$name;break}
            }
        })
        $result.disabled=$disabled
    }catch{}
}else{
    # Load only our own packaged Unicode IShellLinkW implementation. Never
    # execute scripts from the user-selected old installation or follow a link.
    . ([ScriptBlock]::Create([IO.File]::ReadAllText($env:DRAGONBOT_SHORTCUTS)))
    if($request.operation -ceq 'inspect'){
        $link=Get-DragonShortcut $request.file
        if(!$link){throw 'missing'}
        $result=@{target=$link.target;arguments=$link.args}
    }elseif($request.operation -ceq 'render'){
        $result=@{offline=(New-DragonEntry $request.arguments);online=(New-DragonEntry ($request.arguments+' --online'))}
    }else{throw 'action'}
}
$json=$result | ConvertTo-Json -Compress
[Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))

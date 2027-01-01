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
    $result=@{directory=[Environment]::GetFolderPath('Startup')}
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

# Windows compatibility only. Hold the exact old mutexes on this thread for
# the lifetime of the parent's pipe. Never signal, launch or stop a panel.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'

function Get-DragonOwnershipNames([string]$root,[string]$kind){
    $base='Local\AstraQQ_Private_v1'
    if($kind -ceq 'portable'){
        # The 2.x portable panel hashes the full path of its data directory.
        $sha=[Security.Cryptography.SHA256]::Create()
        try{
            $bytes=[Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($root).ToUpperInvariant())
            $base+'_'+[BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','')
        }finally{$sha.Dispose()}
    }elseif($kind -cne 'standard'){throw 'kind'}
    # scripts/update.ps1 also takes this unsuffixed mutex in portable mode.
    $base
}

function Test-DragonOtherSession {
    # Local\ mutexes cannot exclude a launch in another logon session.
    # Fail closed even for a disconnected desktop with a retained session.
    $session=[Diagnostics.Process]::GetCurrentProcess().SessionId
    if($session -eq 0){return $true}
    foreach($entry in [Diagnostics.Process]::GetProcessesByName('winlogon')){
        if($entry.SessionId -ne $session){return $true}
    }
    return $false
}

function Test-DragonOldProcess {
    # Ask only for process IDs, never command lines, environment or keys.
    # An orphaned 2.x bridge may outlive the panel that held the mutex.
    $filter="Name='DragonBot.exe' OR (Name='node.exe' AND (CommandLine LIKE '%bridge.mjs%' OR CommandLine LIKE '%speech-host.mjs%' OR CommandLine LIKE '%scripts\\update.mjs%'))"
    $writers=Get-CimInstance -ClassName Win32_Process -Filter $filter -Property ProcessId -OperationTimeoutSec 6
    return $null -ne $writers
}

function Get-DragonLegacyStartup {
    $folder=[Environment]::GetFolderPath('Startup')
    if(!$folder){throw 'startup'}
    $present=$false
    foreach($name in 'DragonBot.lnk','Astra QQ.lnk'){
        $path=[IO.Path]::Combine($folder,$name)
        if(![IO.File]::Exists($path)){continue}
        if($present -or ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint)){throw 'startup'}
        $present=$true
    }
    return $present
}

function Enter-DragonLegacyRoot([string]$root,[string]$kind){
    $held=[Collections.Generic.List[Threading.Mutex]]::new()
    $failure='unsafe'
    try{
        foreach($name in (Get-DragonOwnershipNames $root $kind)){
            $mutex=[Threading.Mutex]::new($false,$name)
            try{$locked=$mutex.WaitOne(0)}catch [Threading.AbandonedMutexException]{$locked=$true}
            if(!$locked){$mutex.Dispose();$failure='busy';throw 'locked'}
            $held.Add($mutex)
        }
        $dir=[IO.DirectoryInfo]::new($root)
        while($dir){
            if(!$dir.Exists -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'alias'}
            $dir=$dir.Parent
        }
        if(Test-DragonOtherSession){throw 'other login'}
        if(Test-DragonOldProcess){$failure='busy';throw 'old process'}
        if(Get-DragonLegacyStartup){[Console]::WriteLine('startup')}else{[Console]::WriteLine('ready')}
        while($null -ne ($request=[Console]::ReadLine())){
            try{$unsafe=$request -cne 'check' -or (Test-DragonOtherSession)}catch{$unsafe=$true}
            if($unsafe){
                [Console]::WriteLine('unsafe')
                # Retain the local lock until the parent drains its workers.
                while($null -ne [Console]::ReadLine()){}
                break
            }
        }
    }catch{[Console]::WriteLine($failure)}
    finally{
        foreach($mutex in $held){$mutex.ReleaseMutex();$mutex.Dispose()}
    }
}

Enter-DragonLegacyRoot $env:DRAGONBOT_LOCK_ROOT $env:DRAGONBOT_LOCK_KIND

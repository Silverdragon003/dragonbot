import {spawnSync} from 'node:child_process';
import {join} from 'node:path';

export function windows(locked){
  const exe=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const allowed=/^(path|systemroot|windir|systemdrive|comspec|pathext|temp|tmp|userprofile|localappdata|appdata|programdata|programfiles(?:\(x86\))?)$/i;
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>allowed.test(name)));
  // Batch all changed records into one local CurrentUser call. This matches
  // desktop/panel.ps1's null entropy and preserves the exact plaintext bytes.
  function transform(method,items){
    if(!items.length)return [];
    const code=`
      $ErrorActionPreference='Stop'
      Add-Type -AssemblyName System.Security
      $scope=[Security.Cryptography.DataProtectionScope]::CurrentUser
      while($null -ne ($line=[Console]::ReadLine())){
        $raw=[Convert]::FromBase64String($line)
        try {
          $result=[Security.Cryptography.ProtectedData]::${method}($raw,$null,$scope)
          [Console]::WriteLine([Convert]::ToBase64String($result))
          [Array]::Clear($result,0,$result.Length)
        } finally {[Array]::Clear($raw,0,$raw.Length)}
      }`;
    const input=items.map(b=>b.toString('base64')+'\n').join('');
    const result=spawnSync(exe,['-NoLogo','-NoProfile','-NonInteractive','-Command',code],
      {env,input,encoding:'utf8',windowsHide:true,maxBuffer:Math.max(1024*1024,input.length*2),timeout:30000});
    if(result.status!==0)throw locked();
    const lines=result.stdout.split(/\r?\n/);
    if(lines.pop()!==''||lines.length!==items.length)throw locked();
    return lines.map(line=>Buffer.from(line,'base64'));
  }
  return {sealMany:items=>transform('Protect',items),openMany:items=>transform('Unprotect',items)};
}

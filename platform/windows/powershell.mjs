import {lstatSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';

// Prefer the system installation of PowerShell 7. A cold Windows PowerShell
// host can take seconds for every short DPAPI operation on Server images.
// Never look up an interpreter on PATH or in a local project directory.
export function systemShell(){
  const programFiles=process.env.ProgramFiles;
  if(programFiles&&isAbsolute(programFiles)){
    const current=join(programFiles,'PowerShell','7','pwsh.exe');
    if(lstatSync(current,{throwIfNoEntry:false})?.isFile())return current;
  }
  return join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
}

import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {constants,copyFileSync,lstatSync,mkdirSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,posix,relative,resolve,sep} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {parseCompanion} from '../../providers/profile.mjs';
import {restoreFollowUps} from '../../core/memory/follow-ups.mjs';
import {whale,templateFile} from '../../providers/presets.mjs';
import {openProfiles} from './profiles.mjs';
import {inventory} from './migration-snapshot.mjs';

// These are complete *sets*, not an allowlist of interchangeable versions.
// SHA-256 over the Git blobs, accepting Windows text checkouts too. Never
// import a module, dot-source a script or run the launcher under --app.
const originalMemory='524e8426f38903d819833c4123786a1da15d591a9e2e51ede4b9c0d1522f6e9e';
const beforeRefactor={
  'package.json':'748dd82218556882b1595a120f74a268697a9ecbe6f47d28069d1b68ec9e7b9a',
  'desktop/panel.ps1':'e383dc31c078382b7aba42b45983fa7315b52a266700a4fe554bae1d16de54b2',
  'desktop/companions.ps1':'714e6d79cf4778bb38eb6431eac429cdbce4950dbacd6d6164ae5cdfd5eb4233',
  'src/bridge.mjs':'fbec949aff161cb634380d3ed0927505919b0a679745b61297938e93ed513fc2',
  'src/chat/dialogue.mjs':'af2b262cafd9dc3e8437abb1a287ccc3748397fc1f8d05d27fda721c88674962',
  'src/memory/memory.mjs':originalMemory
};
const releases={
  '2a783ae10fd725e101dd1f06b7e12b11d16bbee6':{ // v2.3.0
    'src/memory/memory.mjs':originalMemory,
    'package.json':'259c50b77580d1da845f655d412a714b57acc31ad5821106c4fd842d45801968',
    'desktop/panel.ps1':'02a3a02faf5724aee9c0ee2bba0688bb9ad1d29ac9067792147dbfb595cf6bf8',
    'desktop/companions.ps1':'4a11ec40aabaaac11a8f171e4fc71675dc389dd3ab859176189172933f068f9a',
    'src/bridge.mjs':'324aaafa97f58c6041bba03dc34a0af0375ccec603aa612bfb4e92fe02297958',
    'src/chat/dialogue.mjs':'701501fe2153070d3f19898b3939e039cb5a3596b4d8df56b5539df2e359611a'
  },
  '214e5a41324b4d6d21956874d0e91c23324c2925':beforeRefactor,
  'faf8816fa670046fc09a6f612c7ef79a5eccca35':{ // PR #13, same package.json as the previous main
    ...beforeRefactor,
    'src/chat/dialogue.mjs':'43a220f2005c1fd66a7255515fbca619e132c7f16d45a8dc46b1240f875e769d',
    'src/memory/memory.mjs':'a3b8766e1dcb3fdc97c55cd0701faeec4f1f9f92acbdb7f85335ee0595f93c85'
  }
};
const common={
  '启动 DragonBot.cmd':'3338ad45dfbbe0e0684a3cd2ca637253439963b555888b6db1b13d2b5f29bcf8',
  'src/companion.mjs':'0126f56bbcc1aaf37a35f24e5e378f470b7e3d10dfe88713cebe477600148f1c',
  'src/calls/phone-tunnel.mjs':'ff5da9373bb44af1878e1a25e484ba1178a117920f501ec147c57699db274c38',
  'src/memory/call-review.mjs':'04a6a47dc4143cfc040ad3b66b49cb96e90f5bdd6d08cf66aef1d95f6ec109fd',
  'src/memory/context.mjs':'7e030e0e1ef5302de7144b262597102bf2f4b46388245c469e6ce441a0e755f8',
  'src/memory/guards.mjs':'da6a5597b071469cef4320bf2212142dcf9341c85e004f919ef24e48e5b882da',
  'src/subscription/options.mjs':'2c0b97b665822972e3e299664273e7efe4058c25cc3820a58b42bc9e75e76b93',
  'src/memory/vault.mjs':'351737f4f13eda256f89f861a5e55a7094535df6f38722e7e4c28245467fba1f',
  'src/memory/follow-ups.mjs':'8e45647dd91401482a2212c23eee77181e3b3934b72f6975c318f47f7eeae702',
  'src/memory/recall.mjs':'a09324d45eab575f97b387780a306512a448cfaf0a62c58025d7589fe1ed0c5c'
};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function check(valid,code='migration-legacy-read'){
  if(!valid)throw Object.assign(Error(code),{code});
}
function baseline(app){
  try{
    check(isAbsolute(app)&&realpathSync.native(app)===resolve(app));
    const files=new Map();
    function get(path){
      const file=join(app,path),stat=lstatSync(file);
      check(stat.isFile()&&stat.nlink===1&&stat.size<=256*1024&&realpathSync.native(file)===file);
      const bytes=readFileSync(file),text=bytes.toString('utf8').replaceAll('\r\n','\n');
      check(bytes.equals(Buffer.from(text))||bytes.equals(Buffer.from(text.replaceAll('\n','\r\n'))));
      files.set(path,text);
      return hash(text);
    }
    // Always match an entire reviewed build. Two builds may have the same
    // package.json. Keep the exact bytes checked for the subsequent read.
    for(const [path,digest] of Object.entries(common))check(get(path)===digest);
    const actual=new Map();
    for(const release of Object.values(releases)){
      for(const path of Object.keys(release))if(!actual.has(path))actual.set(path,get(path));
    }
    const matches=Object.keys(releases).filter(id=>
      Object.entries(releases[id]).every(([path,digest])=>actual.get(path)===digest));
    check(matches.length===1);
    return {commit:matches[0],files};
  }catch{check(false,'migration-legacy');}
}

// Load only the pinned, static ESM dependency graph, from the previously
// checked bytes. No resolution against node_modules, --app or the copy.
// recall's lazy encoder import is unreachable: no index or model is opened.
async function readers(files){
  const urls=new Map();
  function url(name){
    if(urls.has(name))return urls.get(name);
    check((Object.hasOwn(common,name)||name==='src/memory/memory.mjs')&&name.endsWith('.mjs'));
    const source=files.get(name).replace(/from '(\.[^']+)'/g,(_,path)=>
      "from '"+url(posix.join(posix.dirname(name),path))+"'");
    const value='data:text/javascript;base64,'+Buffer.from(source).toString('base64');
    urls.set(name,value);
    return value;
  }
  const modules=['companion','calls/phone-tunnel','memory/vault','memory/context',
    'memory/memory','memory/follow-ups','memory/call-review'];
  return Object.assign({},...await Promise.all(modules.map(m=>import(url('src/'+m+'.mjs')))));
}

// Parse definitions only. Never execute the 2.x script bodies, GUI, probes,
// QQ/speech startup, environment credential fallback or scheduled tasks.
// The two scripts arrive via stdin from the verified buffers. No secret,
// profile text or user-controlled path is inserted into a command line.
const readPanel=String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$utf8=[Text.UTF8Encoding]::new($false)
$repo=[Environment]::CurrentDirectory
$dir=Join-Path $repo 'data'
$localRoot=Join-Path $repo 'local'
$script:bookFile=Join-Path $dir 'companions.dpapi'
$script:isPortable=([Console]::ReadLine() -ceq 'portable')
$allowed=@('Read-Login','Get-MemoryKey','New-CompanionRecord','Read-CompanionBook',
  'Get-CompanionHome','Get-CompanionLoginPath','Update-WhaleDefaultText',
  'Get-CompanionPromptFiles','Read-CompanionPrompt','Get-AuxSource','Get-CompanionPublicSettings')
foreach($scriptName in 'panel','companions'){
  $src=$utf8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
  $ast=[ScriptBlock]::Create($src).Ast
  foreach($fn in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)){
    if($fn.Name -cin $allowed){. ([ScriptBlock]::Create($fn.Extent.Text))}
  }
}
Read-CompanionBook
if($script:bookFault){throw 'book'}
$sha=[Security.Cryptography.SHA256]::Create()
$rows=@(foreach($entry in $script:book){
  $folder=Get-CompanionHome $entry.id
  $login=Read-Login (Get-CompanionLoginPath $entry.id)
  if(![IO.File]::Exists((Join-Path $folder 'memory-key.dpapi'))){throw 'key'}
  $key=[Convert]::FromBase64String((Get-MemoryKey $folder))
  try{
    @{profile=(Get-CompanionPublicSettings $entry);enabled=$entry.enabled;paused=[bool]$login.paused;
      app=if($login.userOpenid){$login.appId}else{''};owner=[string]$login.userOpenid;
      digest=[BitConverter]::ToString($sha.ComputeHash($key)).Replace('-','').ToLowerInvariant()}
  }finally{[Array]::Clear($key,0,$key.Length)}
})
[Console]::WriteLine([Convert]::ToBase64String($utf8.GetBytes((ConvertTo-Json -InputObject $rows -Compress -Depth 8))))
`;
function panel(tmp,kind,files){
  const input=[kind,...['panel','companions'].map(s=>
    Buffer.from(files.get('desktop/'+s+'.ps1')).toString('base64'))].join('\n')+'\n';
  const win=process.env.SystemRoot,system=join(win,'System32'),shell=join(system,'WindowsPowerShell','v1.0');
  const env={SystemRoot:win,windir:win,PATH:system+';'+shell,PSModulePath:join(shell,'Modules'),
    TEMP:tmp,TMP:tmp,USERPROFILE:tmp,APPDATA:tmp,LOCALAPPDATA:tmp};
  const result=spawnSync(join(shell,'powershell.exe'),['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',
    Buffer.from(readPanel,'utf16le').toString('base64')],
  {env,input,cwd:tmp,windowsHide:true,timeout:30000,maxBuffer:16*1024*1024});
  try{
    check(result.status===0);
    return JSON.parse(Buffer.from(result.stdout.toString('ascii').trim(),'base64').toString('utf8'));
  }finally{result.stdout?.fill(0);result.stderr?.fill(0);}
}

const record=/^data\/(?:companions\/([a-f0-9]{32})\/)?([^/]+)$/;
const encrypted=/^(memory|phone-tunnel|outbound)-([0-9a-f]{64})\.enc$/;
function outside(dir,file){
  const rel=relative(dir,file);
  return isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep);
}
function duplicate(copy,tmp){
  const root=join(tmp,'data'),localRoot=join(tmp,'local'),vaults=[];
  mkdirSync(root,{mode:0o700});
  mkdirSync(localRoot,{mode:0o700});
  // Old books can contain the exact stock whale persona. Match the current
  // profile adapter's bundled fallback as well as the user's local override.
  mkdirSync(join(tmp,'prompts'),{mode:0o700});
  for(const [field,name] of Object.entries(whale.sheets)){
    const file=templateFile(whale.id,field);
    if(lstatSync(file,{throwIfNoEntry:false})?.isFile())
      copyFileSync(file,join(tmp,'prompts',name),constants.COPYFILE_EXCL);
  }
  for(const row of inventory(copy)){
    const [,id='astra',name]=record.exec(row.path)??[];
    const enc=name&&encrypted.exec(name);
    if(row.dir||!(enc||name==='companion-link.enc'||/^(memory-key|companions|qq|deepseek|voice-usage)\.dpapi$/.test(name)||
       /^local\/prompts\/大肥鱼(?:语音)?\.md$/.test(row.path)))continue;
    const file=join(tmp,row.path);
    check(!outside(tmp,file));
    mkdirSync(dirname(file),{recursive:true,mode:0o700});
    copyFileSync(row.file,file,constants.COPYFILE_EXCL);
    if(enc)vaults.push({file,id,type:enc[1],aad:Buffer.from(enc[2],'hex')});
  }
  return {root,localRoot,vaults};
}

function readMemory(legacy,data,report){
  check(data?.version===2&&Array.isArray(data.notes));
  const turns=legacy.savedTurns(data.turns),digest=legacy.readDigest(data.digest);
  check(turns.length===(data.turns?.length??0));
  if(data.callSummary!=null)check(legacy.readCallSummary(data.callSummary));
  const now=Date.now(),expected={...data};
  restoreFollowUps(expected,now);
  legacy.restoreFollowUps(data,now);
  check(isDeepStrictEqual(expected.followUps,data.followUps));
  check(data.pendingCalls==null||Array.isArray(data.pendingCalls),'migration-pending-invalid');
  for(const ticket of data.pendingCalls??[]){
    check(ticket&&!ticket.retried&&legacy.recoverCall(ticket,turns,digest).length>0,'migration-pending-invalid');
    report.pendingCalls++;
  }
  report.memories+=data.notes.length;
  report.turns+=turns.length;
}

function verifyData({root,localRoot,vaults},{kind,protection},rows,legacy){
  const profiles=openProfiles({root,localRoot,env:{},portable:kind==='portable',create:true,protection});
  const current=profiles.list(),keys=new Map();
  const report={companions:current.length,memories:0,turns:0,pendingCalls:0};
  check(Array.isArray(rows)&&current.length&&rows.length===current.length);
  try{
    for(const [index,{id,enabled,qqPaused}] of current.entries()){
      const {profile,login,memoryKey}=profiles.worker(id,{offline:true});
      const key=Buffer.from(memoryKey,'base64'),old=rows[index];
      keys.set(id,key);
      check(old.digest===hash(key)&&old.enabled===enabled&&old.paused===qqPaused&&
        (old.app||undefined)===login?.appId&&(old.owner||undefined)===login?.userOpenid);
      check(isDeepStrictEqual(legacy.parseCompanion(old.profile),parseCompanion(profile)));
      const folder=legacy.profileDir(root,id);
      const {app,owner}=legacy.companionScope(folder,key,id,old.app,old.owner);
      legacy.openPhoneSettings(folder,key,app).route();
      legacy.openVault(folder,key,app,owner).load();
      legacy.openVault(folder,key,'bili-account:'+app,owner).load();
    }
    // Check inactive accounts too. A good active namespace does not prove
    // that a prior QQ account can still be loaded after the switch.
    for(const {file,id,aad,type} of vaults){
      if(!keys.has(id))keys.set(id,protection.open(readFileSync(join(dirname(file),'memory-key.dpapi'))));
      const data=legacy.openPrivateJson(file,keys.get(id),aad,Boolean).load();
      if(type==='memory')readMemory(legacy,data,report);
      else if(type==='phone-tunnel')check(data.version===1&&['quick','fixed'].includes(data.mode)&&
        (data.fixed===null?data.mode==='quick':legacy.validFixedRoute(data.fixed)));
      else check(data.version===1&&Array.isArray(data.items));
    }
    return report;
  }finally{for(const bytes of keys.values())bytes.fill(0);}
}

export function createLegacyReader({app,kind,root,protection}){
  check(process.platform==='win32'&&['standard','portable'].includes(kind),'migration-legacy');
  const {commit,files}=baseline(app);
  return async copy=>{
    try{
      check(baseline(app).commit===commit,'migration-legacy');
      const parent=realpathSync.native(tmpdir()),dir=dirname(copy.root);
      check(dirname(dir)===parent&&/^dragonbot-rehearsal-[a-f0-9-]{36}$/.test(basename(dir))&&
        join(dir,'data')===copy.root&&join(dir,'local')===copy.localRoot&&
        realpathSync.native(copy.root)===copy.root&&realpathSync.native(copy.localRoot)===copy.localRoot&&
        outside(root,dir)&&outside(dir,root));
      const legacy=await readers(files);
      // companionScope can create a link when a QQ account is first paired.
      // Neither the actual installation nor the 3.x verifier's copy is writable
      // by the legacy helpers. No unencrypted credentials are staged.
      const tmp=join(parent,'dragonbot-legacy-'+randomUUID());
      mkdirSync(tmp,{mode:0o700});
      try{
        const data=duplicate(copy,tmp);
        const report=verifyData(data,{kind,protection},panel(tmp,kind,files),legacy);
        check(baseline(app).commit===commit,'migration-legacy');
        return {ok:true,version:'2.3.0',commit,...report};
      }finally{
        check(dirname(tmp)===parent&&basename(tmp).startsWith('dragonbot-legacy-')&&realpathSync.native(tmp)===tmp);
        rmSync(tmp,{recursive:true,maxRetries:4,retryDelay:75});
      }
    }catch(e){
      check(false,['migration-pending-invalid','migration-legacy'].includes(e?.code)?e.code:'migration-legacy-read');
    }
  };
}

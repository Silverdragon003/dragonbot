import {spawn as launch} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {isAbsolute,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {wakeKey,wakeMatcher} from '../../providers/asr/desktop-wake.mjs';

const worker=fileURLToPath(new URL('../../providers/asr/desktop-wake.mjs',import.meta.url));
const page=new URL('./wake-capture.html',import.meta.url).href;
const preload=fileURLToPath(new URL('./wake-preload.js',import.meta.url));
const worklet=new URL('./wake-pcm.js',import.meta.url).href;
const events='dragonbot:wake:packet',start='dragonbot:wake:start',stop='dragonbot:wake:stop';
const idle=new Set(['idle','ended','failed','expired']);
const deviceKey=value=>typeof value==='string'&&/^[a-zA-Z0-9_.:+/=-]{1,256}$/.test(value);
const systemEnv=()=>Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','TMPDIR']
  .filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
const ownOrigin=origin=>origin==='file:///'||origin==='file://'||origin===page;

// desktop-wake reads the first line as ASCII and all other bytes as PCM16.
// Never pipe a profile, transcript or credential into the detector.
function config(words){
  return JSON.stringify({words}).replace(/[^\x00-\x7f]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))+'\n';
}
function inputs(rows){
  if(!Array.isArray(rows)||rows.length>64)return;
  const result=[],seen=new Set(['default']);
  for(const row of rows){
    if(!deviceKey(row?.id)||typeof row.label!=='string'||row.label.length>256)return;
    if(seen.has(row.id))continue;
    seen.add(row.id);
    result.push({id:row.id,label:row.label.replace(/[\p{Cc}\p{Cf}]/gu,'').trim()});
  }
  return result;
}

// One detector and one private capture window per desktop, irrespective of
// how many pets are visible. The host refreshes eligibility every 1.3 s.
export function createWake({electron,node,localRoot,onWake,onState=()=>{},onDevices=()=>{},
  hidden=false,spawn=launch,now=Date.now}){
  let session,active,retiring,calling,closed=false,signature='',generation=0,lastSync=0,after=0;
  let previous='',lastDevices='',failure='',retry=0,attempts=0;
  function report(phase,issue){
    const key=phase+':'+(issue??'');
    if(key===previous)return;
    previous=key;
    onState(issue?{phase,issue}:{phase});
  }
  function devices(list){
    const key=JSON.stringify(list);
    if(lastDevices!==key){lastDevices=key;onDevices(list);}
  }
  function current(job){
    return !closed&&active===job&&job.generation===generation&&now()>=lastSync&&now()-lastSync<10000;
  }
  function owns(wc){
    return !!wc&&!!active&&current(active)&&active.window?.webContents===wc&&active.started!==undefined&&
      !wc.isDestroyed()&&!wc.mainFrame?.detached&&wc.mainFrame?.url===page&&wc.getURL()===page;
  }
  function privateSession(){
    if(session)return session;
    // This non-persistent partition keeps device IDs stable across a call.
    // No other page, including the management panel, shares the grant.
    const s=electron.session.fromPartition('dragonbot-wake-'+randomUUID(),{cache:false});
    if(s===electron.session.defaultSession||s.isPersistent?.())throw Error('partition');
    const allowed=(wc,permission,details)=>permission==='media'&&owns(wc)&&!details?.embeddingOrigin&&
      details?.isMainFrame===true&&details.requestingUrl===page&&
      (details.securityOrigin==null||ownOrigin(details.securityOrigin));
    s.setPermissionCheckHandler((wc,permission,origin,details)=>
      allowed(wc,permission,details)&&details.mediaType==='audio'&&ownOrigin(origin));
    s.setPermissionRequestHandler((wc,permission,reply,details)=>reply(allowed(wc,permission,details)&&
      Array.isArray(details.mediaTypes)&&details.mediaTypes.length===1&&details.mediaTypes[0]==='audio'));
    s.setDisplayMediaRequestHandler((_request,reply)=>reply(null));
    s.webRequest.onBeforeRequest((request,reply)=>reply({cancel:request.url!==page&&request.url!==worklet}));
    session=s;
    return s;
  }
  function release(job,ack=false){
    if(!job||job!==active)return retiring;
    active=undefined;
    clearInterval(job.timer);
    const {window:win,child}=job;
    let finish;
    const released=new Promise(resolve=>{finish=resolve;});
    const done=()=>{
      clearTimeout(job.force);
      if(win&&!win.isDestroyed()){
        if(job.receive&&!win.webContents.isDestroyed())win.webContents.ipc.removeListener(events,job.receive);
        win.destroy();
      }
      finish();
    };
    // Stop accepting packets before closing either pipe. On a wake, give
    // the renderer a chance to stop its microphone track before the call.
    if(child){
      child.stdin.destroy();
      if(child.pid&&child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    }
    if(ack&&win&&!win.isDestroyed()&&!win.webContents.isDestroyed()){
      job.stopped=done;
      job.force=setTimeout(done,400);
      try{win.webContents.send(stop);}catch{done();}
    }else done();
    retiring=Promise.all([released,job.exited]).finally(()=>{retiring=undefined;});
    return retiring;
  }
  function fail(job,issue){
    if(job!==active)return;
    release(job);
    failure=issue;
    // Never keep reopening a refused or disconnected microphone. A device
    // change or explicit off/on supersedes the failed configuration.
    retry=['device','microphone'].includes(issue)||++attempts>=3?Infinity:now()+5000*attempts;
    report('error',issue);
  }
  async function matched(job,index){
    if(!current(job)||job.lastAudio===undefined||now()-job.lastAudio>1000||!job.ids[index])return fail(job,'engine');
    const id=job.ids[index],startTime=now();
    const pending=release(job,true);
    after=startTime+4000;
    report('waking');
    await pending;
    if(closed||generation!==job.generation||now()-startTime>1500||now()-lastSync>=10000)return;
    calling=true;
    try{await onWake(id);}
    catch{if(!closed&&generation===job.generation)report('error','call');}
    finally{calling=false;}
  }
  function capture(job,deviceId){
    const win=job.window=new electron.BrowserWindow({
      show:false,skipTaskbar:true,focusable:false,width:1,height:1,
      webPreferences:{session:privateSession(),preload,sandbox:true,contextIsolation:true,nodeIntegration:false,
        webSecurity:true,webviewTag:false,devTools:false,backgroundThrottling:false,autoplayPolicy:'no-user-gesture-required'}
    });
    const wc=win.webContents;
    wc.setWindowOpenHandler(()=>({action:'deny'}));
    for(const event of ['will-attach-webview','will-navigate','will-frame-navigate','will-redirect'])
      wc.on(event,e=>e.preventDefault());
    win.once('closed',()=>fail(job,'microphone'));
    wc.once('render-process-gone',()=>fail(job,'microphone'));
    job.receive=(event,kind,value,time)=>{
      if(event.sender!==wc||wc.isDestroyed()||event.senderFrame!==wc.mainFrame||event.senderFrame?.url!==page)return;
      if(kind==='stopped'){job.stopped?.();return;}
      if(!owns(wc))return;
      if(kind==='error')return fail(job,value==='device'?'device':'microphone');
      if(kind==='devices'){
        const list=inputs(value);
        if(list)devices(list);
        return;
      }
      if(kind!=='pcm'||!(value instanceof Uint8Array)||value.byteLength!==2048)return;
      const at=now();
      if(!Number.isSafeInteger(time)||time>at+250||at-time>1000||at-job.lastAudio>2000)
        return fail(job,'timeout');
      const stream=job.child.stdin;
      if(!stream.writable||stream.writableLength>24000)return fail(job,'engine');
      job.lastAudio=at;
      try{stream.write(value,()=>value.fill(0));}
      catch{return fail(job,'engine');}
      if(at-job.started>30000)attempts=0;
      report('listening');
    };
    wc.ipc.on(events,job.receive);
    win.loadURL(page).then(async()=>{
      if(!current(job)||wc.isDestroyed()||wc.getURL()!==page)return;
      const os=electron.systemPreferences;
      const access=os?.getMediaAccessStatus?.('microphone');
      if(['denied','restricted'].includes(access))return fail(job,'microphone');
      if(access==='not-determined'&&os?.askForMediaAccess){
        if(!await os.askForMediaAccess('microphone'))return fail(job,'microphone');
        if(!current(job)||wc.isDestroyed()||wc.getURL()!==page)return;
      }
      job.started=now();
      wc.send(start,deviceId);
    }).catch(()=>fail(job,'microphone'));
  }
  function begin(entries,deviceId){
    const job=active={generation,ids:entries.map(e=>e.id),created:now()};
    report('starting');
    if(!current(job))return;
    try{
      if(!isAbsolute(node)||!isAbsolute(localRoot))throw Error('runtime');
      const child=job.child=spawn(node,[worker],{cwd:join(localRoot,'asr'),env:systemEnv(),
        stdio:['pipe','pipe','ignore'],windowsHide:true});
      job.exited=new Promise(resolve=>child.once('close',()=>{resolve();fail(job,'engine');}));
      for(const emitter of [child,child.stdout,child.stdin])emitter.on('error',()=>fail(job,'engine'));
      let tail='';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data',data=>{
        if(!current(job))return;
        tail+=data;
        if(tail.length>64)return fail(job,'engine');
        while(current(job)&&tail.includes('\n')){
          const cut=tail.indexOf('\n'),line=tail.slice(0,cut);
          tail=tail.slice(cut+1);
          if(!job.window&&line==='ready'){
            try{capture(job,deviceId);}catch{fail(job,'microphone');}
          }else if(/^wake (?:0|[1-9][0-9]?)$/.test(line))void matched(job,Number(line.slice(5)));
          else fail(job,'engine');
        }
      });
      job.timer=setInterval(()=>{
        const at=now();
        if(!current(job)||at<job.created||(job.lastAudio===undefined?at-job.created>30000:at-job.lastAudio>2000))
          fail(job,'timeout');
      },500);
      child.stdin.write(config(entries.map(e=>e.word)));
    }catch{fail(job,'engine');}
  }
  function sync({companions=[],paused=false,deviceId=''}={}){
    if(closed)return;
    const time=now();
    const stale=time<lastSync||time-lastSync>=10000;
    lastSync=time;
    const list=Array.isArray(companions)?companions:[];
    const enabled=list.filter(c=>c?.enabled===true&&c.options?.listen===true&&c.options.show===true);
    const entries=enabled.filter(c=>c.ready===true&&c.callAvailable===true&&c.asr===true)
      .map(c=>({id:c.id,run:c.run,word:wakeKey(c.options.word)})).sort((a,b)=>String(a.id).localeCompare(String(b.id)));
    const key=JSON.stringify([entries,deviceId]);
    const busy=hidden||paused||list.some(c=>!idle.has(c?.call?.phase));
    if(signature!==key||busy||stale||!entries.length){
      generation++;
      release(active);
      if(signature!==key){failure='';retry=attempts=0;}
      signature=key;
    }
    if(!enabled.length){if(lastDevices)devices([]);return report('off');}
    if(busy){after=time+2000;return report('paused');}
    if(!entries.length)return report('paused',enabled.some(c=>c.asr!==true)?'engine':undefined);
    if(deviceId!==''&&!deviceKey(deviceId))return report('error','device');
    if(active||retiring||calling||time<after)return;
    if(time<retry)return report('error',failure);
    try{
      if(entries.some(e=>typeof e.id!=='string'||!e.id)||new Set(entries.map(e=>e.id)).size!==entries.length)throw Error('id');
      wakeMatcher(entries.map(e=>e.word));
    }catch{return report('error','word');}
    begin(entries,deviceId);
  }
  async function close(){
    closed=true;generation++;
    release(active);
    if(lastDevices)devices([]);
    report('off');
    await retiring;
  }
  return {sync,close};
}

import {useEffect,useState} from 'react';
import {Check,ChevronRight,MessageCircle,Pause,Play,QrCode,ShieldCheck,Smartphone} from 'lucide-react';
import {api,ApiError,command,pathFor,type Companion,type Device,type Devices,type Grant,type Message} from './api';
import {Card,Heading,LinkRow,Load,Modal,QR,Spinner,Switch,useBoard,useFetch,useWork} from './shared';

function qqHint(c:Companion,offline:boolean){
  if(c.qqPaused)return 'QQ 已暂停，原来的绑定和记忆都保留着。';
  if(offline)return '后台处于离线模式，联网后可以使用 QQ 私聊。';
  if(c.state.issue==='noKey')return '请先在「伙伴管理」里配置聊天模型和密钥。';
  if(!c.state.running)return '请先启动这位伙伴，再使用 QQ 私聊。';
  if(!c.qqBound)return '绑定后就能在 QQ 私聊。电脑和手机通话无需绑定。';
  switch(c.state.stats.qqState){
    case 'online':return '已连接。暂停后保留绑定和记忆，通话不受影响。';
    case 'paused':return 'QQ 已暂停，原来的绑定和记忆都保留着。';
    case 'connecting':return '正在连接 QQ，可以先打电话。';
    case 'retry':return 'QQ 正在重连，通话不受影响。';
    case 'blocked':return 'QQ 拒绝连接。请检查机器人的上线或沙箱状态。';
    case 'badLogin':return 'QQ 登录失败。请检查网络，或重新扫码。';
    case 'disconnected':return 'QQ 已离线，仍可使用记忆和通话。';
    default:return '已绑定，等待连接 QQ。';
  }
}

export function QQPanel(){
  const {current:c,roster,refresh,navigate}=useBoard(),{perform,busy}=useWork();
  const {item:q,error,reload}=useFetch<Message>(pathFor(c.id,'/qq'),c.state.run,1800);
  const pending=q?.session;
  const needKey=c.state.issue==='noKey';
  const offline=roster.offline||c.state.offline;
  const blocked=offline||busy||!c.state.running;
  const online=c.qqBound&&!c.qqPaused&&c.state.running&&!offline&&c.state.stats.qqState==='online';
  const canPause=!pending||q?.issue==='pauseRequired'&&!c.qqPaused;
  const commandQQ=(action:string,more={})=>perform(async()=>{
    await command(c.id,'qq.'+action,{...(['select','confirm','cancel'].includes(action)?{session:pending}:{}),...more});
    reload();await refresh();
  });
  useEffect(()=>{if(q?.phase==='done')void refresh();},[q?.phase,refresh]);
  return <>
    <Heading title="QQ" caption={'仅对 '+c.name+' 生效，修改后自动保存。'}/>
    <Card>
      <LinkRow icon={MessageCircle} title="QQ 私聊" desc={qqHint(c,offline)} extra={<div className="btn-row qq-actions">
        {c.qqBound&&<button disabled={busy||!canPause||c.qqPaused&&blocked} onClick={()=>commandQQ(c.qqPaused?'resume':'pause')}>
          {c.qqPaused?<><Play/>启用 QQ</>:<><Pause/>暂停 QQ</>}</button>}
        {q&&!pending&&<button disabled={blocked||needKey} className={c.qqBound?'plain':'primary'} onClick={()=>commandQQ('scan')}>
          <QrCode/>{c.qqBound?'重新扫码':'绑定 QQ'}</button>}
      </div>}/>
      {!offline&&needKey&&<button className="plain" onClick={()=>navigate('profile')}>配置模型与密钥<ChevronRight/></button>}
      {!q?<Load error={error} retry={reload}/>:!!(pending||q.issue||q.phase==='done'&&online)&&<div className="stack section-pad">
        {q.issue&&<div className="notice">{new ApiError(q.issue).message}</div>}
        {q.phase==='qr'&&q.matrix&&<div className="stack center"><QR matrix={q.matrix}/><p>用手机 QQ 扫码，在腾讯页面确认。</p></div>}
        {q.phase==='chooseBot'&&<><p>选择 {c.name} 专用的 QQ 机器人。</p>{q.apps?.map(appId=>
          <button key={appId} disabled={busy} onClick={()=>commandQQ('select',{appId})}>AppID　{appId}</button>)}</>}
        {q.phase==='confirm'&&<><p>将机器人 {q.appId} 绑定给 {c.name}。{c.qqBound?'确认后会替换本伙伴原来的绑定。':''}</p>
          <button disabled={busy} className="primary" onClick={()=>commandQQ('confirm')}><Check/>确认绑定</button></>}
        {q.phase==='pair'&&q.pin&&<><p>请在这个 QQ 机器人的私聊里发一次下方口令，不要转发给别人。</p><strong className="code">绑定{q.pin}</strong></>}
        {['opening','refresh','connecting'].includes(q.phase)&&<p><Spinner/> {q.phase==='connecting'?'正在连接 QQ…':'正在准备绑定…'}</p>}
        {q.phase==='done'&&online&&<p className="hint">绑定成功。可以在 QQ 私聊发「/状态」试试。</p>}
        {pending&&<div className="btn-row"><button disabled={busy} onClick={()=>commandQQ('cancel')}>取消本次绑定</button></div>}
      </div>}
    </Card>
  </>;
}

const accessLabels:Record<Grant,string>={read:'查看状态',edit:'修改资料和偏好',memory:'查看和编辑记忆',call:'发起手机通话'};
function Approve({device,close,reload}:{device:Device,close:()=>void,reload:()=>void}){
  const {roster,current}=useBoard(),{busy,perform}=useWork();
  const [name,rename]=useState('我的手机'),[grants,update]=useState<Device['grants']>({[current.id]:['read']});
  function set(id:string,g:Grant,checked:boolean){
    const next={...grants};
    if(g==='read'&&!checked)delete next[id];
    else next[id]=checked?[...(next[id]??[]),g]:next[id].filter(k=>k!==g);
    update(next);
  }
  function approve(){
    void perform(async()=>{
      await api('/v1/devices/'+device.id,'PATCH',{confirm:true,name,grants});
      close();reload();
    },'配对完成。');
  }
  return <Modal title="确认手机权限" busy={busy} close={close}>
    <div className="stack">
      <p>请先确认编号与手机上的一致。</p>
      <strong className="code">{device.id.slice(-8).toUpperCase()}</strong>
      <label>设备名称<input maxLength={64} value={name} onChange={e=>rename(e.target.value)}/></label>
      {roster.companions.map(c=><div key={c.id} className="permission">
        <div className="spread"><b>{c.name}</b><Switch label={'允许查看'+c.name} checked={!!grants[c.id]} onChange={on=>set(c.id,'read',on)}/></div>
        {grants[c.id]&&<div className="stack section-pad">{(['edit','memory','call'] as const).map(g=>
          <div key={g} className="spread"><span>{accessLabels[g]}</span><Switch label={c.name+accessLabels[g]} checked={grants[c.id].includes(g)} onChange={on=>set(c.id,g,on)}/></div>)}</div>}
      </div>)}
      <button className="primary" disabled={busy||!name.trim()||!Object.keys(grants).length} onClick={approve}>确认配对</button>
    </div>
  </Modal>;
}
export function DevicesPanel(){
  const {roster}=useBoard(),{busy,perform}=useWork();
  const {item,error,reload}=useFetch<Devices>('/v1/devices','',3500);
  const [card,pair]=useState<{matrix:string[],expiresAt:number,id:string}>(),[review,select]=useState<Device>();
  const title=(id:string)=>roster.companions.find(c=>c.id===id)?.name||'其他伙伴';
  const revoke=(id:string)=>perform(async()=>{
    await api('/v1/devices/'+id,'DELETE',{confirm:true});pair(undefined);reload();
  },'访问权限已撤销。');
  useEffect(()=>{
    const found=item?.devices.find(x=>x.id===card?.id&&x.pending);
    if(found){pair(undefined);select(found);}
    else if(card&&card.expiresAt<Date.now())pair(undefined);
  },[card,item]);
  if(!item)return <Load error={error} retry={reload}/>;
  return <><Heading title="已配对设备" caption="你可以按伙伴单独授权，随时撤销。" />
    <Card title="手机管理" action={<span className="tag">{item.enabled?'已启用':'未开启'}</span>}>
      {item.enabled?<div className="stack">
        <p>{item.origin}</p><div className="btn-row"><button disabled={busy} className="primary" onClick={()=>perform(async()=>pair(await api('/v1/devices/pair','POST',{})))}>
          <QrCode/>配对手机</button></div>
      </div>:<>
        <LinkRow icon={ShieldCheck} title="仅限本机" desc="通话二维码只能接听电话。开启手机管理需要独立的 HTTPS 入口。"/>
        <p className="hint">请按后台指南配置反向代理，再用 remote-on 明确开启。关闭后所有手机都需要重新配对。</p>
      </>}
    </Card>
    {item.enabled&&<Card title="设备列表">{item.devices.length?item.devices.map(device=>
      <LinkRow key={device.id} icon={Smartphone} title={(device.name||'待确认')+' · '+device.id.slice(-8).toUpperCase()}
        desc={device.pending?'请与手机上的编号核对':Object.entries(device.grants).map(([id,grants])=>title(id)+'　'+grants.map(g=>accessLabels[g]).join('、')).join(' / ')}
        extra={<div className="btn-row">
          {device.pending&&<button className="primary" onClick={()=>select(device)}>确认</button>}
          <button disabled={busy} className="danger" onClick={()=>revoke(device.id)}>{device.pending?'拒绝':'撤销'}</button></div>}/>):<p>还没有配对的手机。</p>}</Card>}
    {card&&<Modal title="用手机扫码" close={()=>revoke(card.id)}>
      <div className="stack center"><QR matrix={card.matrix}/><p>二维码 2 分钟内有效，请勿转发。扫码后在这里核对设备编号。</p></div>
    </Modal>}
    {review&&<Approve device={review} close={()=>select(undefined)} reload={reload}/>}
  </>;
}

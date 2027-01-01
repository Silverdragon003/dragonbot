// Data-only local imports. Names received from a browser are keys in a
// bounded in-memory map. They are never resolved against the file system.
import {createHash} from 'node:crypto';
const MiB=1024*1024;
export const maxBundle=128*MiB;
export const digest=b=>createHash('sha256').update(b).digest('hex');
function requireData(ok,message='模型文件格式不正确'){if(!ok)throw Error(message);}
const record=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
export const title=(s,fallback='新形象')=>typeof s==='string'&&s.trim()?Array.from(s.trim().replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'')).slice(0,54).join('')||fallback:fallback;
export function resourceName(raw){
  requireData(typeof raw==='string'&&raw.length<450,'模型路径无效');
  const name=raw.replaceAll('\\','/').replace(/^(\.\/)+/,'').normalize('NFC');
  requireData(name.split('/').every(k=>k&&k!=='.'&&k!=='..'&&!/[:?#%\u0000-\u001f]/.test(k)),'只能使用模型文件夹内的相对路径');
  return name;
}
function json(b,limit=4*MiB){
  requireData(b?.length&&b.length<=limit,'模型说明文件缺失或过大');
  try{
    const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b),
      (k,v)=>['__proto__','prototype','constructor'].includes(k)?undefined:v);
    if(record(data))return data;
  }catch{}
  throw Error('模型的 JSON 文件无法读取');
}
export function openBundle(bytes){
  requireData(bytes.length>=8&&bytes.length<=maxBundle,'模型包需小于 128 MB');
  const n=bytes.readUInt32LE();
  requireData(n>0&&n<256*1024&&n+4<=bytes.length);
  const {entry,files}=json(bytes.subarray(4,4+n));
  requireData(Array.isArray(files)&&files.length<=512);
  let offset=4+n;
  const entries=new Map();
  for(const file of files){
    requireData(Array.isArray(file)&&file.length===2);
    const [path,size]=file,k=resourceName(path);
    requireData(!entries.has(k)&&Number.isSafeInteger(size)&&size>0&&size<=48*MiB&&offset+size<=bytes.length,'重复、截断或过大的模型文件');
    entries.set(k,bytes.subarray(offset,offset+size));offset+=size;
  }
  requireData(offset===bytes.length);
  return packFiles(resourceName(entry),entries);
}
function assemble(header,chunks){
  const body=Buffer.from(JSON.stringify(header)),prefix=Buffer.alloc(4);
  requireData(body.length<=4*MiB,'模型说明超过 4 MB');
  prefix.writeUInt32LE(body.length);
  const size=chunks.reduce((n,b)=>n+b.length,4+body.length);
  requireData(size<=maxBundle,'模型包超过 128 MB');
  return Buffer.concat([prefix,body,...chunks],size);
}
const goodId=s=>typeof s==='string'&&/^[\p{L}\p{N}_. -]{1,128}$/u.test(s)&&!Object.hasOwn(Object.prototype,s);
function expressions(list,read){
  requireData(Array.isArray(list)&&list.length<=128,'最多支持 128 个表情');
  return list.map((item,i)=>{
    const raw=read(item);
    requireData(Array.isArray(raw)&&raw.length<=1024,'表情数据无效');
    const params=raw.filter(p=>goodId(p?.Id)&&Number.isFinite(p.Value)&&Math.abs(p.Value)<=10000)
      .map(p=>({id:p.Id,value:p.Value,blend:['Add','Multiply','Overwrite'].includes(p.Blend)?p.Blend:'Add'}));
    return {name:title(item.Name||item.nameZh||item.name,'表情 '+(i+1)),params};
  });
}
// A motion is optional. Let the model load without a damaged track. Validate
// each command's width before the SDK walks the flat list of keyframes.
function playableMotion(data){
  const m=data.Meta;
  if(!Array.isArray(data.Curves)||!Number.isFinite(m?.Duration)||m.Duration<=0||m.Duration>300||
    !['CurveCount','TotalPointCount','TotalSegmentCount'].every(k=>Number.isInteger(m[k])&&m[k]>=0&&m[k]<=150000)||
    data.Curves.length!==m.CurveCount||m.CurveCount>2048)return false;
  let points=0,segments=0;
  for(const curve of data.Curves){
    const values=curve?.Segments;
    if(!Array.isArray(values)||values.length<5||!values.every(Number.isFinite))return false;
    points++;
    for(let at=2;at<values.length;){
      const kind=values[at];
      if(![0,1,2,3].includes(kind))return false;
      at+=kind===1?7:3;
      if(at>values.length)return false;
      points+=kind===1?3:1;
      segments++;
    }
  }
  return m.TotalPointCount===points&&m.TotalSegmentCount===segments;
}
export function packFiles(entry,files){
  let pixels=0;
  const get=path=>{
    const k=resourceName(path),b=files.get(k);
    requireData(Buffer.isBuffer(b)&&b.length>0,'找不到模型文件 '+title(k));
    return b;
  };
  const image=path=>{
    const png=get(path);
    requireData(png.length>=45&&png.subarray(0,16).toString('hex')==='89504e470d0a1a0a0000000d49484452'&&
      png.subarray(-8).toString('hex')==='49454e44ae426082','请使用完整的 PNG 贴图');
    const w=png.readUInt32BE(16),h=png.readUInt32BE(20);
    pixels+=w*h;
    requireData(w&&h&&w<=8192&&h<=8192&&pixels<=100*1024*1024,'贴图分辨率过大');
    return png;
  };
  const descriptor=json(get(entry)),chunks=[];
  let bytes,kind,label,expressionsList=[],motions=[];
  if(entry==='pack.json'||entry==='rig.json'){
    kind='langcore';
    const pack=entry==='pack.json'?descriptor:{};
    const rig=entry==='pack.json'?json(get(pack.rig||'rig.json')):descriptor;
    requireData([1,2].includes(rig.schema)&&Array.isArray(rig.parts)&&rig.parts.length>0&&rig.parts.length<=200,'需要包含 1 至 200 个图层的 LangCore 角色');
    const sizes=Object.create(null),ids=new Set();
    for(const p of rig.parts){
      requireData(record(p)&&goodId(p.id)&&!ids.has(p.id),'重复或无效的图层名称');ids.add(p.id);
      p.src=resourceName(p.src);
      requireData(/\.png$/i.test(p.src),'LangCore 图层需为 PNG');
      requireData(['meshRows','meshCols'].every(k=>p[k]===undefined||Number.isInteger(p[k])&&p[k]>=1&&p[k]<=512));
      if(!Object.hasOwn(sizes,p.src)){
        const png=image(p.src);sizes[p.src]=png.length;chunks.push(png);
      }
    }
    expressionsList=expressions(pack.expressions??[],e=>Object.entries(e.params??{}).map(([Id,Value])=>({Id,Value,Blend:'Overwrite'})));
    label=title(pack.i18n?.['zh-CN']?.name||pack.nameZh||pack.name||rig.modelName||pack.id);
    bytes=assemble({rig,render:pack.render??{},sizes,expressions:expressionsList},chunks);
  }else{
    requireData(/\.model3\.json$/i.test(entry)&&descriptor.Version===3&&record(descriptor.FileReferences),'请选择 Cubism 的 .model3.json 或 LangCore 的 pack.json');
    kind='cubism';label=title(entry.replace(/\.model3\.json$/i,''));
    const refs=descriptor.FileReferences,moc=get(refs.Moc);
    requireData(moc.length>=64&&moc.length<=32*MiB&&moc.subarray(0,4).toString()==='MOC3','缺失或无效的 .moc3 模型');
    requireData(Array.isArray(refs.Textures)&&refs.Textures.length&&refs.Textures.length<=32,'需要 1 至 32 张 Cubism 贴图');
    const put=b=>{chunks.push(b);return b.length;};
    const model=put(moc),textures=refs.Textures.map(x=>put(image(x)));
    const physics=refs.Physics?json(get(refs.Physics)):null,pose=refs.Pose?json(get(refs.Pose)):null;
    if(physics){
      const {Meta:m,PhysicsSettings:s}=physics;
      requireData(Array.isArray(s)&&s.length<=512&&m?.PhysicsSettingCount===s.length&&
        [['Input','TotalInputCount'],['Output','TotalOutputCount'],['Vertices','VertexCount']].every(([key,n])=>
          Number.isSafeInteger(m[n])&&m[n]>=0&&m[n]<=32768&&s.every(set=>Array.isArray(set[key]))&&
          s.reduce((count,set)=>count+set[key].length,0)===m[n]),'物理文件与模型不匹配');
    }
    if(pose)requireData(Array.isArray(pose.Groups)&&pose.Groups.length<=512,'姿势文件格式不正确');
    expressionsList=expressions(refs.Expressions??[],e=>json(get(e.File),MiB).Parameters);
    const groups={};
    for(const g of Array.isArray(descriptor.Groups)?descriptor.Groups:[]){
      if(g?.Target==='Parameter'&&['LipSync','EyeBlink'].includes(g.Name)&&Array.isArray(g.Ids))groups[g.Name]=g.Ids.filter(goodId).slice(0,16);
    }
    if(record(refs.Motions))for(const [group,list] of Object.entries(refs.Motions)){
      if(!Array.isArray(list))continue;
      for(const item of list){
        if(motions.length>=128)break;
        const path=resourceName(item.File);
        if(!files.has(path))continue;
        let data;
        try{data=json(get(path),4*MiB);}catch{continue;}
        if(!playableMotion(data))continue;
        const m=data.Meta;
        // No sound, events, callbacks or script references from the model.
        data.UserData=[];m.UserDataCount=0;m.TotalUserDataSize=0;m.Loop=false;
        const size=put(Buffer.from(JSON.stringify(data)));
        motions.push({name:title((group?group+' · ':'')+path.split('/').at(-1).replace(/\.motion3\.json$/i,'')),size});
      }
    }
    const names={};
    if(refs.DisplayInfo&&files.has(resourceName(refs.DisplayInfo))){
      const items=json(get(refs.DisplayInfo)).Parameters;
      if(Array.isArray(items))for(const p of items.slice(0,2000))if(goodId(p?.Id)&&typeof p.Name==='string')names[p.Id]=title(p.Name,p.Id);
    }
    bytes=assemble({model,textures,physics,pose,groups,expressions:expressionsList,motions,names},chunks);
  }
  return {id:digest(bytes),kind,label,bytes};
}

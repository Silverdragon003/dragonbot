// Only public project metadata is requested. No app settings, account
// tokens, SSH helpers or companion identifiers are used for version checks.
export const repository='Silverdragon003/dragonbot';
export const development='dev/3.0';
const api='https://api.github.com/repos/'+repository;
const stable=/^3\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
export const commit=/^[0-9a-f]{40}$/;

export function channel(version){
  if(typeof version==='string'&&stable.test(version))return 'release';
  if(typeof version==='string'&&/^3\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})-dev(?:\.\d+)?$/.test(version))return 'dev';
  throw Error('无法识别当前 3.x 版本，未切换更新渠道。');
}
export function newer(current,next){
  if(!stable.test(current)||!stable.test(next))throw Error('需要 3.x 正式版本号。');
  const a=current.split('.').map(Number),b=next.split('.').map(Number);
  return b[1]>a[1]||b[1]===a[1]&&b[2]>a[2];
}

async function read(response,limit){
  if(Number(response.headers.get('content-length'))>limit){
    await response.body?.cancel();
    throw Error('GitHub 返回的文件过大。');
  }
  const chunks=[];
  let count=0;
  for await(const chunk of response.body){
    count+=chunk.length;
    if(count>limit)throw Error('GitHub 返回的文件过大。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,count);
}

export function github(request=fetch){
  async function get(path,zip=false){
    let url=new URL(api+path);
    const signal=AbortSignal.timeout(zip?120000:15000);
    for(let hop=0;hop<4;hop++){
      if(url.protocol!=='https:'||url.username||url.password||url.port||
        !(url.hostname==='api.github.com'||zip&&url.hostname==='codeload.github.com'))throw Error('GitHub 下载地址异常。');
      let response;
      try{
        response=await request(url,{redirect:'manual',signal,headers:{
          'User-Agent':'DragonBot-3-updater',Accept:'application/vnd.github+json'
        }});
      }catch{throw Error('无法连接 GitHub，请检查网络。');}
      if(response.status===200){
        const bytes=await read(response,(zip?32:4)*1024*1024);
        if(zip)return bytes;
        try{return JSON.parse(bytes);}catch{throw Error('GitHub 返回的版本信息无效。');}
      }
      await response.body?.cancel();
      if([301,302,303,307,308].includes(response.status)&&response.headers.get('location')){
        url=new URL(response.headers.get('location'),url);continue;
      }
      if(response.status===429||response.headers.get('x-ratelimit-remaining')==='0')
        throw Object.assign(Error('GitHub 已限流，请稍后重试。'),{code:'rateLimit'});
      throw Error('无法从 GitHub 获取更新，HTTP '+response.status+'。');
    }
    throw Error('GitHub 重定向次数过多。');
  }
  async function ref(name){
    let item=(await get('/git/ref/'+name)).object;
    if(item?.type==='tag'&&commit.test(item.sha))item=(await get('/git/tags/'+item.sha)).object;
    if(item?.type!=='commit'||!commit.test(item.sha))throw Error('GitHub 提交编号无效。');
    return item.sha;
  }
  return {
    async latest(version){
      if(channel(version)==='dev')return {sha:await ref('heads/'+development),ref:'refs/heads/'+development};
      const release=await get('/releases/latest'),tag=release.tag_name;
      // While 2.x is still the published version, never offer a downgrade.
      if(release.draft||release.prerelease||typeof tag!=='string'||!tag.startsWith('v3.'))return null;
      const next=tag.slice(1);
      if(!newer(version,next))return null;
      return {version:next,sha:await ref('tags/'+tag),ref:'refs/tags/'+tag};
    },
    async tree(sha){
      if(!commit.test(sha))throw Error('提交编号无效。');
      const result=await get('/git/trees/'+sha+'?recursive=1');
      if(result.truncated!==false||!Array.isArray(result.tree))throw Error('GitHub 文件清单不完整。');
      return result.tree;
    },
    source(sha){
      if(!commit.test(sha))throw Error('提交编号无效。');
      return get('/zipball/'+sha,true);
    }
  };
}

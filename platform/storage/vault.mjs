import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {readFileSync,writeFileSync,renameSync,unlinkSync,existsSync} from 'node:fs';
import {join} from 'node:path';

// The WPF process unwraps this installation's random key with Windows DPAPI.
// Existing QQ accounts keep exactly the same filenames and authenticated identity.
const vaultId=(app,owner)=>createHash('sha256').update(JSON.stringify(['v2',String(app),String(owner)])).digest();
const vaultPath=(folder,id)=>join(folder,'memory-'+id.toString('hex')+'.enc');
export function openVault(folder, key, app, owner) {
  if (!app || !owner || key.length !== 32) throw new Error('vault identity');
  const id=vaultId(app,owner);
  return openPrivateJson(vaultPath(folder,id),key,id,data=>data?.version===2&&Array.isArray(data.notes));
}

// A profile started without QQ owns a private, non-QQ storage namespace.
// Its first verified QQ pair can use that same namespace. A different pair
// must never inherit it, even if the original login file is later replaced.
export function companionScope(folder,key,profile,app,owner){
  if(!profile||!!app!==!!owner)throw Error('incomplete identity');
  const local={app:'local:'+profile,owner:profile};
  const id=createHash('sha256').update(JSON.stringify(['companion-link-v1',profile])).digest();
  const link=openPrivateJson(join(folder,'companion-link.enc'),key,id,
    data=>data?.version===1&&typeof data.pair==='string'&&/^(?:legacy|[0-9a-f]{64})?$/.test(data.pair));
  const saved=link.load();
  if(!app){
    if(!saved)link.save({version:1,pair:''});
    return local;
  }
  if(!saved)return {app,owner};
  const identity=vaultId(app,owner);
  const pair=identity.toString('hex');
  if(!saved.pair){
    // A returning account may already have a vault (e.g. a restored login).
    // Keep both histories intact and don't offer the local one to the next QQ.
    const legacy=existsSync(vaultPath(folder,identity));
    link.save({version:1,pair:legacy?'legacy':pair});
    return legacy?{app,owner}:local;
  }
  return saved.pair===pair?local:{app,owner};
}

// Private application settings can use the same DPAPI-wrapped installation
// key with their own file, authenticated identity and schema, outside chat.
export function openPrivateJson(file,key,id,valid) {
  if(key.length!==32||!id?.length)throw new Error('vault identity');
  return {
    load(){
      let bytes;
      try {bytes=readFileSync(file);} catch(e){if(e.code==='ENOENT')return null;throw e;}
      const cipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
      cipher.setAAD(id);
      cipher.setAuthTag(bytes.subarray(12,28));
      const raw=Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]);
      try {
        const data=JSON.parse(raw.toString('utf8'));
        if(!valid(data))throw new Error('vault version');
        return data;
      } finally {raw.fill(0);}
    },
    save(data){
      const iv=randomBytes(12);
      const cipher=createCipheriv('aes-256-gcm',key,iv);
      cipher.setAAD(id);
      const ciphertext=Buffer.concat([cipher.update(JSON.stringify(data),'utf8'),cipher.final()]);
      const tmp=file+'.'+randomBytes(8).toString('hex')+'.tmp';
      // Same-volume replacement. No chat content is ever written in plaintext.
      try {
        writeFileSync(tmp,Buffer.concat([iv,cipher.getAuthTag(),ciphertext]),{flag:'wx',flush:true,mode:0o600});
        renameSync(tmp,file);
      } catch(e){try{unlinkSync(tmp);}catch{}throw e;}
    }
  };
}

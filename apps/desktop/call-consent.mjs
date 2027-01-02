import {lstatSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

function permissionFile(userData,name,marker){
  const path=join(userData,name);
  function remembered(){
    try{
      const info=lstatSync(path);
      return info.isFile()&&info.nlink===1&&info.size===marker.length&&readFileSync(path,'utf8')===marker;
    }catch{return false;}
  }
  function remember(){
    if(remembered())return;
    writeFileSync(path,marker,{flag:'wx',mode:0o600,flush:true});
  }
  function forget(){
    if(remembered())unlinkSync(path);
  }
  return {remembered,remember,forget};
}

// The two call surfaces share one preference per device for this desktop
// profile. Keep the existing microphone file. Only the native dialog can
// create an approval, and nothing here grants OS access or starts a device.
export function callMediaConsent(userData,{warn=()=>{},changed=()=>{}}={}){
  const shared={
    microphone:permissionFile(userData,'call-microphone-v1','allow-ordinary-call-microphone\n'),
    camera:permissionFile(userData,'call-camera-v1','allow-desktop-and-pet-camera\n')
  };
  function file(kind){
    if(kind!=='microphone'&&kind!=='camera')throw Error('Unknown call device');
    return shared[kind];
  }
  function remember(kind){
    const target=file(kind);
    try{target.remember();}catch{warn(kind);return;}
    changed();
  }
  function forget(kind){
    file(kind).forget();
    changed();
  }
  return {remembered:kind=>file(kind).remembered(),remember,forget};
}

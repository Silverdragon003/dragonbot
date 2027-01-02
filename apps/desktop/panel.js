'use strict';
const {contextBridge,ipcRenderer}=require('electron');
const invoke=(action,id,revision,patch)=>ipcRenderer.invoke('dragon:panel',{action,id,revision,patch});
if(process.isMainFrame)contextBridge.exposeInMainWorld('dragonDesktop',{
  read:id=>invoke('read',id),
  save:(id,revision,patch)=>invoke('save',id,revision,patch),
  call:(id,revision)=>invoke('call',id,revision),
  unlock:id=>invoke('unlock',id),
  greet:id=>invoke('greet',id),
  reset:(id,revision)=>invoke('reset',id,revision),
  login:()=>invoke('login'),
  installation:()=>invoke('installation'),
  checkUpdate:()=>invoke('check-update'),
  locateUpdate:()=>invoke('locate-update'),
  createShortcut:()=>invoke('desktop-shortcut'),
  callMicrophone:()=>invoke('call-permission','microphone'),
  forgetCallMicrophone:()=>invoke('forget-call-permission','microphone'),
  callCamera:()=>invoke('call-permission','camera'),
  forgetCallCamera:()=>invoke('forget-call-permission','camera'),
  startup:on=>invoke('startup',undefined,undefined,on),
  quit:()=>invoke('quit')
});

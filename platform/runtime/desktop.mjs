import {windows} from '../windows/desktop.mjs';
import {macos} from '../macos/desktop.mjs';
import {linux} from '../linux/desktop.mjs';

const other=Object.freeze({...linux,system:'other',dataHome:(_env,fallback)=>fallback});
const platforms=new Map([windows,macos,linux].map(item=>[item.system,item]));
export const desktopPolicy=(platform=process.platform)=>platforms.get(platform)??other;
export const canRegisterLogin=(kind,platform)=>['separate','standard','portable'].includes(kind)&&desktopPolicy(platform).supportsLogin;

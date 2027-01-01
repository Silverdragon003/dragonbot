import {posix} from 'node:path';

// Electron resolves XDG_CONFIG_HOME or ~/.config. A relative XDG path is
// not an alternate profile and must never be resolved against the cwd.
export const linux=Object.freeze({
  system:'linux',status:'unverified',supportsLogin:false,
  traySize:24,showOnTrayClick:true,applicationMenu:false,
  dataHome:(env,fallback)=>posix.isAbsolute(env.XDG_CONFIG_HOME??'')?env.XDG_CONFIG_HOME:fallback,
  profileKey:path=>path
});

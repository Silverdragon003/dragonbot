// Keep the existing per-user location and login opt-in on Windows.
export const windows=Object.freeze({
  system:'win32',status:'preview',supportsLogin:true,
  traySize:24,showOnTrayClick:true,applicationMenu:false,
  dataHome:(env,fallback)=>env.LOCALAPPDATA||fallback,
  profileKey:path=>path.toLowerCase()
});

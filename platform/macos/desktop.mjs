// Electron supplies the user's Application Support folder. Native menu
// roles preserve copy/paste and Cmd+Q even with an isolated renderer.
export const macos=Object.freeze({
  system:'darwin',status:'unverified',supportsLogin:false,
  traySize:20,showOnTrayClick:false,applicationMenu:true,
  dataHome:(_env,fallback)=>fallback,
  profileKey:path=>path
});

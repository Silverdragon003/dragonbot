// Compatibility entry for the Windows 2.x panel.
import {main} from '../providers/asr/desktop-wake.mjs';
main().catch(()=>{process.exitCode=1;});

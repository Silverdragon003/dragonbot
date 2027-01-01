// This process belongs to the panel, not to the first companion that speaks.
// It reads the shared voice catalog and never opens an account or chat vault.
import {createInterface} from 'node:readline';
import {dataRoot} from '../../platform/paths.mjs';
import {openReferenceLibrary} from '../../providers/tts/voice-import.mjs';
import {installReferenceLibrary,voicePaths} from '../../providers/tts/voice-paths.mjs';
import {createSpeechPool} from '../../providers/tts/speech-pool.mjs';
import {speechServer} from '../../providers/tts/speech-ipc.mjs';

const input=createInterface({input:process.stdin,terminal:false});
let host;
input.once('line',secret=>{
  installReferenceLibrary(openReferenceLibrary(dataRoot(),new Map(),voicePaths));
  host=speechServer(secret,createSpeechPool());
  host.listen().on('error',()=>process.exit(1));
});
input.once('close',()=>host?.close());

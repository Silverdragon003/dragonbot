import {copyFileSync,mkdirSync} from 'node:fs';
import {dirname,join} from 'node:path';

// Optional end-to-end check for maintainers. Point each variable at a clean
// temporary export, never at a running installation. No Git, 2.x checkout or
// network is required by the regular release/CI tests. Only copy fixed source
// paths and mutate our own fixtures, never the supplied export or its local/.
const sources=['package.json','启动 DragonBot.cmd','desktop/panel.ps1','desktop/companions.ps1',
  'src/bridge.mjs','src/chat/dialogue.mjs','src/companion.mjs','src/calls/phone-tunnel.mjs',
  'src/subscription/options.mjs',...['call-review','context','guards','vault','memory','follow-ups','recall']
    .map(name=>'src/memory/'+name+'.mjs')];
export const exported=process.platform==='win32'&&process.env.DRAGONBOT_TEST_LEGACY_APP;
export function stage(ctx){
  for(const name of sources){
    const file=join(ctx.app,name);
    mkdirSync(dirname(file),{recursive:true});
    copyFileSync(join(exported,name),file);
  }
  return ctx;
}

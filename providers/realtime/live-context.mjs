import {liveInput as turns,estimatedInput as estimate} from '../../core/sessions/live-context.mjs';
export * from '../../core/sessions/live-context.mjs';

// Adapt session history to the realtime provider's message envelope.
const message=(role,text)=>({type:'message',role,content:[{type:role==='assistant'?'output_text':'input_text',text}]});
export const estimatedInput=input=>estimate(input.map(item=>item.content[0]));
export const liveInput=(...args)=>turns(...args).map(({role,text})=>message(role,text));

export * from '../../core/sessions/caption-context.mjs';

// Mark the end of the last *completed* turn of the frozen prefix. Joining
// the two text blocks always gives the same JSON as a non-cached request.
export function captionContent(context,target,prefixTurns){
  if(!context)return target;
  const text=JSON.stringify({...context,target});
  if(!Number.isSafeInteger(prefixTurns)||prefixTurns<=0||prefixTurns>context.recent.length)return text;
  const stable=JSON.stringify({recent:context.recent.slice(0,prefixTurns)}).slice(0,-2);
  return [{type:'input_text',text:stable,prompt_cache_breakpoint:{mode:'explicit'}},
    {type:'input_text',text:text.slice(stable.length)}];
}

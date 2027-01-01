// Pure request helpers shared by chat and optional model adapters.
export const obj=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
export const str=Object.freeze({type:'string'}),int=Object.freeze({type:'integer'});

export function usageOf(result){
  const u=result.usage??{},details=u.input_tokens_details??{};
  const val=n=>Number.isSafeInteger(n)&&n>=0?n:0;
  return {input:val(u.input_tokens),cached:val(details.cached_tokens),written:val(details.cache_write_tokens)};
}
export function metering(result){
  return {usage:usageOf(result),tokens:Number(result.usage?.total_tokens)||0};
}

export function scrub(value){
  return value.replace(/https?:\/\/[^\s]+/gi,'[网页]')
    .replace(/[^\s@]+@[\p{L}\p{N}.-]+\.[\p{L}\p{N}]+/gu,'[邮箱]')
    .replace(/(?:\d[ .-]?){11,}/g,'[号码]');
}

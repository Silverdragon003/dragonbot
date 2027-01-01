import {request} from '../../providers/llm/provider.mjs';
import {usageOf} from '../../providers/llm/model-utils.mjs';
import {webPayload,readWebResult} from './web.mjs';

export async function searchWeb(key,query,time,style){
  const result=await request(key,webPayload(query,time,style));
  return {...readWebResult(result),usage:usageOf(result)};
}

import {createDiscoveryHost as register} from '../../core/events/discovery.mjs';
import {webMode,searchEngine} from '../../plugins/search/web.mjs';

export const createDiscoveryHost=options=>register({...options,
  preferences:data=>({webMode:webMode(data),searchEngine:searchEngine(data)})});

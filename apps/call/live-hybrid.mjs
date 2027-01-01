import {webcrypto,randomBytes} from 'node:crypto';
import {maxPcm} from '../../providers/asr/local-asr.mjs';
import {networkFailure} from '../../providers/subscription/network.mjs';
import {measureVoiceRequests} from '../../providers/llm/provider.mjs';
import {audio} from '../../providers/tts/voice-contract.mjs';
import {conversation as session,streamPcm as stream} from '../../core/sessions/live-hybrid.mjs';
export {speechIssue,voiceFeed,mandarinLine,phraseBoundary} from '../../core/sessions/live-hybrid.mjs';

export const streamPcm=(voice,request,header,update)=>stream(voice,request,header,update,audio.renderSpeech);

export function conversation({delegate,...options}){
  return session({...options,delegate(payload){
    if(!Object.hasOwn(payload,'viewDescription'))return delegate(payload);
    const {viewDescription:subscriptionView,...rest}=payload;
    return delegate({...rest,subscriptionView});
  }},{audio,replyIssue,measure:measureVoiceRequests});
}

function replyIssue(error){
  if(error?.code==='call_format'||error?.subscription==='format')return 'reply-format';
  if(['login','quota','model','timeout','connection','missing','unsupported','context'].includes(error?.subscription))
    return 'subscription-'+error.subscription;
  const issue=networkFailure(error)||(error?.http>=500?'service':
    ({400:'request',401:'access',402:'balance',403:'access',404:'model',422:'request',429:error?.quota?'balance':'rate'})[error?.http]);
  return issue?'api-'+issue:'thinking';
}

const {subtle}=webcrypto;
const enc=new TextEncoder();
const curve={name:'ECDH',namedCurve:'P-256'};
const algorithm={name:'AES-GCM',length:256};
const sightImageBytes=1024*1024;
// Base64 includes the AES-GCM authentication tag but not the JSON envelope.
export const sightPacketChars=4*Math.ceil((sightImageBytes+16)/3);
// Fresh WebCrypto keys per call. The tunnel relays encrypted captions, local
// voice and the occasional requested still. The optional offline recognizer
// receives separately authenticated microphone segments over this channel.
export async function exchange(peer){
  if(typeof peer!=='string'||!/^[a-zA-Z0-9+/]{87}=$/.test(peer))throw new Error('invalid public key');
  const theirs=await subtle.importKey('raw',Buffer.from(peer,'base64'),curve,false,[]);
  const ours=await subtle.generateKey(curve,false,['deriveKey']);
  const aes=await subtle.deriveKey({name:'ECDH',public:theirs},ours.privateKey,algorithm,false,['encrypt','decrypt']);
  const publicKey=Buffer.from(await subtle.exportKey('raw',ours.publicKey)).toString('base64');
  return {publicKey,
    async seal(payload,tag){
      const iv=randomBytes(12);
      const box=await subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(tag)},aes,enc.encode(JSON.stringify(payload)));
      return {iv:iv.toString('base64'),box:Buffer.from(box).toString('base64')};
    },
    async openAudio(packet,tag){
      if(typeof packet?.iv!=='string'||packet.iv.length!==16||typeof packet.box!=='string'||
         packet.box.length>4*Math.ceil((maxPcm+16)/3))return null;
      const iv=Buffer.from(packet.iv,'base64');
      if(iv.length!==12)return null;
      const pcm=Buffer.from(await subtle.decrypt({name:'AES-GCM',iv,additionalData:enc.encode(tag)},aes,Buffer.from(packet.box,'base64')));
      return pcm.length>=3200&&pcm.length<=maxPcm&&pcm.length%2===0?pcm:null;
    },
    async openImage(packet,tag){
      const sampled=tag.startsWith('sight:');
      if(typeof packet?.iv!=='string'||packet.iv.length!==16||typeof packet.box!=='string'||
         packet.box.length>(sampled?sightPacketChars:220000))return null;
      const iv=Buffer.from(packet.iv,'base64');
      if(iv.length!==12)return null;
      const buf=Buffer.from(await subtle.decrypt({name:'AES-GCM',iv,additionalData:enc.encode(tag)},aes,Buffer.from(packet.box,'base64')));
      if(buf.length<128||buf.length>(sampled?sightImageBytes:160000)||buf[0]!==255||buf[1]!==216||
         buf[2]!==255||buf.at(-2)!==255||buf.at(-1)!==217)return null;
      return buf.toString('base64');
    }
  };
}

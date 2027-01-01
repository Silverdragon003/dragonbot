export const validApp=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(id);
export const validOwner=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,256}$/.test(id);
const validMessage=id=>typeof id==='string'&&!!id&&!/[\s\x00-\x1f\x7f]/u.test(id);
export const validLogin=item=>validApp(item?.appId)&&typeof item.appSecret==='string'&&
  /^[\x21-\x7e]{1,4096}$/.test(item.appSecret)&&(!item.userOpenid||validOwner(item.userOpenid));

// Copy only the current private turn. In particular, quoted msgElements,
// the SDK context (which can send messages), and the raw push stay here.
function attachment(item){
  const value={};
  for(const field of ['url','content_type','filename','voice_wav_url','asr_refer_text'])
    if(typeof item?.[field]==='string')value[field]=item[field];
  if(typeof item?.size==='number'||typeof item?.size==='string')value.size=item.size;
  return Object.freeze(value);
}
function privateAuthor(input,owner){
  const id=input?.author?.id??input?.senderId,target=input?.replyTarget;
  if(!validOwner(id)||owner&&owner!==id||input.senderId!=null&&input.senderId!==id||
     input.kind!=='c2c'||input.author?.isBot||input.senderIsBot||
     !validMessage(input.messageId)||target?.scope!=='c2c'||target.targetId!==id||target.msgId!==input.messageId||
     input.attachments!=null&&!Array.isArray(input.attachments))return;
  return id;
}
export const quotedMessage=msg=>!!(msg.msgType===103||msg.refMsgIdx||msg.messageReference||msg.message_reference);

export function privateMessage(input,owner){
  const id=privateAuthor(input,owner);
  if(!id)return;
  const quoted=quotedMessage(input);
  const content=typeof input.content==='string'?input.content:'';
  // Both PIN paths accept a typed private message only. No commands from a
  // voice transcript or another person's quoted message during first pairing.
  if(!owner&&(quoted||input.attachments?.length||!/^绑定\d{8}$/.test(content.replace(/\s/g,''))))return;
  return Object.freeze({kind:'c2c',author:Object.freeze({id}),content,messageId:input.messageId,
    replyTarget:Object.freeze({scope:'c2c',targetId:id,msgId:input.messageId}),
    attachments:Object.freeze((input.attachments??[]).map(attachment)),
    ...(quoted?{messageReference:true}:{})});
}

// The gateway owns the original (capability-bearing) reply target. Keep its
// identity across the queue and only consume an ID when there is capacity.
export function createInbox(){
  const seen=new Set();
  return function accept(msg,owner,busy,priority){
    const id=privateAuthor(msg,owner);
    if(!id||seen.has(msg.messageId))return;
    if(!owner&&(quotedMessage(msg)||msg.attachments?.length))return;
    const control=priority(msg);
    if(!control&&busy)return;
    seen.add(msg.messageId);
    if(seen.size>500)seen.delete(seen.values().next().value);
    return {id,control};
  };
}

// The same incoming message anchors all parts. Never turn a failed reply
// into an unanchored proactive push or retry an unconfirmed transport.
export const maxParts=3;
export async function sendQQ(bot,target,content,sequence){
  if(target.msgId){
    if(!Number.isInteger(sequence)||sequence<1||sequence>maxParts)throw new Error('invalid sequence');
    const receipt=await bot.send({target,msgType:0,content,extra:{msg_seq:sequence}});
    if(!validMessage(receipt?.id))throw new Error('unconfirmed reply');
    return receipt;
  }
  if(sequence!==undefined)throw new Error('reply without anchor');
  const receipt=await bot.sendText(target,content);
  if(!validMessage(receipt?.id))throw new Error('unconfirmed push');
  return receipt;
}

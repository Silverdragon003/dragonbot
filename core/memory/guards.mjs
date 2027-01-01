export const looksSecret=s=>/\/(?:#|%23)[a-f0-9]{48}|\beyJ[a-z0-9+/]{100,}={0,2}|\bsk-[A-Za-z0-9_-]{20,}|(?:SESSDATA|DedeUserID(?:__ckMd5)?|bili_jct|qrcode_key|refresh[_-]?token|cookie)\s*(?::|：|=|是|%3[dD])\s*\S{3,}|(?:api[_ -]?key|access[_ -]?token|密码|验证码|私钥|口令|密钥)\s*[:：=是]?\s*\S{4,}/i.test(s);
export const sensitive=s=>looksSecret(s)||/(?:\d[\s.-]?){7,}|[^\s@]@[^\s@]+\.\S+|身份证|病历|病史|银行卡|住址|家庭地址|护照|确诊|性取向|政治立场|宗教信仰|https?:\/\//i.test(s);
export const compact=s=>String(s??'').replace(/\s+/g,' ').trim();
export const overNoteLimit=s=>Array.from(s).length>80;
export const valid=s=>s.length>=2&&!overNoteLimit(s)&&!sensitive(s);

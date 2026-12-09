'use strict';
const { createHmac,timingSafeEqual } = require('node:crypto');
const { US_PHONE } = require('./bdo-us-area-codes');
const PATH='/internal/bdo/voice-transfer';
const TOKEN=/^[0-9a-f]{64}$/;
const REV=/^[0-9a-f]{32}$/;

function normalizeUsPhone(raw) {
  if (typeof raw !== 'string' || raw.length > 32) return null;
  const m=/^(?:\+?1[ .-]?)?(?:\(([2-9][0-9]{2})\)|([2-9][0-9]{2}))[ .-]?([2-9][0-9]{2})[ .-]?([0-9]{4})$/.exec(raw.trim());
  if (!m || !US_PHONE.test((m[1]||m[2])+m[3]+m[4]) || /11$/.test(m[3])) return null;
  return '+1'+(m[1]||m[2])+m[3]+m[4];
}
function respond(res,status,body) {
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store',
    'x-content-type-options':'nosniff','referrer-policy':'no-referrer'});
  return res.end(JSON.stringify(body));
}
function error(res,status,error) { return respond(res,status,{error}); }
function createBdoVoiceTransferSettings({enabled,tenants,authToken}={}) {
  if (enabled!==true || typeof authToken!=='string' || !TOKEN.test(authToken) || typeof tenants?.get!=='function' ||
      typeof tenants.saveAtomic!=='function' || typeof tenants.forNumber!=='function') return null;
  const key=Buffer.from(authToken,'hex');
  const read=tenant=>{
    const current=typeof tenant.transfer_target==='string' ? tenant.transfer_target : '';
    return { phone:current.startsWith('tel:') ? normalizeUsPhone(current.slice(4)) : null,
      revision:createHmac('sha256',key).update('bdo:voice-transfer:v1\0'+current).digest('hex').slice(0,32) };
  };
  return async (req,res)=>{
    if (req.url!==PATH) return error(res,404,'not_found');
    const match=typeof req.headers.authorization==='string' && /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization);
    if (!match || !timingSafeEqual(key,Buffer.from(match[1],'hex'))) return error(res,404,'not_found');
    if (req.headers.origin || req.headers['sec-fetch-mode']) return error(res,403,'forbidden');
    if (req.method==='GET') {
      const t=tenants.get('bestdealon');
      return t?.id==='bestdealon' ? respond(res,200,read(t)) : error(res,404,'not_found');
    }
    if (req.method!=='POST') return error(res,405,'method_not_allowed');
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||'')) return error(res,415,'invalid_request');
    let command;
    try {
      let count=0; const chunks=[];
      for await (const chunk of req.iterator({destroyOnReturn:false})) {
        count+=chunk.length;
        if (count>512) { req.resume(); return error(res,413,'invalid_request'); }
        chunks.push(chunk);
      }
      command=JSON.parse(Buffer.concat(chunks,count).toString('utf8'));
    } catch { return error(res,400,'invalid_request'); }
    if (!command || typeof command!=='object' || Array.isArray(command) || Object.keys(command).length!==2 ||
        typeof command.revision!=='string' || !REV.test(command.revision)) return error(res,400,'invalid_request');
    const phone=normalizeUsPhone(command.phone);
    if (!phone || tenants.forNumber(phone)) return error(res,422,'invalid_number');
    const t=tenants.get('bestdealon');
    if (t?.id!=='bestdealon') return error(res,404,'not_found');
    const before=read(t);
    if (!timingSafeEqual(Buffer.from(before.revision),Buffer.from(command.revision))) return error(res,409,'settings_changed');
    if (before.phone===phone && t.transfer_target==='tel:'+phone) return respond(res,200,before);
    const transfer_target='tel:'+phone;
    // Synchronous compare and save: no intervening yield can stomp another tenant
    // edit in this process. Stable registry identity is shared by both providers.
    try { tenants.saveAtomic({...t,transfer_target}); } catch { return error(res,503,'storage_unavailable'); }
    t.transfer_target=transfer_target;
    return respond(res,200,read(t));
  };
}
module.exports={PATH,createBdoVoiceTransferSettings,normalizeUsPhone};

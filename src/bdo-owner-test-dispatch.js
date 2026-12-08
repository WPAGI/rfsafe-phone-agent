'use strict';

const {createHash}=require('node:crypto');
const {Tools}=require('./tools');
const SMS_RECEIPT=/^(SM|MM)[a-f0-9]{32}$/i;
const EMAIL_RECEIPT=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SMS_STATES=new Set(['accepted','queued','sending','sent','delivered']);
const E164=/^\+[1-9]\d{7,14}$/;
const EMAIL=/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

function createBdoTestDispatch({ tenant, caller, callId, ownerPhone, ownerEmail, deps }) {
  if(tenant?.id!=='bestdealon'||tenant.brand?.site!=='bestdealon.app'||caller!==ownerPhone||
    !E164.test(ownerPhone||'')||!EMAIL.test(ownerEmail||'')||typeof callId!=='string'||!deps) return null;
  const {consent,newsletter,smsFor,emailFor}=deps;
  const canText=(id,to)=>id===tenant.id && to===ownerPhone && consent?.isOptedOut?.(id,to)===false;
  const canEmail=(id,to)=>id===tenant.id && to===ownerEmail &&
    ['none','subscribed'].includes(newsletter?.emailConsentState?.(id,to));
  const idempotencyKey='bdo-voice-owner-email-'+createHash('sha256').update(callId).digest('hex');
  const tools=new Tools(tenant,{
    log:deps.log,sentMessages:deps.sentMessages,emailLogFile:deps.emailLogFile,rateLimit:deps.rateLimit,
    ownerAdminTest:true,newsletter:null,
    // An owner approval authorizes this exact call/recipient only; do not grant durable SMS consent.
    consent:{canText,isOptedOut:(id,to)=>!canText(id,to)},
    smsFor:t=>({sendSms:async m=>{
      if(t!==tenant||!canText(t.id,m.to)||!tenant.sms_enabled||
        (tenant.approval_mode&&!tenant.instant_link_reply))throw new Error('owner_test_sms_blocked');
      const r=await smsFor(t).sendSms(m);
      if(!SMS_RECEIPT.test(r?.sid||'')||!SMS_STATES.has(r?.status))throw new Error('owner_test_sms_unconfirmed');
      return r;
    }}),
    emailFor:t=>({send:async m=>{
      if(t!==tenant||!tenant.email_enabled||m.confirmedRecipient!==ownerEmail||m.to!==ownerEmail||!canEmail(t.id,m.to))
        return {ok:false,reason:'recipient_not_allowed'};
      const r=await emailFor(t).send({...m,idempotencyKey});
      return r?.ok===true && EMAIL_RECEIPT.test(r.id||'')?r:{ok:false,reason:'provider_unconfirmed'};
    }}),
  });
  const allowed=new Set(['set_text_number','set_email_address','send_link_sms','send_email']);
  return Object.freeze({ctxCall:ctx=>({run:(name,args)=>{
    if(ctx?.closed || ctx?.channel!=='voice' || ctx?.caller!==ownerPhone || ctx?.callId!==callId ||
       ctx?.tenant!==tenant || !allowed.has(name)) return Promise.resolve({ok:false,error:'owner_test_scope_mismatch'});
    return tools.ctxCall(ctx).run(name,args);
  }})});
}
module.exports={createBdoTestDispatch};

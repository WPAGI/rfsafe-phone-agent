'use strict';
const { randomBytes } = require('node:crypto');
const PHONE = /^\+[1-9]\d{7,14}$/;
const SID = /^CA[0-9a-f]{32}$/i;
const AC = /^AC[0-9a-f]{32}$/i;
const CALL_ID = /^[A-Za-z0-9_-]{1,160}$/;
const CALLBACK = /^\/twilio\/voice\/router\?staff=(refer|sip-status|staff-status)&v=([a-f0-9]{48})$/;
const isStaffTransferCallback = value => typeof value==='string' && CALLBACK.test(value);
const TTL = 17 * 60000;
const MAX = 2048;
const pending = () => ({ ok:true, status:200, pending:true });
const failure = reason => ({ ok:false, status:0, reason });
const END = new Set(['busy','no-answer','failed','canceled','completed']);
const stateFor = v => ['ringing','in-progress',...END].includes(v) ? v : null;
function xml(res, status, value = '') {
  res.writeHead(status, {'content-type':'text/xml; charset=utf-8','cache-control':'no-store'});
  return res.end(value);
}
function configuredTarget(tenant, caller) {
  const raw=typeof tenant?.transfer_target==='string' ? tenant.transfer_target : '';
  const target=/^tel:(\+[1-9]\d{7,14})$/.exec(raw)?.[1];
  return target && PHONE.test(caller || '') && target!==caller && !tenant.numbers?.includes(target) ? target : null;
}
function normalizedTarget(raw) {
  if (typeof raw!=='string'||raw.length>32) return null;
  const t=raw.startsWith('<')&&raw.endsWith('>') ? raw.slice(1,-1) : raw;
  return /^(?:tel:)?(\+[1-9]\d{7,14})$/.exec(t)?.[1] || null;
}

// Single-instance, fail-closed gateway. Capability URLs are only issued in signed
// managed inbound OpenAI TwiML; every callback independently needs Twilio auth.
function createStaffTransfer({enabled,tenant,number,accountSid,publicBaseUrl,verify,allowedHours=()=>true,clock=Date.now,log=()=>{}}={}) {
  if(enabled!==true || tenant?.id!=='bestdealon' || tenant?.brand?.site!=='bestdealon.app' ||
     !PHONE.test(number||'') || !tenant.numbers?.includes(number) || typeof verify!=='function' ||
     (accountSid!=null&&!AC.test(accountSid))) return null;
  let base;
  try {
    const u=new URL(publicBaseUrl);
    if(u.protocol!=='https:' || u.username || u.password || u.pathname!=='/' || u.search || u.hash)return null;
    base=u.origin;
  } catch {return null;}
  const refs=new Map(), bySid=new Map(), byMarker=new Map(), byCall=new Map();
  function sweep() {
    const now=clock();
    for(const [k,s] of refs) if(s.expires<=now){refs.delete(k);bySid.delete(s.sid);byMarker.delete(s.marker);if(s.call)byCall.delete(s.call);}
  }
  function trace(event, fields={}) { try { log('bdo.staff_transfer',{event_type:event,...fields}); } catch {} }
  function eligible(state) { return configuredTarget(tenant,state.caller)===state.target && allowedHours(tenant); }
  // Signing rule normalization removes the query when choosing a rule; the
  // full URL including this exact query is still checked by the webhook signer.
  const url=(kind,id)=>base+'/twilio/voice/router?staff='+kind+'&v='+id;
  const webPaths=s=>({refer:url('refer',s.id),sipStatus:url('sip-status',s.id)});
  function issue(params,bound) {
    sweep();
    const target=configuredTarget(tenant,params.From);
    if(!target || !allowedHours(tenant) || bound?.provider!=='openai' || typeof bound.marker!=='string' ||
       !SID.test(params.CallSid||'') || !AC.test(params.AccountSid||'') || (accountSid&&params.AccountSid!==accountSid) || params.To!==number) return null;
    const old=bySid.get(params.CallSid);
    if(old) return old.marker===bound.marker && old.caller===params.From && old.target===target && old.account===params.AccountSid ? webPaths(old):null;
    if(refs.size>=MAX || byMarker.has(bound.marker))return null;
    const state={id:randomBytes(24).toString('hex'),sid:params.CallSid,account:params.AccountSid,caller:params.From,target,
      marker:bound.marker,expires:clock()+TTL,requested:false,dispatched:false,phase:null};
    refs.set(state.id,state);bySid.set(state.sid,state);byMarker.set(state.marker,state);
    return webPaths(state);
  }
  function bind(data,callId,caller) {
    sweep();
    if(!CALL_ID.test(callId||'') || !Array.isArray(data?.sip_headers))return;
    const headers=data.sip_headers.filter(h=>h?.name?.toLowerCase?.()==='x-bdo-route');
    const s=headers.length===1&&byMarker.get(headers[0].value);
    if(s && s.caller===caller && !s.call && !byCall.has(callId)){s.call=callId;byCall.set(callId,s);}
  }
  async function requestRefer(callId,uri,post) {
    sweep();
    const s=byCall.get(callId);
    if(!s || uri!=='tel:'+s.target || !eligible(s)) return failure('staff_transfer_unavailable');
    if(s.requested) {
      if(!s.dispatched && clock()-s.requestedAt>12000)return failure('staff_handoff_unconfirmed');
      if(END.has(s.phase) && s.phase!=='completed') return failure('staff_no_answer');
      return s.phase==='uncertain'||s.phase==='rejected' ? failure('staff_handoff_unconfirmed') : pending();
    }
    s.requested=true;
    s.requestedAt=clock();
    s.phase='requesting';
    let r;
    try {r=await post(callId,uri);} catch {}
    if(!r?.ok) {
      if(!s.dispatched) s.phase=r?.status?'rejected':'uncertain';
      return s.dispatched?pending():failure('staff_handoff_unconfirmed');
    }
    if(s.phase==='requesting')s.phase='relayed';
    return pending();
  }
  async function callback(req,res) {
    const route=CALLBACK.exec(req.url||'');
    if(req.method!=='POST'||!route)return xml(res,404);
    if(!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers['content-type']||''))return xml(res,415);
    const chunks=[];
    let n=0;
    try {
      for await(const c of req.iterator({destroyOnReturn:false})){
        n+=c.length;if(n>8192){req.resume();return xml(res,413);}chunks.push(c);
      }
    } catch {return xml(res,400);}
    const p=Object.create(null);
    for(const [k,v] of new URLSearchParams(Buffer.concat(chunks).toString('utf8'))){
      if(Object.hasOwn(p,k))return xml(res,400);p[k]=v;
    }
    sweep();
    const [,kind,id]=route,s=refs.get(id);
    if(!s || p.AccountSid!==s.account || !SID.test(p.CallSid||'') || !verify(req,p))return xml(res,403);
    if(kind==='sip-status'){
      if(p.ParentCallSid!==s.sid || (s.sipSid&&s.sipSid!==p.CallSid))return xml(res,403);
      s.sipSid=p.CallSid;
      return xml(res,204);
    }
    if(kind==='staff-status'){
      if(!s.dispatched || (p.ParentCallSid!==s.sid && p.ParentCallSid!==s.sipSid) || (s.staffSid&&s.staffSid!==p.CallSid))return xml(res,403);
      const phase=stateFor(p.CallStatus);
      if(!phase)return xml(res,400);
      s.staffSid=p.CallSid;
      if(!END.has(s.phase)){
        s.phase=phase;
        trace('staff_leg_status',{status:phase}); // in-progress may be voicemail; not proof of pickup.
      }
      return xml(res,204);
    }
    if((p.CallSid!==s.sid && p.CallSid!==s.sipSid && p.ParentCallSid!==s.sid) ||
       !s.requested || s.phase==='rejected' || !eligible(s) || normalizedTarget(p.ReferTransferTarget)!==s.target)return xml(res,403);
    // Replayed signed callbacks cannot create another timed/billable dial.
    if(s.dispatched)return xml(res,409);
    s.dispatched=true;
    s.phase='dial_requested';
    trace('dial_requested');
    return xml(res,200,'<?xml version="1.0" encoding="UTF-8"?><Response><Dial answerOnBridge="true" timeout="18"><Number statusCallback="'+
      url('staff-status',s.id).replace('&','&amp;')+'" statusCallbackMethod="POST" statusCallbackEvent="ringing answered completed">'+s.target+'</Number></Dial></Response>');
  }
  return {issue,bind,requestRefer,callback};
}
module.exports={createStaffTransfer,isStaffTransferCallback};

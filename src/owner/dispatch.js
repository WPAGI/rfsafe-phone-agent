'use strict';
const { E164, isOwner, ALERT_KINDS } = require('./config');
const KINDS = new Set(['daily','alert','test']);
const loopback = new Set(['localhost','127.0.0.1','[::1]']);

// Pure outbound request plan. Does not inspect credentials, schedule, or send.
function planDispatch({ tenant, to, kind, alert, publicBaseUrl, mode }) {
  if (!isOwner(tenant,to)) return {ok:false,error:'not_owner_number'};
  if (!KINDS.has(kind) || (kind === 'alert' ? !ALERT_KINDS.includes(alert) : !!alert)) return {ok:false,error:'invalid_briefing_kind'};
  const from=tenant.numbers?.[0];
  if (!E164.test(from || '') || from===to) return {ok:false,error:'invalid_caller_line'};
  let base;
  try { base=new URL(publicBaseUrl); } catch { return {ok:false,error:'invalid_callback_base'}; }
  if (base.username || base.password || base.search || base.hash || base.pathname!=='/' ||
    !(base.protocol==='https:' || (mode!=='live' && base.protocol==='http:' && loopback.has(base.hostname)))) return {ok:false,error:'invalid_callback_base'};
  const query=new URLSearchParams({t:tenant.id,k:kind,...(alert?{a:alert}:{})});
  return {ok:true,request:{from,to,url:base.origin+'/twilio/owner/answer?'+query,statusCallback:base.origin+'/twilio/owner/status?'+query}};
}
function callbackKind(value) { return KINDS.has(value) ? value : 'daily'; }
module.exports={planDispatch,callbackKind};

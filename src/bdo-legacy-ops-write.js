'use strict';
const fs = require('node:fs');
const path = require('node:path');
const C = require('./owner/config');
const { PinStore } = require('./owner/pin');
const { readRaw } = require('./owner/bdo-feedback');

const WRITE_VIEWS = new Set(['channels','outbound','owner-feedback']);
const obj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (v, ks) => obj(v) && Object.keys(v).length === ks.length && ks.every(k=>Object.hasOwn(v,k));
const fail = (status,error) => ({status,body:{error}});
const ok = status => ({status:200,body:{ok:true,status}});
const allowedSettings = new Set(['enabled','daily_call','daily_time','timezone','quiet_hours','voice','emergency_alerts','copy_sms','copy_email']);
const fileAt = (d,name) => path.join(d.dataDir,name);

async function readConfirmed(req) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) return null;
  let bytes=0;
  const chunks=[];
  for await (const c of req) {
    bytes+=c.length;
    if (bytes>4096) return null;
    chunks.push(c);
  }
  let v;
  try { v=JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
  return obj(v) && v.confirmed===true ? v : null;
}
function event(file,rec) {
  const fd=fs.openSync(file,'a',0o600);
  try { fs.appendFileSync(fd,JSON.stringify(rec)+'\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function persist(d,t,next) {
  if (!d.tenants?.saveAtomic || d.tenants.get(t.id)!==t) throw Error('source_unavailable');
  d.tenants.saveAtomic(next);
  Object.assign(t,next);
}
function channelWrite(d,t,b,at) {
  if (!exact(b,['confirmed','action','channel','enabled']) || b.action!=='set' ||
      !['sms','email','instant'].includes(b.channel) || typeof b.enabled!=='boolean') return fail(422,'invalid_action');
  const {channel,enabled}=b;
  // Enabling SMS must go through the original verified A2P sender pool path. This bridge cannot bypass it.
  if (channel==='sms' && enabled && !t.sms_enabled) return fail(409,'sms_enable_requires_native_validation');
  const update=channel==='instant'?{instant_link_reply:enabled,...(!enabled?{approval_mode:true}:{})}:{[channel+'_enabled']:enabled};
  if (Object.keys(update).every(k=>update[k]===t[k])) return ok('unchanged');
  if (!d.channelLogFile) return fail(503,'source_unavailable');
  const r={at,tenant:t.id,channel,enabled,source:'owner_admin'};
  event(d.channelLogFile,{...r,phase:'requested'});
  persist(d,t,{...t,...update});
  event(d.channelLogFile,{...r,ok:true});
  return ok('saved');
}
function outboundWrite(d,t,b) {
  if (b.action==='pin') {
    if (!exact(b,['confirmed','action','pin','pin_confirm']) || typeof b.pin!=='string' ||
      !PinStore.valid(b.pin) || b.pin!==b.pin_confirm) return fail(422,'invalid_pin');
    if (!d.owner?.files?.pins || !d.owner?.setPin) return fail(503,'source_unavailable');
    d.owner.setPin(t,b.pin,'site owner');
    return ok('saved');
  }
  if (b.action!=='settings' || !exact(b,['confirmed','action','settings']) || !obj(b.settings)) return fail(422,'invalid_action');
  const p=b.settings;
  if (!Object.keys(p).length || Object.keys(p).some(k=>!allowedSettings.has(k)) ||
    ('quiet_hours' in p && !exact(p.quiet_hours,['start','end'])) || ('voice' in p && !['grok','twilio'].includes(p.voice)) ||
    ('timezone' in p && (typeof p.timezone!=='string' || p.timezone.length>64)) || C.validate(p).length) return fail(422,'invalid_settings');
  // No action here may arm or reconfigure running dispatch. Disable it first, then save the proposed settings.
  // Setup can be persisted while owner briefing is off; on/dispatch still requires a separate native operation.
  if (p.enabled===true || (C.enabled(t) && p.enabled!==false &&
      Object.keys(p).some(k=>!(k==='daily_call' && p.daily_call===false) &&
      !(k==='emergency_alerts' && p.emergency_alerts===false) &&
      !(['copy_sms','copy_email'].includes(k) && p[k]===false)))) return fail(409,'dispatch_activation_not_supported');
  if (!d.owner?.files?.audit) return fail(503,'source_unavailable');
  d.owner.auditAdmin(t,'settings_save_requested',{by:'site owner'});
  persist(d,t,{...t,owner_briefing:{...t.owner_briefing,...p}});
  d.owner.auditAdmin(t,'settings_saved',{by:'site owner',enabled:C.enabled(t),voice:C.voiceMode(t)});
  return ok('saved');
}
function reviewWrite(d,t,b,at) {
  if (!exact(b,['confirmed','action','id']) || b.action!=='review' || typeof b.id!=='string' ||
      !/^fb_[a-zA-Z0-9_-]{8,75}$/.test(b.id)) return fail(422,'invalid_action');
  const original=readRaw(fileAt(d,'owner-feedback.jsonl')).some(r=>r?.tenant===t.id&&r.id===b.id&&typeof r.content==='string');
  if (!original) return fail(404,'not_found');
  const file=fileAt(d,'owner-feedback-reviews.jsonl');
  if (readRaw(file).some(r=>r?.tenant===t.id&&r.id===b.id&&r.action==='seen')) return ok('unchanged');
  event(file,{at,tenant:t.id,id:b.id,action:'seen',by:'site owner',approval:false});
  return ok('reviewed');
}
async function write(req,d,t,now,guard) {
  const b=await readConfirmed(req);
  if (!b) return fail(422,'invalid_confirmation');
  if (!d.dataDir) return fail(503,'source_unavailable');
  const at=new Date(now).toISOString();
  if (guard==='channels') return channelWrite(d,t,b,at);
  if (guard==='outbound') return outboundWrite(d,t,b);
  if (guard==='owner-feedback') return reviewWrite(d,t,b,at);
  return fail(404,'not_found');
}
module.exports={WRITE_VIEWS,write};

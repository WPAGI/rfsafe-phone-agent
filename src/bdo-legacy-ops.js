'use strict';
// Read projections of the native admin modules. Never change tenant config,
// start a job, contact a provider, or use shared-account billing totals here.
const path = require('node:path');
const C = require('./owner/config');
const S = require('./owner/summary');

const VIEWS = new Set(['channels', 'outbound', 'owner-feedback', 'usage']);
const CHANNELS = new Set(['sms', 'email', 'instant']);
const cut = (value, size = 80) => typeof value === 'string' ? value.slice(0, size) : '';
const clean = (text, size) => S.scrub(text, size);
const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value.slice(0, 40) : '';
const slug = v => typeof v === 'string' && /^[a-zA-Z0-9_.:-]{1,64}$/.test(v) ? v : '';
const seconds = value => Number.isFinite(value) && value >= 0 ? value : null;
const sorted = rows => rows.filter(Boolean).sort((a, b) => stamp(b.at).localeCompare(stamp(a.at)));

function channelRows(d, t) {
  const settings = {sms:!!t.sms_enabled, email:!!t.email_enabled, instant:!t.approval_mode || !!t.instant_link_reply};
  const rows = Object.entries(settings).map(([channel, enabled]) => ({kind:'setting',at:'',channel,enabled,ok:null}));
  const changes = sorted(S.readJsonl(d.channelLogFile).filter(r => r?.tenant === t.id && CHANNELS.has(r.channel) &&
    typeof r.enabled === 'boolean' && typeof r.ok === 'boolean'))
    .slice(0, 50).map(r => ({kind:'change',at:stamp(r.at),channel:r.channel,enabled:r.enabled,ok:r.ok}));
  return rows.concat(changes);
}

function outboundRows(d, t, now) {
  const owner = d.owner;
  if (!owner?.files?.calls || !d.dataDir) throw Error('source_unavailable');
  const cfg = C.settings(t);
  const date = C.localParts(now, cfg.timezone).date;
  const rows = [];
  const row = (kind, at, label, value='', status='', duration=null) => ({kind,at,label,value,status,seconds:duration});
  const set = (label, value) => rows.push(row('settings','',label,value));
  const sw = value => value ? 'On' : 'Off';
  set('Owner briefing',sw(C.enabled(t)));
  set('Daily call',sw(C.enabled(t) && cfg.daily_call));
  set('Schedule',cut(cfg.daily_time,5)+' '+cut(cfg.timezone,50));
  set('Voice',C.voiceMode(t));
  set('Owner PIN',owner.pins.has(t.id)?'Set':'Not set');
  set('Verified owner numbers',String(C.ownerNumbers(t).length));
  set('Quiet hours',cut(cfg.quiet_hours.start,5)+' to '+cut(cfg.quiet_hours.end,5));
  set('Urgent alerts',sw(C.enabled(t) && cfg.emergency_alerts));
  set('Text copy',sw(cfg.copy_sms));
  set('Email copy',sw(cfg.copy_email));
  // Native legacy briefing collector used to treat rows without a tenant as shared.
  // The BDO bridge requires exact tenant attribution and doesn't modify the live briefing.
  const recap = S.collect({tenant:t,files:{
    callRecords:d.callRecords?.file,sentMessages:d.sentMessages?.file,kbGaps:d.kbGapFile,
    outbox:path.join(d.dataDir,'owner-outbox.jsonl'),events:owner.files.events,
  },now,tz:cfg.timezone,strictTenant:true});
  rows.push(row('preview',date,'Today’s briefing',clean(S.render(recap),1800)));
  for (const r of recap.unanswered) rows.push(row('unanswered',stamp(r.at),slug(r.channel)||'unknown',clean(r.question,180),clean(r.outcome,80)));
  for (const r of owner.recentCalls(t)) if(r?.tenant===t.id) rows.push(row('call',stamp(r.at),slug(r.kind)||'call','',slug(r.status),seconds(r.seconds)));
  for (const r of owner.auditLog(t)) if(r?.tenant===t.id) rows.push(row('audit',stamp(r.at),slug(r.action)||'change'));
  return rows;
}

function feedbackRows(d,t) {
  if (!d.dataDir) throw Error('source_unavailable');
  const reviewed = new Set(S.readJsonl(path.join(d.dataDir,'owner-feedback-reviews.jsonl'))
    .filter(r=>r?.tenant===t.id && r.action==='seen').map(r=>r.id));
  return sorted(S.readJsonl(path.join(d.dataDir,'owner-feedback.jsonl')).filter(r => r?.tenant===t.id && typeof r.content==='string')).slice(0,50)
    .map(r => ({at:stamp(r.at),provenance:slug(r.provenance)||'unknown',status:'unreviewed',approval:false,
      ...(/^fb_[a-zA-Z0-9_-]{8,75}$/.test(r.id||'')?{id:r.id,reviewed:reviewed.has(r.id)}:{}),
      content:clean(r.content.replace(/\b\d{4,8}\b/g,'[redacted]'),1400)}));
}

function usageRows(d,t,now) {
  const day = now.toISOString().slice(0,10);
  const periods = [['Today (UTC)',day],['Month to date (UTC)',day.slice(0,7)]];
  const rows = [];
  const row = (metric,value,unit,status,period) => ({metric,value,unit,status,period});
  const ownValid = r=>r?.tenant===t.id && stamp(r.at) && +new Date(r.at)<=+now;
  const calls = d.callRecords.read().filter(ownValid);
  const messages = Object.fromEntries(['sms','email'].map(ch=>[ch,d.sentMessages.list(ch).filter(r=>ownValid(r)&&['sent','accepted','delivered'].includes(r.status))]));
  for (const [period, prefix] of periods) {
    const selected = calls.filter(r=>r.at.startsWith(prefix));
    rows.push(row('Recorded calls',selected.length,'calls','recorded',period));
    rows.push(row('Recorded call minutes',Math.round(selected.reduce((n,r)=>n+(seconds(r.seconds)??0),0)*100/60)/100,'min','recorded',period));
    rows.push(row('Texts sent or accepted',messages.sms.filter(r=>r.at.startsWith(prefix)).length,'texts','recorded',period));
    rows.push(row('Emails sent or accepted',messages.email.filter(r=>r.at.startsWith(prefix)).length,'emails','recorded',period));
  }
  // Native usage is account-wide; the routes below may not disclose it or label it BDO cost.
  for (const label of ['Twilio','Grok','OpenAI','Resend','Render','Shopify']) rows.push(row(label+' cost',null,'USD','unavailable','Tenant cost not available'));
  return rows;
}

function project(kind,d,t,n) {
  if (kind==='channels') return channelRows(d,t);
  if (kind==='outbound') return outboundRows(d,t,new Date(n));
  if (kind==='owner-feedback') return feedbackRows(d,t);
  if (kind==='usage') return usageRows(d,t,new Date(n));
  throw Error('unknown_kind');
}

module.exports = { VIEWS, project };

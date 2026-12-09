'use strict';
const { randomBytes } = require('node:crypto');
const { appendJsonl } = require('./util');

const ACTIONS = Object.freeze({ send_link:'sms', send_link_sms:'sms', send_email:'email',
  transfer_to_human:'transfer', take_message:'message' });
const LABELS = Object.freeze({ sms:'Text request unresolved', email:'Email request unresolved',
  transfer:'Transfer request unresolved', message:'Message request unresolved', feedback:'Caller requested that feedback be reviewed' });
const REASONS = Object.freeze({ could_not_complete:'Could not complete', awaiting_approval:'Awaiting approval',
  reported_by_agent:'Noted during the call' });
const NOTE = {type:'function', name:'note_voice_followup',
  description:'If a caller explicitly requests a callback, a text, an email, a transfer or review of feedback and the request remains unresolved, record only its category. This does not send anything or promise contact. Never pass caller details.',
  parameters:{type:'object',properties:{category:{type:'string',enum:Object.keys(LABELS)}},required:['category'],additionalProperties:false}};
const topicFor = val => {
  const q = typeof val === 'string' ? val.slice(0,500) : '';
  if (/\b(hours?|open|closing|holiday)\b/i.test(q)) return 'Business hours or availability';
  if (/\b(profile|listing|directory)\b/i.test(q)) return 'Business profiles or listings';
  if (/\b(pric(?:e|ing)|cost|fees?|billing|payment)\b/i.test(q)) return 'Pricing or billing';
  if (/\b(account|log[ -]?in|sign[ -]?in|subscriber)\b/i.test(q)) return 'Account or sign-in';
  if (/\b(bizinator|features?|integration|api)\b/i.test(q)) return 'Product features or integrations';
  return 'General Best Deal On question';
};

function createVoiceFollowups({tenant, eventsFile, gapsFile, now = () => new Date()} = {}) {
  if (tenant?.id !== 'bestdealon') return null;
  const tag = 'bdo-topic-' + randomBytes(12).toString('hex');
  const actions = new Map(), succeeded = new Set(), gaps = new Map();
  let closed = false;
  function observe(name, args, result) {
    if (closed || !result) return;
    if ((name === 'kb_answer' && result.ok === true && result.found === false) ||
        (name === 'note_unanswered' && result.ok === true)) {
      // Persist vocabulary terms only, never function args or the caller's words.
      const topic = topicFor(args?.question);
      gaps.set(topic,name === 'note_unanswered' || gaps.get(topic) === 'model_unanswered' ? 'model_unanswered' : 'no_match');
    } else if (Object.hasOwn(ACTIONS,name)) {
      const category = ACTIONS[name];
      if (result.ok === true && !result.queued_for_approval) {
        succeeded.add(category);
        actions.delete(category);
      } else if (!succeeded.has(category) &&
          !['duplicate_email','duplicate_sms','confirm_email_first','confirm_number_first','need_confirmation'].includes(result.error)) {
        actions.set(category,result.queued_for_approval ? 'awaiting_approval' : 'could_not_complete');
      }
    }
  }
  function wrap(tools) {
    return {
      definitions: () => [...tools.definitions(),NOTE],
      ctxCall(ctx) {
        const base = tools.ctxCall(ctx);
        return { run(name,args) {
          if (name !== NOTE.name) return base.run(name,args);
          if (closed || ctx.channel !== 'voice' || ctx.tenant !== tenant || !args ||
              Object.keys(args).length !== 1 || typeof args.category !== 'string' || !Object.hasOwn(LABELS,args.category))
            return {ok:false,error:'invalid_followup'};
          if (!succeeded.has(args.category) && !actions.has(args.category)) actions.set(args.category,'reported_by_agent');
          return {ok:true,recorded:true};
        } };
      },
    };
  }
  function finish() {
    if (closed) return;
    closed = true;
    const stamp = {at:now().toISOString(),tenant:'bestdealon',channel:'voice',provider:'openai'};
    for (const [question,reason] of gaps) if (gapsFile) {
      try { appendJsonl(gapsFile,{...stamp,call:tag,question,reason}); } catch { /* reporting is best effort */ }
    }
    for (const [category,reason] of actions) if (eventsFile) {
      try { appendJsonl(eventsFile,{...stamp,kind:'voice_followup',category,reason}); } catch { /* reporting is best effort */ }
    }
  }
  return {wrap,observe,finish};
}
function safeVoiceFollowup(row) {
  if (row?.kind !== 'voice_followup' || row.tenant !== 'bestdealon' || row.provider !== 'openai' ||
      row.channel !== 'voice' || !Object.hasOwn(LABELS,row.category) || !Object.hasOwn(REASONS,row.reason)) return null;
  return {at:row.at,subject:LABELS[row.category],result:REASONS[row.reason]};
}
module.exports = { createVoiceFollowups, safeVoiceFollowup };

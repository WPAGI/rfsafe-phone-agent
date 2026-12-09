'use strict';
const { createVoiceMarker } = require('./bdo-voice-marker');
const { createOpenAiVerifier } = require('./bdo-openai-inbound');

const E164 = /^\+[1-9]\d{7,14}$/;
const SID = /^CA[a-fA-F0-9]{32}$/;
const PROJECT = /^proj_[a-zA-Z0-9]{8,100}$/;
const SECRET = /^[a-f0-9]{64}$/;
const SIGNING_SECRET = /^whsec_[a-zA-Z0-9+/]{22,172}={0,2}$/;
const TTL = 90000;
const MAX_CALLS = 2048;

function createManagedVoice({ env = {}, tenant, getVoiceAdmin, grokSigningReady, callerIdFromSip,
  clock = Date.now } = {}) {
  const number = env.BDO_VOICE_ROUTER_NUMBER;
  const projectId = env.BDO_OPENAI_PROJECT_ID;
  if (tenant?.id !== 'bestdealon' || !E164.test(number || '') || !number.endsWith('0002') ||
      !tenant.numbers?.includes(number) || !SECRET.test(env.BDO_VOICE_ROUTE_SECRET || '')) return null;
  const marker = createVoiceMarker({ number, secret:env.BDO_VOICE_ROUTE_SECRET, clock });
  let verifyOpenAi = null;
  if (SIGNING_SECRET.test(env.BDO_OPENAI_WEBHOOK_SECRET || '')) {
    try { verifyOpenAi = createOpenAiVerifier(env.BDO_OPENAI_WEBHOOK_SECRET, { clock }); } catch {}
  }
  const calls = new Map();
  function prune(now) { for (const [k, state] of calls) if (state.expires <= now) calls.delete(k); }
  function readyFor(provider) {
    if (provider === 'grok') return grokSigningReady === true;
    if (provider === 'openai') return env.BDO_OPENAI_INBOUND_ENABLED === '1' && PROJECT.test(projectId || '') && !!verifyOpenAi;
    return false;
  }
  // Called once by the authenticated inbound Twilio route before the bridge exists.
  // Selection and credentials are pinned together. A webhook already issued before a
  // change can finish setup, even after an admin switch or provider removal.
  async function routeForCall(params) {
    const now = clock(); prune(now);
    if (!SID.test(params.CallSid || '') || !E164.test(params.From || '')) return null;
    const result = state => state.direct
      ? {provider:'grok',direct:true} : {provider:state.provider,marker:state.marker};
    const existing = calls.get(params.CallSid);
    if (existing) return existing.caller === params.From ? result(existing) : null;
    if (calls.size >= MAX_CALLS) return null;
    const choice = await getVoiceAdmin()?.snapshotForRouting();
    const raced = calls.get(params.CallSid);
    if (raced) return raced.caller === params.From ? result(raced) : null;
    if (calls.size >= MAX_CALLS || !choice?.key || !readyFor(choice.provider)) return null;
    const direct = choice.direct === true && choice.provider === 'grok';
    const issued = direct ? null : marker.issue(params);
    if (!direct && !issued) return null;
    const sid = params.CallSid, expires = clock() + TTL;
    const state = { ...choice, direct, caller:params.From, marker:issued, expires };
    calls.set(sid,state);
    setTimeout(() => { if (calls.get(sid)?.expires === expires) calls.delete(sid); }, TTL).unref();
    return result(state);
  }
  function suppliedMarker(data) {
    if (!Array.isArray(data?.sip_headers) || data.sip_headers.length > 100) return { present:false };
    const fields = data.sip_headers.filter(h => typeof h?.name === 'string' && h.name.toLowerCase() === 'x-bdo-route');
    return { present:fields.length > 0, value:fields.length === 1 ? fields[0].value : null };
  }
  function bindIncoming(provider, data, callId) {
    const { present, value } = suppliedMarker(data);
    if (!present) return { present:false };
    const sid = typeof value === 'string' ? value.split('.')[2] : null;
    const now = clock(); prune(now);
    const state = calls.get(sid);
    const caller = callerIdFromSip(data);
    if (!state || state.provider !== provider || state.marker !== value ||
        !marker.claim({ marker:value, caller, callId })) return { present:true };
    return { present:true, auth:{ tenant, caller, apiKey:state.key } };
  }
  return { number, projectId, readyFor, routeForCall, bindIncoming, verifyOpenAi };
}
module.exports = { createManagedVoice };

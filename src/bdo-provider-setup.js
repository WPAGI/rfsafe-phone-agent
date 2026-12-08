'use strict';
const { createOpenAiVerifier } = require('./bdo-openai-inbound');
const { createVoiceMarker } = require('./bdo-voice-marker');
const BDO = 'bestdealon';
const E164 = /^\+[1-9]\d{7,14}$/;
const PILOT_READ_TOOLS = new Set(['kb_answer', 'product_search', 'website_lookup']);
function createProviderSetup({ env, findTenant, callerIdFromSip, clock = Date.now }) {
  if (env.BDO_VOICE_ROUTER_ENABLED !== '1' || !E164.test(env.BDO_VOICE_ROUTER_NUMBER || '')) return null;
  const number = env.BDO_VOICE_ROUTER_NUMBER;
  const tenant = findTenant(number);
  if (tenant?.id !== BDO || !number.endsWith('0002')) return null;
  const key = env.BDO_OPENAI_API_KEY;
  const projectId = env.BDO_OPENAI_PROJECT_ID;
  let verifyWebhook = null;
  try { if (/^whsec_[A-Za-z0-9+/]{22,172}={0,2}$/.test(env.BDO_OPENAI_WEBHOOK_SECRET || '')) verifyWebhook = createOpenAiVerifier(env.BDO_OPENAI_WEBHOOK_SECRET, { clock }); } catch { /* not configured */ }
  const routeSecret = env.BDO_VOICE_ROUTE_SECRET;
  const marker = /^[a-f0-9]{64}$/.test(routeSecret || '') ? createVoiceMarker({ number, secret: routeSecret, clock }) : null;
  const openAiReady = env.BDO_OPENAI_INBOUND_ENABLED === '1' && /^sk-[\w-]{20,300}$/.test(key || '') && /^proj_[A-Za-z0-9]{8,100}$/.test(projectId || '') && !!verifyWebhook && !!marker;
  const providerFor = () => openAiReady && env.BDO_VOICE_PILOT_PROVIDER === 'openai' ? 'openai' : 'grok';
  function authorizeIncoming(data, { callId }) {
    if (providerFor() !== 'openai' || !Array.isArray(data?.sip_headers) || data.sip_headers.length > 100) return null;
    if (data.sip_headers.some(h => typeof h?.name !== 'string' || typeof h?.value !== 'string' || h.name.length > 128 || h.value.length > 4096)) return null;
    const markers = data.sip_headers.filter(h => h.name.toLowerCase() === 'x-bdo-route');
    const caller = callerIdFromSip(data);
    if (markers.length !== 1 || !marker.claim({ marker: markers[0].value, caller, callId })) return null;
    return { tenant, caller };
  }
  return { number, tenant, openAiReady, providerFor, projectId, key, verifyWebhook, authorizeIncoming, issueOpenAiMarker: params => providerFor() === 'openai' ? marker.issue(params) : null };
}
function readOnlyPilotTools(tools) {
  return {
    definitions: () => tools.definitions().filter(t => PILOT_READ_TOOLS.has(t.name)),
    ctxCall: ctx => ({ run: (name, args) => PILOT_READ_TOOLS.has(name) ? tools.ctxCall(ctx).run(name, args) : Promise.resolve({ ok:false, error:'tool_not_available_in_voice_pilot' }) }),
  };
}
module.exports = { createProviderSetup, readOnlyPilotTools };

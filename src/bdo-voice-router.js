'use strict';

// Off-by-default Programmable Voice routing for Best Deal On only.
// This endpoint returns TwiML and never dials, reads the carrier API, or sends anything itself.
const ROUTE = '/twilio/voice/router';
const E164 = /^\+[1-9]\d{7,14}$/;
const CALL_SID = /^CA[0-9a-f]{32}$/i;
const ACCOUNT_SID = /^AC[0-9a-f]{32}$/i;
const PROJECT_ID = /^proj_[a-zA-Z0-9]{8,100}$/;
const MARKER = /^[a-zA-Z0-9_.~-]{10,512}$/;

function escapeXml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
  return value.replace(/[&<>"']/g, (c) => entities[c]);
}

function finish(res, status, body = '') {
  res.writeHead(status, {
    'content-type': status === 200 ? 'text/xml; charset=utf-8' : 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  return res.end(body);
}

function createBdoVoiceRouter(options = {}) {
  const { enabled, number, readTwilio, accountSid, openAiProjectId, issueOpenAiMarker, managedRouteForCall, safeFallback, openAiStaffTransfer,
    providerFor = () => 'grok', openAiReady = () => false, grokNumber = number } = options;
  return async function bdoVoiceRouter(req, res) {
    if (enabled !== true || req.url !== ROUTE || req.method !== 'POST') return finish(res, 404);
    // Backend config must explicitly pin the inbound number. An isolated rehearsal
    // number may use the known Grok SIP username without changing the inbound pin.
    if (!E164.test(number || '') || !E164.test(grokNumber || '') || typeof readTwilio !== 'function' ||
        typeof providerFor !== 'function' || (accountSid != null && !ACCOUNT_SID.test(accountSid))) {
      return finish(res, 503);
    }
    if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
      return finish(res, 415);
    }
    let authenticated;
    try { authenticated = await readTwilio(req); } catch { return finish(res, 403); }
    // Existing readTwilio() discovers a tenant through To/Called/From. Verify To
    // again here: a matching From does not authorize routing for another number.
    const { params, tenant, ok } = authenticated || {};
    if (ok !== true || tenant?.id !== 'bestdealon' || !Array.isArray(tenant.numbers) ||
        !tenant.numbers.includes(number) || params?.To !== number ||
        (params.Called != null && params.Called !== number) || params.Direction !== 'inbound' ||
        !CALL_SID.test(params.CallSid || '') || (accountSid != null && params.AccountSid !== accountSid)) {
      return finish(res, 403);
    }
    const grokUri = 'sip:' + grokNumber + '@sip.voice.x.ai;transport=tls';
    const openAiUri = () => 'sip:' + openAiProjectId + '@sip.api.openai.com;transport=tls;secure=true';
    const dial = (uri, transfer = null) => finish(res, 200, '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Response><Dial answerOnBridge="true" timeout="20"' + (transfer ?
        ' referUrl="' + escapeXml(transfer.refer) + '" referMethod="POST"><Sip statusCallback="' +
        escapeXml(transfer.sipStatus) + '" statusCallbackMethod="POST" statusCallbackEvent="initiated answered">' :
        '><Sip>') + escapeXml(uri) + '</Sip></Dial></Response>');
    if (typeof managedRouteForCall === 'function') {
      const unavailable = () => finish(res, 200, typeof safeFallback === 'function'
        ? safeFallback(tenant) : '<Response><Say>The voice assistant is unavailable.</Say></Response>');
      let bound;
      try { bound = await managedRouteForCall(params); } catch { return unavailable(); }
      if (bound?.provider === 'grok' && bound.direct === true) return dial(grokUri);
      if (!bound || typeof bound.marker !== 'string' || !MARKER.test(bound.marker)) return unavailable();
      const suffix = '?X-BDO-Route=' + encodeURIComponent(bound.marker);
      if (bound.provider === 'grok') return dial(grokUri + suffix);
      if (bound.provider === 'openai' && PROJECT_ID.test(openAiProjectId || '')) return dial(openAiUri() + suffix, openAiStaffTransfer?.(params,bound));
      return unavailable();
    }
    let selected;
    try { selected = await providerFor(tenant); } catch { return finish(res, 503); }
    if (selected == null) selected = 'grok';
    if (selected !== 'grok' && selected !== 'openai') return finish(res, 503);

    let uri = grokUri;
    if (selected === 'openai' && typeof openAiReady === 'function' &&
        typeof issueOpenAiMarker === 'function' && E164.test(params.From || '') &&
        PROJECT_ID.test(openAiProjectId || '')) {
      try {
        if (await openAiReady(tenant) === true) {
          const marker = await issueOpenAiMarker({
            CallSid: params.CallSid, AccountSid: params.AccountSid, To: params.To, From: params.From,
          });
          if (typeof marker === 'string' && MARKER.test(marker)) {
            // Twilio's secure=true opts its outgoing leg into TLS and SRTP.
            // Preserve that protection for OpenAI rather than silently retrying clear audio.
            uri = openAiUri() + '?X-BDO-Route=' + encodeURIComponent(marker);
          }
        }
      } catch {
        // If OpenAI readiness or marker issuance fails, keep the default route.
      }
    }
    // No callerId override: keep Twilio's incoming caller ID behavior, including
    // withheld callers to Grok. Never copy request fields into routing destinations.
    return dial(uri);
  };
}

module.exports = { createBdoVoiceRouter, ROUTE };

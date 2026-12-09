'use strict';
// HTTP app. All external effects (xAI WS/REST, Twilio REST, Shopify, token exchange, notify) are injected,
// so the same code runs in demo (mocks) and production (real clients built in bin/server.js).
const { URL } = require('url');
const { readBody, safeEq, fp, appendJsonl } = require('./util');
const { normNumber, resolveSecret } = require('./tenants');
const { WebhookVerifier, sipHeader, callerIdFromSip, CallSession } = require('./xai');
const { verifyTenantTwilio, parseSignatureSettings, twiml, sendCustomerSms } = require('./twilio');
const { Tools, Approvals, inHours } = require('./tools');
const { quickSmsReply, answerSms, smsConvoId, buildSmsInstructions, SmsMemory, isSalesPitch } = require('./sms');
const { knownCallerFor, returningCallerFor, bdoSiteProfile } = require('./xai');
const { renderLanding, ROBOTS, SITEMAP } = require('./page');
const { faviconIco, FAVICON_SVG } = require('./favicon');
const { DEMO_ADMIN } = require('./readiness');
const ob = require('./onboarding');
const adm = require('./admin');
const { createOwner } = require('./owner');
const { createOwnerApi } = require('./ownerapi'); // Best Deal On Bot extension: per-business read API // owner briefing module: inert unless tenant.owner_briefing.enabled
const { ADMIN_PATH: BDO_VOICE_ADMIN_PATH, createBdoVoiceAdmin, createProviderKeyCheck } = require('./bdo-voice-admin');
const { createOps: createBdoOps, P: BDO_OPS_PREFIX } = require('./bdo-ops-read');
const { createBdoParity, PREFIX: BDO_PARITY_PREFIX } = require('./bdo-admin-parity');
const { mountBdoSiteMail, PREFIX: BDO_SITEMAIL_PREFIX } = require('./bdo-sitemail-host');
const { PATH: BDO_VOICE_TRANSFER_SETTINGS_PATH, createBdoVoiceTransferSettings } = require('./bdo-voice-transfer-settings');
const { createManagedVoice } = require('./bdo-managed-voice');
const { APPROVAL_PATH: BDO_VOICE_TEST_APPROVAL_PATH, createBdoOwnerTestRoute } = require('./bdo-owner-test-route');

async function readOpenAiVoiceBody(req) {
  const chunks = [];
  let length = 0;
  for await (const piece of req) {
    length += piece.length;
    if (length > 32768) throw Object.assign(new Error('OpenAI voice body too large'), { status: 413 });
    chunks.push(piece);
  }
  return Buffer.concat(chunks, length);
}

const CALL_END_TYPES = new Set(['realtime.call.ended', 'realtime.call.completed', 'realtime.call.failed']);

function createApp(d) {
  // d: { tenants, secrets, env, consent, kbFor, shopifyFor, smsFor, callControlFor, openRealtime, brain,
  //      notify, log, publicBaseUrl, adminToken, stateSecret, shopifyApp:{clientId,secret}, exchange, now }
  const owner = createOwner(d, { log: d.log || (() => {}), tokenSecretFor: (t) => resolveSecret(t, 'xai_webhook_secret', { env: d.env, store: d.secrets }) });
  const log = owner.wrapLog(d.log || (() => {}));
  const notify = d.notify ? owner.wrapNotify(d.notify) : d.notify;
  const ownerApi = createOwnerApi(d, { log: d.log || (() => {}), readJsonl: (f) => readGaps(f) });
  const verifier = new WebhookVerifier({ now: d.clock });
  const approvals = d.approvals || new Approvals();
  const calls = new Map();
  const now = () => (d.now ? d.now() : new Date());
  // Inbound texts: per-sender memory, and one Tools instance per tenant so a multi-text email flow keeps its state.
  const smsMemory = d.smsMemory || new SmsMemory({ now: () => +now() }); const smsTools = new WeakMap();
  const smsToolsFor = (t) => { if (!smsTools.has(t)) smsTools.set(t, toolsFor(t)); return smsTools.get(t); };
  // Best Deal On Verify by call + inbound claims (src/bdoverify.js). Flags default OFF; tenant bestdealon only.
  const bdo = require('./bdoverify');
  const bdoSite = d.bdoSite || new bdo.BdoSite({ url: (d.env || {}).BDO_SITE_URL, secret: (d.env || {}).BDO_CALLBOT_SHARED_SECRET });
  const toolsFor = (t, callControl, kbGapFile = d.kbGapFile) => new Tools(t, { kbFor: d.kbFor, shopifyFor: d.shopifyFor, smsFor: d.smsFor, consent: d.consent, callControl: callControl || d.callControlFor(t), notify, approvals, log, now, rateLimit: d.rateLimit, websiteFetch: d.websiteFetch, sarFor: d.sarFor, emailFor: d.emailFor, emailLogFile: d.emailLogFile, sentMessages: d.sentMessages, kbGapFile, newsletter: d.newsletter, env: d.env || {}, bdoSite });
  const sec = (t, name) => resolveSecret(t, name, { env: d.env, store: d.secrets });
  const bdoVoiceEnv = d.env || {};
  const bdoVoiceTenant = d.tenants.get?.('bestdealon');
  let bdoVoiceAdmin = null;
  // Off unless explicitly set. 0002 stays on the Grok SIP trunk until that flag is turned on.
  const managedBdoRouting = bdoVoiceEnv.BDO_VOICE_ADMIN_MANAGED_ROUTING === '1';
  const managedBdoVoice = d.mode === 'live' && (bdoVoiceEnv.BDO_VOICE_ADMIN_ENABLED === '1' || managedBdoRouting)
    ? createManagedVoice({ env:bdoVoiceEnv, tenant:bdoVoiceTenant,
    getVoiceAdmin: () => bdoVoiceAdmin, callerIdFromSip, clock:d.clock,
    grokSigningReady: !!(bdoVoiceTenant && sec(bdoVoiceTenant, 'xai_webhook_secret')),
  }) : null;
  if (d.mode === 'live' && bdoVoiceEnv.BDO_VOICE_ADMIN_ENABLED === '1') {
    bdoVoiceAdmin = createBdoVoiceAdmin({ enabled:true, tenant:bdoVoiceTenant, dataDir:d.dataDir,
      authToken:bdoVoiceEnv.BDO_VOICE_SITE_LINK_TOKEN ?? bdoVoiceEnv.BDO_VOICE_ADMIN_TOKEN, encryptionSecret:bdoVoiceEnv.BDO_VOICE_ADMIN_ENCRYPTION_KEY,
      validateKey:d.bdoVoiceKeyCheck || createProviderKeyCheck({ projectId:bdoVoiceEnv.BDO_OPENAI_PROJECT_ID }),
      readyFor:provider => managedBdoVoice?.readyFor(provider) === true,
      envKeys:{ grok:bdoVoiceEnv.XAI_API_KEY, openai:bdoVoiceEnv.BDO_OPENAI_API_KEY },
      routingMode:managedBdoRouting ? 'managed_router_enabled' : 'legacy_router', clock:d.clock });
  }
  const bdoVoiceTransferSettings = createBdoVoiceTransferSettings({
    enabled: d.mode === 'live' && bdoVoiceEnv.BDO_VOICE_ADMIN_ENABLED === '1' && bdoVoiceTenant?.brand?.site === 'bestdealon.app',
    tenants: d.tenants,
    authToken: bdoVoiceEnv.BDO_VOICE_SITE_LINK_TOKEN ?? bdoVoiceEnv.BDO_VOICE_ADMIN_TOKEN
  });
  const managedGrokClaims = new Map();
  const bdoVerify = bdo.createBdoVerify({ env: d.env || {}, tenants: d.tenants, log, driver: d.bdoCallDriver, site: bdoSite, publicBaseUrl: d.publicBaseUrl,
    verifyTwilio: (t, params, req) => verifyTenantTwilio(t, sec, d.publicBaseUrl + req.url, params, req.headers) });
  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const html = (res, code, body) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' }); res.end(body); };
  const bytes = (res, code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' }); res.end(body); };
  const loopback = (host) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host || '');
  const isAdmin = (req) => {
    const h = req.headers.authorization || '';
    if (!d.adminToken || !h.startsWith('Bearer ') || !safeEq(h.slice(7), d.adminToken)) return false;
    if (d.adminToken === DEMO_ADMIN && !loopback(req.headers.host)) return false;
    return true;
  };
  const tenantForTwilio = (params) => { for (const n of [params.To, params.Called, params.From]) { const t = n && d.tenants.forNumber(n); if (t) return t; } return null; };
  async function readTwilio(req) {
    const body = await readBody(req);
    const params = Object.fromEntries(new URLSearchParams(body));
    const url = d.publicBaseUrl + req.url;
    // Twilio's shared-key header names the key; a tenant that owns that key can be found even when the
    // request has no matching To/AccountSid (e.g. Twilio's Webhooks/Tests requests). Signature still decides.
    const keyId = req.headers['x-twilio-webhooks-signature-settings'] ? parseSignatureSettings(req.headers['x-twilio-webhooks-signature-settings']).key : null;
    const tenant = tenantForTwilio(params) || (keyId ? d.tenants.list().find((t) => t.twilio && t.twilio.webhook_keys && Object.prototype.hasOwnProperty.call(t.twilio.webhook_keys, keyId)) : null);
    const ok = !!(tenant && verifyTenantTwilio(tenant, sec, url, params, req.headers));
    if (!ok) log('twilio.verify_failed', { reason: tenant ? 'bad_signature' : 'no_tenant', shared_key: !!keyId });
    return { params, tenant, ok };
  }
  function xmlEscape(s) { return String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c])); }
  function voiceTwiml(tenant) {
    if ((tenant.take_message || {}).record_audio === false) {
      // No audio recording and no recording notice for this tenant.
      return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Thanks for calling ${xmlEscape(tenant.name)}. Our assistant is unavailable right now. Please call back a little later. We never take payment by phone.</Say><Hangup/></Response>`;
    }
    const away = !inHours(tenant.hours, now());
    const name = xmlEscape(tenant.name);
    const action = xmlEscape(d.publicBaseUrl + '/twilio/voice/recording');
    const hours = away ? ' The team is away right now.' : '';
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Thanks for calling ${name}. This call may be recorded and is answered by an AI assistant.${hours} The assistant is unavailable, so please leave a message after the tone. We never take payment by phone.</Say><Record maxLength="120" playBeep="true" transcribe="true" action="${action}" method="POST"/></Response>`;
  }

  async function xaiWebhook(req, res) {
    const body = await readBody(req);
    let ev; try { ev = JSON.parse(body); } catch { return json(res, 400, { error: 'bad_json' }); }
    // Route by the dialed number (untrusted until the tenant's own secret verifies the signature).
    const to = normNumber(sipHeader(ev.data || {}, 'To') || '');
    const tenant = d.tenants.forNumber(to);
    const secret = tenant && sec(tenant, 'xai_webhook_secret');
    const v = verifier.verify(secret, req.headers, body);
    if (!tenant || !v.ok) { log('xai.webhook_rejected', { reason: tenant ? v.reason : 'unknown_number' }); return json(res, 401, { error: 'unauthorized' }); }
    log('xai.webhook_verified', { tenant: tenant.id, type: ev.type || 'unknown' });
    const callId = ev.data && ev.data.call_id;
    if (CALL_END_TYPES.has(ev.type)) {
      const session = callId && calls.get(callId);
      if (session && !session.closed) session.finish();
      log('call.ended_webhook', { tenant: tenant.id, call: callId || null, type: ev.type });
      return json(res, 200, { ok: true });
    }
    if (ev.type !== 'realtime.call.incoming') return json(res, 200, { ignored: ev.type });
    const bound = managedBdoRouting && tenant.id === 'bestdealon'
      ? managedBdoVoice?.bindIncoming('grok', ev.data, callId) : null;
    if (bound?.present && (!bound.auth || bound.auth.tenant !== tenant)) return json(res, 403, { error:'voice_route_not_bound' });
    const routedGrokKey = bound?.auth?.apiKey;
    if (routedGrokKey) {
      const timestamp = d.clock ? d.clock() : Date.now();
      for (const [id, until] of managedGrokClaims) if (until <= timestamp) managedGrokClaims.delete(id);
      if (calls.has(callId) || managedGrokClaims.has(callId)) return json(res, 200, { accepted:true });
      if (managedGrokClaims.size >= 2048) return json(res, 503, { error:'voice_busy' });
      managedGrokClaims.set(callId, timestamp + 120000);
    }
    // Outbound owner briefing bridged to Grok: only with a valid one-time token; otherwise normal inbound.
    const oc = !routedGrokKey && owner.claimGrokCall(tenant, ev.data || {});
    if (oc && oc.ok) {
      json(res, 200, { accepted: true });
      const ws = await d.openRealtime(tenant, callId);
      const g = owner.grokSession(tenant, oc, toolsFor(tenant, d.callControlFor(tenant)));
      const session = new CallSession({ ws, tenant, callId, caller: g.caller, tools: g.tools, log, ownerMode: g,
        onEnd: (summary, transcript) => {
          calls.delete(callId);
          const tr = owner.redactPins(transcript);
          try { appendJsonl(d.callLog, { at: new Date().toISOString(), from: fp(g.caller), ...summary }); } catch (e) { log('call.log_error', { err: e.message }); }
          try { if (d.callRecords) d.callRecords.add({ ...adm.callRecord(summary, g.caller, new Date().toISOString(), tr), direction: 'outbound_owner' }); } catch (e) { log('call.record_error', { err: e.message }); }
        } });
      calls.set(callId, session);
      log('call.started', { tenant: tenant.id, call: callId, from: fp(g.caller), owner_briefing: true });
      return;
    }
    const caller = callerIdFromSip(ev.data); // null when blocked/anonymous
    if (caller) d.consent.record(tenant.id, caller, 'inbound'); // calling first = opt-in to replies with requested links
    json(res, 200, { accepted: true });
    const profileP = bdoSiteProfile(tenant, caller, bdoSite); // Best Deal On only; runs while the realtime socket opens
    const ws = await d.openRealtime(tenant, callId, routedGrokKey);
    const siteProfile = await profileP;
    const afterHours = !inHours(tenant.hours, now());
    const cc = d.callControlFor(tenant, routedGrokKey);
    const session = new CallSession({ ws, tenant, callId, caller, tools: owner.wrapTools(tenant, caller, toolsFor(tenant, cc)), afterHours, log, newsletter: d.newsletter, siteProfile,
      onEnd: (summary, transcript) => {
        calls.delete(callId);
        transcript = owner.onCallEnd(tenant, caller, summary, transcript);
        try { appendJsonl(d.callLog, { at: new Date().toISOString(), from: fp(caller), ...summary }); } catch (e) { log('call.log_error', { err: e.message }); }
        try { if (d.callRecords) d.callRecords.add(adm.callRecord(summary, caller, new Date().toISOString(), transcript)); } catch (e) { log('call.record_error', { err: e.message }); }
        notify(tenant, { kind: 'call_summary', caller, ...summary, transcript });
      } });
    calls.set(callId, session);
    log('call.started', { tenant: tenant.id, call: callId, from: caller ? fp(caller) : 'withheld', afterHours });
  }

  const bdoPilot = (() => {
    if (d.mode !== 'live' || d.env?.BDO_VOICE_ROUTER_ENABLED !== '1') return null;
    const { createProviderSetup } = require('./bdo-provider-setup');
    const setup = createProviderSetup({ env: d.env, findTenant: (num) => d.tenants.forNumber(num), callerIdFromSip, clock: d.clock });
    if (!setup) return null;
    const { createBdoVoiceRouter } = require('./bdo-voice-router');
    const {createStaffTransfer,isStaffTransferCallback}=require('./bdo-staff-transfer');
    const staff=managedBdoRouting ? createStaffTransfer({
      enabled:bdoVoiceEnv.BDO_OPENAI_STAFF_TRANSFER_ENABLED==='1',
      tenant:setup.tenant, number:setup.number, accountSid:d.env.BDO_VOICE_TWILIO_ACCOUNT_SID || undefined, publicBaseUrl:d.publicBaseUrl,
      verify:(req,p)=>verifyTenantTwilio(setup.tenant,sec,d.publicBaseUrl+req.url,p,req.headers),
      allowedHours:t=>t.transfer_hours_only!==true || inHours(t.hours,now()), clock:d.clock, log,
    }) : null;
    const { createOpenAiInbound, createOpenAiCallControl } = require('./bdo-openai-inbound');
    const router = createBdoVoiceRouter({
      enabled: true, number: setup.number, readTwilio,
      accountSid: d.env.BDO_VOICE_TWILIO_ACCOUNT_SID || undefined,
      providerFor: setup.providerFor, openAiProjectId: setup.projectId,
      openAiReady: () => setup.openAiReady, issueOpenAiMarker: setup.issueOpenAiMarker,
      managedRouteForCall: managedBdoRouting ? params => managedBdoVoice?.routeForCall(params) : undefined,
      safeFallback: voiceTwiml, openAiStaffTransfer:staff?.issue,
    });
    const verifiedOwnerTestPath = d.mode === 'live' && (managedBdoRouting
      ? !!(bdoVoiceAdmin && managedBdoVoice?.verifyOpenAi)
      : setup.openAiReady && setup.providerFor() === 'openai');
    const ownerTest = verifiedOwnerTestPath
      ? createBdoOwnerTestRoute({ enabled: bdoVoiceEnv.BDO_VOICE_OWNER_SEND_TEST_ENABLED === '1',
        ownerCaller:bdoVoiceEnv.BDO_OWNER_TEST_CALLER, emailRecipient:bdoVoiceEnv.BDO_OWNER_TEST_EMAIL,
        authToken:bdoVoiceEnv.BDO_VOICE_SITE_LINK_TOKEN ?? bdoVoiceEnv.BDO_VOICE_ADMIN_TOKEN, clock:d.clock }) : null;
    const incoming = createOpenAiInbound({
      enabled: managedBdoRouting ? !!managedBdoVoice?.verifyOpenAi : setup.openAiReady,
      apiKey: managedBdoRouting ? undefined : setup.key, keyFromAuthorization:managedBdoRouting,
      verifyWebhook: managedBdoRouting ? managedBdoVoice?.verifyOpenAi : setup.verifyWebhook,
      authorizeIncoming: managedBdoRouting ? (data, { callId }) => {
        const auth=managedBdoVoice?.bindIncoming('openai',data,callId).auth;
        if(auth)staff?.bind(data,callId,auth.caller);
        return auth;
      } : setup.authorizeIncoming,
      clock:d.clock, fetchImpl:d.bdoOpenAiFetch, openSocket:d.bdoOpenAiSocket,
      prepareCall: async ({ caller, tenant }, { callId }) => {
        const afterHours = !inHours(tenant.hours, now());
        const known = knownCallerFor(tenant, caller);
        const { buildInstructions, returningCallerFor, last4, welcomeBack, toolDetail } = require('./xai');
        const returning = returningCallerFor(tenant, caller, d.newsletter, await bdoSiteProfile(tenant, caller, bdoSite));
        const greeting = known
          ? (returning?.firstName ? `Hi ${returning.firstName}, how can I help you?` : known.greeting || `Hi ${known.name}, how can I help you?`)
          : returning ? welcomeBack(returning, tenant) : tenant.disclosure.replace('{name}', tenant.name);
        const callControl = createOpenAiCallControl({ apiKey:managedBdoRouting ? undefined : setup.key, fetchImpl:d.bdoOpenAiFetch });
        if(managedBdoRouting){
          const refer=callControl.refer;
          callControl.refer=(id,target)=>staff?.requestRefer(id,target,refer) ?? {ok:false,status:0,reason:'staff_transfer_unavailable'};
        }
        const deliveryTools=ownerTest && require('./bdo-owner-test-dispatch').createBdoTestDispatch({
          tenant, caller, callId, ownerPhone:bdoVoiceEnv.BDO_OWNER_TEST_CALLER, ownerEmail:bdoVoiceEnv.BDO_OWNER_TEST_EMAIL,
          deps:{...d,log},
        });
        const testSetup = ownerTest?.forCall({ tenant, caller, callId, deliveryTools,
          smsReady:d.bdoOwnerDeliveryReady?.(tenant,'sms')===true,
          emailReady:d.bdoOwnerDeliveryReady?.(tenant,'email')===true });
        const configuredCap = bdoVoiceEnv.BDO_OPENAI_MAX_CALL_SECONDS;
        const capNumber = Number(configuredCap);
        const maxSeconds = configuredCap != null && configuredCap !== '' && Number.isFinite(capNumber) && capNumber > 0
          ? Math.min(900, Math.max(1, capNumber))
          : Math.min(Number(tenant.max_call_seconds) || 120, 120);
        // OpenAI writes categorized, tenant-scoped follow-up only; the native Tools
        // path must not also archive raw lookup questions for this voice session.
        const followups = require('./bdo-voice-followups').createVoiceFollowups({
          tenant, eventsFile:owner.files.events, gapsFile:d.kbGapFile, now,
        });
        const tools = owner.wrapTools(tenant, caller, toolsFor(tenant, callControl, null));
        const reporting = { onTool:followups?.observe, onEnd:followups?.finish };
        if (testSetup) {
          return { afterHours, instructions:'Best Deal On phone assistant.', useToolsDerivedInstructions:true,
            voice: 'marin', greeting, ...testSetup, ...reporting, onEnd:(...args) => { try { return testSetup.onEnd?.(...args); } finally { followups?.finish(); } }, callControl, tools, maxSeconds, toolDetail };
        }
        return { afterHours, callControl, tools:followups?.wrap(tools) || tools, ...reporting, maxSeconds, toolDetail, voice: 'marin', greeting,
          instructions: buildInstructions(tenant, { afterHours, callerLast4: last4(caller), known, returning }) +
            ' If the caller explicitly requests an action or review of feedback and it remains unresolved, call note_voice_followup with only its category. Do not claim that this schedules contact.' };
      },
      onError: (phase) => log('bdo.voice_pilot_error', { phase }),
      onDiagnostic: fields => log('bdo.openai_owner_delivery',fields),
    });
    return { router, incoming, ownerTest, staff, isStaffTransferCallback };
  })();

  async function twilioStatus(req, res) {
    const { params, tenant, ok } = await readTwilio(req);
    if (!ok) { log('twilio.webhook_rejected', { route: 'sms_status' }); res.writeHead(403); return res.end(); }
    log('sms.status', { tenant: tenant.id, sid: params.MessageSid || null, status: params.MessageStatus || null, error_code: params.ErrorCode || null });
    res.writeHead(204); res.end();
  }

  async function voice(req, res) {
    const { params, tenant, ok } = await readTwilio(req);
    if (!ok) { log('twilio.webhook_rejected', { route: 'voice' }); res.writeHead(403); return res.end(); }
    log('voice.fallback', { tenant: tenant.id, call: params.CallSid || null, from: fp(normNumber(params.From)), afterHours: !inHours(tenant.hours, now()) });
    res.writeHead(200, { 'content-type': 'text/xml' }); res.end(voiceTwiml(tenant));
  }

  async function recording(req, res) {
    const { params, tenant, ok } = await readTwilio(req);
    if (!ok) { log('twilio.webhook_rejected', { route: 'recording' }); res.writeHead(403); return res.end(); }
    const caller = normNumber(params.From);
    log('voicemail.saved', { tenant: tenant.id, call: params.CallSid || null, recording: params.RecordingSid || null, from: fp(caller) });
    await notify(tenant, { kind: 'voicemail', from: caller, call: params.CallSid || null, recording: params.RecordingSid || null, at: new Date().toISOString() });
    res.writeHead(200, { 'content-type': 'text/xml' });
    res.end(`<?xml version="1.0" encoding="UTF-8"?><Response><Say>Thank you. Your message was saved for ${xmlEscape(tenant.name)}.</Say><Hangup/></Response>`);
  }

  // Keyword replies go back inline. Everything else gets empty TwiML at once (Twilio gives up after ~15 s) and the
  // model answer is sent afterwards through the tenant's SMS transport, with the same guard and archive.
  const smsJobs = new Set();
  async function twilioSms(req, res) {
    const { params, tenant, ok } = await readTwilio(req);
    if (!ok) { log('twilio.webhook_rejected', { route: 'sms' }); res.writeHead(403); return res.end(); }
    const from = normNumber(params.From); const text = String(params.Body || '').trim();
    if (d.sentMessages) { try { d.sentMessages.addInbound({ tenant: tenant.id, call: smsConvoId(from, +now()), from, text: text.slice(0, 1000) }); } catch { /* never block a reply */ } }
    const quick = quickSmsReply({ tenant, from, text, consent: d.consent, log, newsletter: d.newsletter, memory: smsMemory });
    if (quick != null) { log('sms.replied', { tenant: tenant.id, from: fp(from), chars: quick.length }); res.writeHead(200, { 'content-type': 'text/xml' }); return res.end(twiml(quick)); }
    if (isSalesPitch(text, { tenant, newsletter: d.newsletter, from })) {
      log('sms.held', { tenant: tenant.id, from: fp(from), reason: 'sales_pitch' });
      if (notify) { try { await notify(tenant, { kind: 'sms_held_sales_pitch', from, preview: text.slice(0, 400), at: new Date().toISOString() }); } catch { /* never break the webhook */ } }
      res.writeHead(200, { 'content-type': 'text/xml' }); return res.end(twiml(''));
    }
    // Texting off (no approved A2P campaign yet): keywords above still answer; nothing else gets an AI reply, a hold text or any outbound SMS.
    if (!tenant.sms_enabled) { log('sms.ignored_texting_off', { tenant: tenant.id, from: fp(from) }); res.writeHead(200, { 'content-type': 'text/xml' }); return res.end(twiml('')); }
    res.writeHead(200, { 'content-type': 'text/xml' }); res.end(twiml(''));
    const instructions = buildSmsInstructions(tenant, { known: knownCallerFor(tenant, from), returning: returningCallerFor(tenant, from, d.newsletter) });
    const archive = d.sentMessages ? (r) => d.sentMessages.add(r) : null;
    const send = async (body) => { const r = await sendCustomerSms({ tenant, transport: d.smsFor(tenant), consent: d.consent, to: from, body, log }); if (!r.ok) throw new Error(r.reason); return r; };
    let done = false; const holdMs = d.smsHoldMs ?? 4000;
    const hold = holdMs > 0 ? setTimeout(() => { if (!done) send('Looking that up\u2026').catch(() => {}); }, holdMs) : null;
    const t0 = Date.now();
    const job = answerSms({ tenant, from, text, toolsFor: smsToolsFor, brain: d.brain, instructions, log, memory: smsMemory, archive, deliver: (b) => { done = true; if (hold) clearTimeout(hold); return send(b); }, now: () => +now(), brainTimeoutMs: d.smsBrainTimeoutMs })
      .then((reply) => log('sms.replied', { tenant: tenant.id, from: fp(from), chars: reply.length, ms: Date.now() - t0, async: true }))
      .catch((e) => log('sms.async_error', { tenant: tenant.id, from: fp(from), err_type: e.name || 'Error', err: String(e.message || '').slice(0, 120) }))
      .finally(() => { done = true; if (hold) clearTimeout(hold); smsJobs.delete(job); });
    smsJobs.add(job);
  }

  function adminStatus(req, res) {
    if (!isAdmin(req)) return json(res, 401, { error: 'unauthorized' });
    const report = d.readiness ? d.readiness() : { checks: [] };
    const tenants = d.tenants.list().map((t) => ({ id: t.id, sms_enabled: !!t.sms_enabled, shopify: t.shopify ? t.shopify.mode : null, kb: !!(t.kb && (t.kb.dirs || t.kb.collection_id)), numbers: (t.numbers || []).length }));
    return json(res, 200, { ...report, tenants });
  }

  async function admin(req, res, u) {
    if (!isAdmin(req)) return json(res, 401, { error: 'unauthorized' });
    const m = u.pathname.match(/^\/admin\/tenants(?:\/([a-z0-9-]+)(?:\/(status|approvals|config|kb-bundle|sms|owner-pin|owner-briefing))?)?$/);
    if (!m) return json(res, 404, { error: 'not_found' });
    if (req.method === 'POST' && !m[1]) {
      const t = JSON.parse(await readBody(req)); t.numbers = t.numbers || []; t.sms_enabled = false; // texting only after A2P approval
      const created = d.tenants.add(t); d.tenants.save(created); log('tenant.created', { tenant: created.id });
      return json(res, 201, { tenant: created.id, status: ob.onboardingStatus(created) });
    }
    const t = m[1] && d.tenants.get(m[1]); if (!t) return json(res, 404, { error: 'not_found' });
    if (req.method === 'PATCH' && !m[2]) {
      // Content fields only. Numbers, secrets, payments and texting are not editable here (texting waits for A2P).
      const body = JSON.parse(await readBody(req)); const ALLOWED = ['link_allowlist', 'keyterms', 'extra_instructions', 'website', 'kb', 'sar_lookup', 'hours', 'transfer_target', 'owner_email', 'voice', 'disclosure', 'blocked_topics', 'shopify', 'order_lookup_enabled', 'known_callers', 'support_email', 'email_enabled', 'instant_link_reply', 'returning_caller_greeting', 'owner_briefing', 'transfer_hours_only', 'bizinator_phone'];
      const bad = Object.keys(body).filter((k) => !ALLOWED.includes(k)); if (bad.length) return json(res, 400, { error: 'field_not_editable', fields: bad });
      if ('email_enabled' in body && typeof body.email_enabled !== 'boolean') return json(res, 400, { error: 'invalid', detail: ['email_enabled must be boolean'] });
      if ('returning_caller_greeting' in body && typeof body.returning_caller_greeting !== 'boolean') return json(res, 400, { error: 'invalid', detail: ['returning_caller_greeting must be boolean'] });
      if ('instant_link_reply' in body && typeof body.instant_link_reply !== 'boolean') return json(res, 400, { error: 'invalid', detail: ['instant_link_reply must be boolean'] });
      if ('order_lookup_enabled' in body && typeof body.order_lookup_enabled !== 'boolean') return json(res, 400, { error: 'invalid', detail: ['order_lookup_enabled must be boolean'] });
      if ('owner_briefing' in body) { const oe = owner.validate(body.owner_briefing); if (oe.length) return json(res, 400, { error: 'invalid', detail: oe }); }
      if ('shopify' in body && !validShopifyPatch(body.shopify)) return json(res, 400, { error: 'invalid', detail: ['shopify: {shop, mode: public|storefront, public_domain?, admin_shop?: *.myshopify.com} only'] });
      const next = { ...t, ...body };
      const errs = require('./tenants').validateTenant(next); if (errs.length) return json(res, 400, { error: 'invalid', detail: errs });
      if (typeof next.extra_instructions === 'string' && next.extra_instructions.length > 12000) return json(res, 400, { error: 'extra_instructions_too_long' });
      Object.assign(t, body); d.tenants.save(t); d.kbReset && d.kbReset(t.id); log('tenant.updated', { tenant: t.id, fields: Object.keys(body) });
      return json(res, 200, { tenant: t.id, updated: Object.keys(body), status: ob.onboardingStatus(t) });
    }
    if (m[2] === 'sms') {
      // Admin token only. Texting on/off, separate from content PATCH. Turning on requires the tenant's number
      // and an A2P Messaging Service whose sender pool contains that number. Email is untouched.
      if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
      let body; try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'invalid_json' }); }
      if (typeof body.enabled !== 'boolean') return json(res, 400, { error: 'invalid', detail: ['enabled must be boolean'] });
      const r = await setSms(t, body.enabled, body.messaging_service_sid); return json(res, r.code, r.body);
    }
    if (m[2] === 'kb-bundle') {
      // Admin token only. Uploads the full Second Brain KB export; John approves each upload like a deploy.
      if (req.method !== 'PUT' || !d.kbBundleDir) return json(res, 405, { error: 'method_not_allowed' });
      const kbb = require('./kbbundle');
      try { const r = kbb.installBundle(await kbb.readRaw(req), d.kbBundleDir, t.id, t.brand ? { allowDomains: require('./brand').brandFor(t).kb_allow_domains, teamName: t.brand.team_name } : {}); d.kbReset && d.kbReset(t.id); log('kb.bundle_installed', { tenant: t.id, pages: r.pages }); return json(res, 200, { tenant: t.id, pages: r.pages, version: r.version, generated: r.generated }); }
      catch (e) { return json(res, e.status || 400, { error: 'bundle_rejected', detail: String(e.message).slice(0, 200) }); }
    }
    if (m[2] === 'owner-pin' || m[2] === 'owner-briefing') return await owner.admin(req, res, t, m[2], json);
    if (m[2] === 'approvals') return json(res, 200, { approvals: approvals.list(t.id) });
    if (m[2] === 'config') { const { secrets, ...rest } = t; return json(res, 200, { tenant: t.id, config: { ...rest, secrets: Object.keys(secrets || {}) } }); } // read-only; secret refs by name only
    return json(res, 200, { tenant: t.id, status: ob.onboardingStatus(t) });
  }

  async function connect(req, res, u) {
    const q = Object.fromEntries(u.searchParams);
    if (u.pathname === '/connect/shopify/start') {
      if (!isAdmin(req) && !q.token) return json(res, 401, { error: 'unauthorized' });
      const t = d.tenants.get(q.tenant); if (!t) return json(res, 404, { error: 'not_found' });
      const url = ob.shopifyAuthorizeUrl({ shop: q.shop, clientId: d.shopifyApp.clientId, redirectUri: d.publicBaseUrl + '/connect/shopify/callback', state: ob.makeState(d.stateSecret, t.id, 'shopify') });
      res.writeHead(302, { location: url }); return res.end();
    }
    if (u.pathname === '/connect/shopify/callback') {
      const st = ob.readState(d.stateSecret, q.state, 'shopify');
      if (!st || !ob.shopifyCallbackValid(q, d.shopifyApp.secret) || !/^[a-z0-9-]+\.myshopify\.com$/.test(q.shop || '')) return json(res, 400, { error: 'invalid_callback' });
      const t = d.tenants.get(st.t);
      const tok = await d.exchange('shopify', { shop: q.shop, code: q.code });
      t.shopify = { shop: q.shop, mode: 'storefront', public_domain: t.shopify?.public_domain || null };
      t.secrets = { ...(t.secrets || {}), shopify_storefront_token: d.secrets.put(t.id, 'shopify_storefront_token', tok.storefront_token) };
      d.tenants.save(t); log('connect.shopify', { tenant: t.id, token: fp(tok.storefront_token) });
      return json(res, 200, { connected: 'shopify', tenant: t.id });
    }
    if (u.pathname === '/connect/twilio/start') {
      const t = d.tenants.get(q.tenant); if (!t || !isAdmin(req)) return json(res, 401, { error: 'unauthorized' });
      res.writeHead(302, { location: `https://www.twilio.com/authorize/${encodeURIComponent(d.twilioConnectAppSid || 'CN_not_configured')}?state=${encodeURIComponent(ob.makeState(d.stateSecret, t.id, 'twilio'))}` }); return res.end();
    }
    if (u.pathname === '/connect/twilio/callback') {
      const st = ob.readState(d.stateSecret, q.state, 'twilio');
      if (!st || !/^AC[0-9a-f]{32}$/.test(q.AccountSid || '')) return json(res, 400, { error: 'invalid_callback' });
      const t = d.tenants.get(st.t); t.twilio = { account_sid: q.AccountSid, via: 'twilio_connect' }; d.tenants.save(t);
      log('connect.twilio', { tenant: t.id, account: fp(q.AccountSid) });
      return json(res, 200, { connected: 'twilio', tenant: t.id });
    }
    return json(res, 404, { error: 'not_found' });
  }

  // Legal pages: a single-tenant service whose tenant has a brand block (callbots-bdo) shows that brand's text;
  // otherwise (RF Safe / callbots.org) the original pages, unchanged.
  function legalTenant() { try { const l = d.tenants.list(); return l.length === 1 && l[0].brand ? l[0] : null; } catch { return null; } }

  // Newsletter double opt-in. GET shows a button only (link scanners never confirm); POST records.
  async function newsletterRoute(req, res, u) {
    const nlp = require('./newsletter'); const nl = d.newsletter; const { rebrand, brandFor, addrOf } = require('./brand');
    // Tenant for wording: the signed token's tenant; before a token is verified, the only tenant on a single-tenant
    // service (callbots-bdo). Tenants without a brand block (RF Safe) get the original text byte-for-byte.
    const soleTenant = () => { try { const l = d.tenants.list(); return l.length === 1 ? l[0] : null; } catch { return null; } };
    const tenantOf = (o) => (o && o.t && d.tenants.get(o.t)) || soleTenant();
    const brandText = (html, t) => (t && t.brand ? rebrand(html, t).replace(/support@quantaxtechnology\.com/g, addrOf(brandFor(t).email_from)) : html);
    const page = (code, body) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'same-origin' }); res.end(body); };
    const unsub = u.pathname.endsWith('/unsubscribe'); const action = unsub ? 'unsub' : 'sub';
    if (!nl) return page(503, brandText(nlp.page('Not available', '<p>The newsletter is not available right now.</p>'), soleTenant()));
    if (req.method === 'GET') {
      const tok = u.searchParams.get('t') || ''; const g = nl.verify(tok, action); const gt = tenantOf(g); if (!g) return page(400, brandText(nlp.page('Link expired or invalid', '<p>This link is invalid or has expired. Ask for a new one on your next call, or email support@quantaxtechnology.com.</p>'), gt));
      return page(200, brandText(unsub ? nlp.formPage({ title: 'Unsubscribe', text: "Press the button to stop receiving RF Safe's monthly newsletter.", button: 'Unsubscribe me', action: '/newsletter/unsubscribe', tok }) : nlp.formPage({ title: 'Confirm your subscription', text: "Press the button to confirm you want RF Safe's monthly newsletter. You can unsubscribe at any time.", button: 'Confirm my newsletter subscription', action: '/newsletter/confirm', tok }), gt));
    }
    if (req.method === 'POST') {
      const tok = new URLSearchParams(await readBody(req, 8192)).get('t') || u.searchParams.get('t') || '';
      const o = nl.verify(tok, action); const pt = tenantOf(o); if (!o) return page(400, brandText(nlp.page('Link expired or invalid', '<p>This link is invalid or has expired.</p>'), pt));
      nl.record(o, unsub ? 'unsubscribed' : 'confirmed', unsub ? {} : { ip: clientIp(req), ua: req.headers['user-agent'] || '' }); log(unsub ? 'newsletter.unsubscribed' : 'newsletter.confirmed', { tenant: o.t, to: fp(o.e) });
      return page(200, brandText(unsub ? nlp.page('You are unsubscribed', "<p>You will not receive RF Safe's newsletter. Thank you.</p>") : nlp.page('Thank you!', "<p>You are subscribed to RF Safe's monthly newsletter. Every issue has an unsubscribe link.</p>"), pt));
    }
    return json(res, 405, { error: 'method_not_allowed' });
  }

  // Shared texting on/off (API and dashboard). Turning on requires the tenant's E.164 number in the A2P
  // Messaging Service sender pool. Email is untouched. Never called at tenant creation.
  async function setSms(t, enabled, msidIn) {
    if (!enabled) { t.sms_enabled = false; d.tenants.save(t); log('tenant.sms', { tenant: t.id, enabled: false }); return { code: 200, body: { tenant: t.id, sms_enabled: false, email_enabled: !!t.email_enabled } }; }
    const msid = msidIn || (t.twilio && t.twilio.messaging_service_sid);
    if (!Array.isArray(t.numbers) || !/^\+1\d{10}$/.test(t.numbers[0] || '')) return { code: 409, body: { error: 'no_number', detail: 'tenant has no E.164 number set' } };
    if (!/^MG[0-9a-f]{32}$/.test(msid || '')) return { code: 400, body: { error: 'invalid', detail: ['messaging_service_sid must be MG + 32 hex'] } };
    let pool; try { pool = await d.smsFor(t).senderPool(msid); } catch (e) { return { code: 502, body: { error: 'pool_check_failed', detail: String(e.message).slice(0, 100) } }; }
    if (!pool.includes(t.numbers[0])) return { code: 409, body: { error: 'number_not_in_sender_pool' } };
    t.twilio = { ...(t.twilio || {}), messaging_service_sid: msid }; t.sms_enabled = true; d.tenants.save(t);
    log('tenant.sms', { tenant: t.id, enabled: true });
    return { code: 200, body: { tenant: t.id, sms_enabled: true, email_enabled: !!t.email_enabled, messaging_service_sid: msid } };
  }
  const CH_ERR = { no_number: 'This line has no phone number set, so texting cannot be turned on.', invalid: 'No approved texting (A2P) Messaging Service is set for this line, so texting cannot be turned on.', pool_check_failed: 'Could not reach Twilio to confirm the number is approved for texting. Texting was not changed; try again shortly.', number_not_in_sender_pool: 'Twilio says this number is not in the approved texting group, so texting stays off.' };
  const channelLog = [];
  function logChannel(ev) { const e = { at: new Date(now().getTime ? now().getTime() : Date.now()).toISOString(), ...ev }; channelLog.push(e); if (channelLog.length > 200) channelLog.shift(); if (d.channelLogFile) { try { require('fs').appendFileSync(d.channelLogFile, JSON.stringify(e) + '\n'); } catch { /* ignore */ } } }
  function readChannelLog() { return d.channelLogFile ? readGaps(d.channelLogFile) : channelLog.slice(); }

  // ---- Admin dashboard (session cookie via one-time email link; Bearer token still works for CSVs) ----
  function clientIp(req) { const x = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(); return x || (req.socket && req.socket.remoteAddress) || ''; }
  const SEC_HEADERS = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" };
  const SC = 'HttpOnly; Secure; SameSite=Strict; Path=/admin';
  function adminUiSend(res, code, body, extra = {}, cookies = []) { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS, ...extra, ...(cookies.length ? { 'set-cookie': cookies } : {}) }); res.end(body); }
  // Origin check (the CSRF token is always required as well). Accept an Origin matching this host or PUBLIC_BASE_URL.
  // A missing Origin, or "null" (sent by Chrome/Brave when the page's Referrer-Policy is no-referrer, or by privacy
  // settings), is accepted because the SameSite=Strict double-submit CSRF cookie+token must still match;
  // an explicit cross-site Sec-Fetch-Site is always rejected.
  function sameOrigin(req) {
    if (String(req.headers['sec-fetch-site'] || '') === 'cross-site') return false;
    const o = req.headers.origin; if (!o || o === 'null') return true;
    let oh; try { oh = new URL(o); } catch { return false; }
    const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    if (d.publicBaseUrl) { try { if (oh.origin === new URL(d.publicBaseUrl).origin) return true; } catch {} }
    return oh.host === req.headers.host && (!fwdProto || oh.protocol === fwdProto + ':');
  }
  // Pre-session CSRF: double-submit cookie. Session CSRF: HMAC bound to the session id.
  function preCsrf(req) { const c = adm.parseCookies(req.headers.cookie).pa_csrf; return c && /^[A-Za-z0-9_-]{20,}$/.test(c) ? { tok: c, set: [] } : (() => { const t = require('crypto').randomBytes(24).toString('base64url'); return { tok: t, set: [`pa_csrf=${t}; ${SC}; Max-Age=3600`] }; })(); }
  // Never log query strings or token-like values.
  function redactSecrets(v) { return String(v == null ? '' : v).replace(/([?&#;\s]|^)(t|tok|token|pin|code|secret|key|sig|signature|password)=[^&#\s"']*/gi, '$1$2=[redacted]'); }
  async function adminUi(req, res, u) {
    const auth = d.adminAuth; if (!auth) return json(res, 503, { error: 'admin_unavailable' });
    const cookies = adm.parseCookies(req.headers.cookie);
    const sess = auth.session(cookies.pa_admin);
    const p = u.pathname;
    const form = async () => (req.method === 'POST' ? Object.fromEntries(new URLSearchParams(await readBody(req, 8192))) : {});
    if (p === '/admin/mail') {
      if (!sess) return adminUiSend(res, 303, '', { location: '/admin/login' });
      return adminUiSend(res, 303, '', { location: '/mail' }, [`mail_session=${cookies.pa_admin}; HttpOnly; Secure; SameSite=Strict; Path=/mail; Max-Age=${adm.SESSION_MS / 1000}`]);
    }
    if (p === '/admin/login') {
      if (req.method === 'GET') { const c = preCsrf(req); return adminUiSend(res, 200, adm.loginPage(c.tok), {}, c.set); }
      if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
      const f = await form();
      if (!sameOrigin(req) || !cookies.pa_csrf || !f.csrf || !safeEq(f.csrf, cookies.pa_csrf)) return adminUiSend(res, 403, adm.msgPage('Request blocked', 'Please reload the sign-in page and try again.'));
      const tok = auth.issueLink();
      if (!tok) { log('admin.login_rate_limited', {}); return adminUiSend(res, 429, adm.msgPage('Too many sign-in links', 'Three links were already sent in the last 15 minutes. Use one of those or try again later.')); }
      const link = (d.publicBaseUrl || '').replace(/\/$/, '') + '/admin/auth#t=' + tok;
      const text = `Someone asked to sign in to the CallBots admin dashboard.\n\nSign in (works once, expires in 15 minutes):\n${link}\n\nIf this was not you, ignore this email.`;
      const html = `<p>Someone asked to sign in to the CallBots admin dashboard.</p><p><a href="${link}" style="display:inline-block;padding:10px 16px;background:#0b5;color:#fff;text-decoration:none;border-radius:6px">Open the sign-in page</a></p><p>The link works once and expires in 15 minutes. If this was not you, ignore this email.</p>`;
      let r; try { r = await d.emailFor(null).send({ to: auth.email, subject: 'Your callbots.org admin sign-in link', text, html }); } catch (e) { r = { ok: false, reason: e.message }; }
      log('admin.login_link', { ok: !!(r && r.ok), reason: r && !r.ok ? r.reason : undefined });
      if (r && r.ok) { const nonce = require('crypto').randomBytes(16).toString('base64'); return adminUiSend(res, 200, adm.sentPage(cookies.pa_csrf, nonce, auth.email), { 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'` }); }
      return adminUiSend(res, r && r.ok ? 200 : 502, r && r.ok ? adm.msgPage('Check the admin inbox', 'A sign-in link was sent to the admin email address. It works once and expires in 15 minutes.') : adm.msgPage('Could not send', 'The sign-in email could not be sent. Try again shortly.'));
    }
    if (p === '/admin/auth') {
      // Token travels in the URL fragment (#t=), which browsers never send, so it can't land in edge/access logs. A legacy ?t= link is never verified or consumed here.
      if (req.method === 'GET') { if (u.search) return adminUiSend(res, 400, adm.msgPage('Link expired or used', 'This sign-in link is no longer valid. Request a new one.')); const c = preCsrf(req); const nonce = require('crypto').randomBytes(16).toString('base64'); return adminUiSend(res, 200, adm.authPage(c.tok, nonce), { 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'` }, c.set); }
      if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
      const f = await form();
      if (!sameOrigin(req) || !cookies.pa_csrf || !f.csrf || !safeEq(f.csrf, cookies.pa_csrf)) return adminUiSend(res, 403, adm.msgPage('Request blocked', 'Open the link from the email again and press Sign in.'));
      if (!auth.consumeLink(f.t)) { log('admin.login_failed', {}); return adminUiSend(res, 400, adm.msgPage('Link expired or used', 'This sign-in link is invalid, used, or expired. Request a new one.')); }
      log('admin.login', { ip: fp(clientIp(req)) });
      return adminUiSend(res, 303, '', { location: '/admin' }, [`pa_admin=${auth.newSession()}; ${SC}; Max-Age=${adm.SESSION_MS / 1000}`, `pa_csrf=; ${SC}; Max-Age=0`]);
    }
    if (p === '/admin/logout') {
      if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
      const f = await form();
      if (!sess || !sameOrigin(req) || !f.csrf || !safeEq(f.csrf, auth.csrfFor(sess.sid))) return adminUiSend(res, 403, adm.msgPage('Request blocked', 'Reload the dashboard and try again.'));
      auth.revoke(sess.sid); log('admin.logout', {});
      return adminUiSend(res, 303, '', { location: '/admin/login' }, [`pa_admin=; ${SC}; Max-Age=0`]);
    }
    if (p === '/admin/channels') {
      if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
      const f = await form();
      if (!sess || !sameOrigin(req) || !f.csrf || !safeEq(f.csrf, auth.csrfFor(sess.sid))) return adminUiSend(res, 403, adm.msgPage('Request blocked', 'Reload the dashboard and try again.'));
      const t = d.tenants.get(String(f.tenant || '')); const ch = f.channel; const on = f.enabled === 'on' ? true : f.enabled === 'off' ? false : null;
      const back = (msg) => adminUiSend(res, 303, '', { location: '/admin' + (msg ? '?err=' + encodeURIComponent(msg) : '') });
      if (!t || !['sms', 'email', 'instant'].includes(ch) || on === null) return back('Unknown line or setting. Reload the dashboard and try again.');
      // Texts: send instantly (instant_link_reply) or hold for review (approval queue). Recipient/allowlist/per-call limits unchanged.
      if (ch === 'instant') { t.instant_link_reply = on; if (!on) t.approval_mode = true; d.tenants.save(t); log('tenant.instant_texts', { tenant: t.id, enabled: on }); logChannel({ tenant: t.id, channel: 'instant', enabled: on, ok: true }); return back(); }
      if (ch === 'email') { t.email_enabled = on; d.tenants.save(t); log('tenant.email', { tenant: t.id, enabled: on }); logChannel({ tenant: t.id, channel: 'email', enabled: on, ok: true }); return back(); }
      let r; try { r = await setSms(t, on); } catch (e) { r = { code: 500, body: { error: 'save_failed' } }; }
      if (r.code !== 200) { const msg = CH_ERR[r.body.error] || 'Texting could not be changed. Try again shortly.'; logChannel({ tenant: t.id, channel: 'sms', enabled: on, ok: false, error: r.body.error }); return back(msg); }
      logChannel({ tenant: t.id, channel: 'sms', enabled: on, ok: true }); return back();
    }
    if (p === '/admin/outbound' || p.startsWith('/admin/outbound/')) {
      const OB = require('./owner/outbound'); const { PinStore } = require('./owner/pin');
      if (!sess) return req.method === 'GET' && /text\/html/.test(req.headers.accept || '') ? adminUiSend(res, 303, '', { location: '/admin/login' }) : json(res, 401, { error: 'unauthorized' });
      const list = d.tenants.list(); const pick = (id) => list.find((x) => x.id === id) || list[0];
      const back = (t, qs) => adminUiSend(res, 303, '', { location: '/admin/outbound?t=' + encodeURIComponent(t ? t.id : '') + (qs ? '&' + qs : '') });
      const E = (m) => 'err=' + encodeURIComponent(m); const M = (m) => 'msg=' + encodeURIComponent(m);
      const csrf = auth.csrfFor(sess.sid); const who = 'admin session ' + fp(sess.sid);
      const render = (t, extra = {}) => {
        const tz = require('./owner/config').settings(t).timezone; const today = require('./owner/config').localParts(now(), tz).date;
        const dq = String(u.searchParams.get('date') || ''); const date = OB.DATE.test(dq) && dq <= today ? dq : today;
        const nonce = require('crypto').randomBytes(16).toString('base64');
        const body = OB.page({ csrf, nonce, tenants: list, t, date, today, unanswered: owner.unansweredFor(t, date), preview: owner.briefingPreview(t), calls: owner.recentCalls(t), pinSet: owner.pins.has(t.id), audit: owner.auditLog(t), msg: (u.searchParams.get('msg') || '').slice(0, 100), err: (u.searchParams.get('err') || '').slice(0, 300), ...extra });
        return adminUiSend(res, 200, adm.shell('Outbound', body));
      };
      if (req.method === 'GET' && p === '/admin/outbound') { const t = pick(String(u.searchParams.get('t') || '')); if (!t) return json(res, 404, { error: 'no_tenant' }); return render(t); }
      if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
      const f = await form();
      if (!sameOrigin(req) || !f.csrf || !safeEq(f.csrf, csrf)) return adminUiSend(res, 403, adm.msgPage('Request blocked', 'Reload the outbound page and try again.'));
      const t = pick(String(f.t || '')); if (!t) return json(res, 404, { error: 'no_tenant' });
      const act = p.slice('/admin/outbound/'.length);
      if (act === 'pin') {
        if (!PinStore.valid(f.pin)) return back(t, E('The PIN must be 4 to 8 digits.'));
        if (String(f.pin) !== String(f.pin_confirm || '')) return back(t, E('The two PINs did not match.'));
        owner.setPin(t, String(f.pin), who); log('admin.owner_pin', { tenant: t.id }); return back(t, M('PIN saved.'));
      }
      if (act === 'settings') {
        const r = OB.parseSettings(f, t.owner_briefing || {}); if (r.errors) return back(t, E(r.errors.join('; ')));
        t.owner_briefing = r.patch; d.tenants.save(t); owner.auditAdmin(t, 'settings_saved', { by: who, enabled: r.patch.enabled, voice: r.patch.voice }); log('admin.owner_settings', { tenant: t.id }); return back(t, M('Settings saved.'));
      }
      if (act === 'test-call') {
        const C = require('./owner/config'); const to = String(f.to || '');
        if (!C.isOwner(t, to)) return back(t, E('Test calls can only go to an owner number.'));
        if (f.confirm !== 'yes') return render(t, { confirmCall: to });
        if (!C.enabled(t)) return back(t, E('Turn the owner briefing on first.'));
        if (!owner.pins.has(t.id)) return back(t, E('Set a PIN first.'));
        const r = await owner.testCall(t, to, who); return back(t, r.ok ? M('Test call placed.') : E('The call could not be placed (' + (r.error || 'error') + ').'));
      }
      return json(res, 404, { error: 'not_found' });
    }
    if (p === '/admin/subscribers' || p.startsWith('/admin/subscribers/')) {
      const S = require('./subscribers'); const path = require('path');
      if (!d.newsletterFile) return json(res, 503, { error: 'not_available' });
      const dir = path.dirname(d.newsletterFile);
      const subs = new S.Subscribers({ file: d.newsletterFile, auditFile: path.join(dir, 'subscriber-audit.jsonl'), suppressionFile: path.join(dir, 'subscriber-suppression.jsonl'), now: () => (now().getTime ? now().getTime() : Date.now()) });
      const back = (qs) => adminUiSend(res, 303, '', { location: '/admin/subscribers' + (qs ? '?' + qs : '') });
      if (req.method === 'POST') {
        const f = await form();
        if (!sess || !sameOrigin(req) || !f.csrf || !safeEq(f.csrf, auth.csrfFor(sess.sid))) return adminUiSend(res, 403, adm.msgPage('Request blocked', 'Reload the subscribers page and try again.'));
        const who = 'admin session ' + fp(sess.sid); const act = p.slice('/admin/subscribers/'.length); let r;
        if (act === 'edit') r = subs.edit(String(f.key || ''), { name: f.name ?? null, email: f.email ?? null, phone: f.phone ?? null }, who);
        else if (act === 'unsubscribe') r = subs.unsubscribe(String(f.key || ''), f.channel, who);
        else if (act === 'merge') r = f.from ? subs.merge(String(f.into || ''), String(f.from), who) : { ok: false, error: 'cannot_merge' };
        else if (act === 'delete') {
          if (f.confirm !== 'yes') { const row = subs.get(String(f.key || '')); return row ? adminUiSend(res, 200, adm.shell('Delete entry', S.confirmDeletePage({ csrf: f.csrf, r: row }))) : back('err=' + encodeURIComponent(S.MSG.not_found)); }
          r = subs.remove(String(f.key || ''), who);
        } else return json(res, 404, { error: 'not_found' });
        log('admin.subscribers', { action: act, ok: !!r.ok, error: r.ok ? undefined : r.error });
        return back(r.ok ? 'msg=' + encodeURIComponent({ edit: 'Saved.', unsubscribe: 'Channel turned off.', merge: 'Entries merged.', delete: 'Entry deleted.' }[act]) : 'err=' + encodeURIComponent(S.MSG[r.error] || 'Could not save that change.'));
      }
      if (req.method !== 'GET' || p !== '/admin/subscribers') return json(res, 405, { error: 'method_not_allowed' });
      if (!sess && !isAdmin(req)) return /text\/html/.test(req.headers.accept || '') ? adminUiSend(res, 303, '', { location: '/admin/login' }) : json(res, 401, { error: 'unauthorized' });
      const q = (u.searchParams.get('q') || '').slice(0, 80);
      if (!sess) return json(res, 200, { entries: subs.list(q).map(({ key, ...r }) => r) });
      const nonce = require('crypto').randomBytes(16).toString('base64');
      return adminUiSend(res, 200, adm.shell('Subscribers', S.subscribersPage({ csrf: auth.csrfFor(sess.sid), nonce, rows: subs.list(q), q, msg: (u.searchParams.get('msg') || '').slice(0, 100), err: (u.searchParams.get('err') || '').slice(0, 200), audit: subs.auditLog(30) })), { 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'` });
    }
    // Usage & costs: GET only, admin session only (no Bearer), rate-limited per session. Provider keys stay server-side.
    if (p === '/admin/usage' || p === '/admin/usage.json') {
      const html = p === '/admin/usage';
      if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });
      if (!sess) return html && /text\/html/.test(req.headers.accept || '') ? adminUiSend(res, 303, '', { location: '/admin/login' }) : json(res, 401, { error: 'unauthorized' });
      const US = require('./usagesnapshot'); const stored = d.usageSnapshotFile ? US.load(d.usageSnapshotFile) : null;
      if (!d.usage && !stored) return json(res, 503, { error: 'usage_unavailable' });
      if (!usageLimiter.allow(sess.sid)) { log('admin.usage_rate_limited', {}); return html ? adminUiSend(res, 429, adm.shell('Slow down', '<h1>Too many refreshes</h1><p>Wait a minute and reload. Figures refresh every few minutes anyway.</p>'), { 'retry-after': '60' }) : json(res, 429, { error: 'rate_limited' }); }
      const snap = stored ? US.toPageSnap(stored, now().getTime ? now().getTime() : Date.now()) : await d.usage.snapshot();
      if (!html) { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...SEC_HEADERS }); return res.end(JSON.stringify(snap)); }
      const nonce = require('crypto').randomBytes(16).toString('base64');
      return adminUiSend(res, 200, require('./usagepage').page({ snap, nonce }), { 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'` });
    }
    // Data views: session cookie, or Bearer admin token for scripts.
    if (!sess && !isAdmin(req)) return (p === '/admin' || p === '/admin/messages') && /text\/html/.test(req.headers.accept || '') ? adminUiSend(res, 303, '', { location: '/admin/login' }) : json(res, 401, { error: 'unauthorized' });
    if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });
    const q = { from: /^\d{4}-\d{2}-\d{2}$/.test(u.searchParams.get('from') || '') ? u.searchParams.get('from') : '', to: /^\d{4}-\d{2}-\d{2}$/.test(u.searchParams.get('to') || '') ? u.searchParams.get('to') : '', number: (u.searchParams.get('number') || '').replace(/[^\d+]/g, '').slice(0, 16) };
    const nlRows = d.newsletterFile ? adm.newsletterRows(d.newsletterFile) : [];
    const calls = adm.filterCalls(d.callRecords ? d.callRecords.read() : [], q);
    const csv = (name, body) => { res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name}"`, ...SEC_HEADERS }); res.end(body); };
    if (p === '/admin/newsletter.csv') return csv('newsletter.csv', adm.toCsv(adm.NL_COLS, nlRows));
    if (p === '/admin/kb-gaps.csv') return csv('kb-gaps.csv', adm.toCsv(['at', 'tenant', 'channel', 'reason', 'question'], readGaps(d.kbGapFile)));
    if (p === '/admin/messages' || p === '/admin/messages.csv') {
      const M = require('./messages'); const type = u.searchParams.get('type') === 'email' ? 'email' : 'sms';
      const sm = d.sentMessages; const rows = sm ? sm.list(type) : [];
      if (p === '/admin/messages.csv') return csv(type === 'email' ? 'sent-emails.csv' : 'sent-texts.csv', adm.toCsv(M.MSG_COLS, M.csvRows(rows)));
      const id = (u.searchParams.get('id') || '').slice(0, 80);
      if (id) { const r = rows.find((x) => x.id === id); return r ? adminUiSend(res, 200, M.detailPage({ shell: adm.shell, r, inbound: type === 'sms' && sm ? sm.inbound() : [] })) : adminUiSend(res, 404, adm.shell('Not found', '<h1>Message not found</h1><p><a href="/admin/messages?type=' + type + '">Back</a></p>')); }
      return adminUiSend(res, 200, M.listPage({ shell: adm.shell, channel: type, rows, page: parseInt(u.searchParams.get('page') || '1', 10) || 1 }));
    }
    if (p === '/admin/calls.csv') return csv('calls.csv', adm.toCsv(adm.CALL_COLS, adm.callCsvRows(calls)));
    const nowMs = now().getTime ? now().getTime() : Date.now();
    return adminUiSend(res, 200, adm.dashboard({ csrf: sess ? auth.csrfFor(sess.sid) : '', nl: nlRows, calls, q, now: nowMs, tenants: d.tenants.list(), channelLog: readChannelLog(), err: (u.searchParams.get('err') || '').slice(0, 300) }));
  }
  const ADMIN_UI = new Set(['/admin/mail', '/admin/login', '/admin/auth', '/admin/logout', '/admin/newsletter.csv', '/admin/calls.csv', '/admin/kb-gaps.csv', '/admin/channels', '/admin/messages', '/admin/messages.csv', '/admin/usage', '/admin/usage.json']);
  // Daily usage snapshot push: POST only, Bearer USAGE_SNAPSHOT_SECRET (no session/CSRF), rate-limited per IP.
  // Never logs the body or the secret: status and byte count only.
  const snapLimiter = new (require('./usage').SimpleLimiter)({ max: d.usageSnapshotRateMax || 10, windowMs: 60000 });
  async function usageSnapshotRoute(req, res) {
    const US = require('./usagesnapshot'); let bytes = 0;
    const done = (code, body, extra) => { log('admin.usage_snapshot', { status: code, bytes }); res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...SEC_HEADERS, ...(extra || {}) }); res.end(JSON.stringify(body)); };
    if (req.method !== 'POST') return done(405, { error: 'method_not_allowed' }, { allow: 'POST' });
    const secret = (d.env || process.env).USAGE_SNAPSHOT_SECRET;
    if (!secret) return done(503, { error: 'snapshot_not_configured' });
    if (!snapLimiter.allow(clientIp(req))) return done(429, { error: 'rate_limited' }, { 'retry-after': '60' });
    if (!US.bearerOk(req.headers.authorization, secret)) return done(401, { error: 'unauthorized' });
    if (Number(req.headers['content-length']) > US.MAX_BYTES) { req.resume(); return done(413, { error: 'too_large' }); }
    const raw = await new Promise((resolve) => { const chunks = []; let over = false; req.on('data', (c) => { bytes += c.length; if (bytes > US.MAX_BYTES) over = true; else chunks.push(c); }); req.on('end', () => resolve(over ? null : Buffer.concat(chunks).toString('utf8'))); req.on('error', () => resolve(null)); });
    if (raw === null) return done(413, { error: 'too_large' });
    let j; try { j = JSON.parse(raw); } catch { return done(400, { error: 'invalid_json' }); }
    const v = US.validate(j); if (!v.ok) return done(400, { error: 'invalid_shape', where: v.error });
    if (!d.usageSnapshotFile) return done(503, { error: 'no_storage' });
    let stored_at; try { stored_at = US.store(d.usageSnapshotFile, v.value, now().getTime ? now().getTime() : Date.now()); } catch { return done(500, { error: 'store_failed' }); }
    return done(200, { ok: true, stored_at });
  }
  const usageLimiter = new (require('./usage').SimpleLimiter)({ max: d.usageRateMax || 30, windowMs: 60000 });

  // Private read-only mail viewer at /mail (src/mail). Owner sign-in is the existing admin magic link (AdminAuth),
  // session cookie Path=/mail. Reads Resend received mail with RESEND_MAIL_READ_KEY, limited to MAIL_DOMAINS.
  const mailEnv = d.env || process.env;
  const mail = require('./mail').createMail({
    env: mailEnv, siteName: 'Best Deal On', log, publicBaseUrl: () => d.publicBaseUrl, auth: d.adminAuth,
    sendEmail: (m) => d.emailFor(null).send(m),
    fetchImpl: d.mailFetch || (d.mode !== 'live' && mailEnv.MAIL_MOCK === '1' ? require('./mail/mock').mockFetch() : globalThis.fetch),
  });
  const bdoOps = createBdoOps({...d, owner});
  const bdoParity = createBdoParity(d);
  const privateSiteMail = mountBdoSiteMail(d, log);
  const handler = async (req, res) => {
    const u = new URL(req.url, 'http://x');
    try {
      if (u.pathname === BDO_SITEMAIL_PREFIX || u.pathname.startsWith(BDO_SITEMAIL_PREFIX + '/')) {
        if (privateSiteMail) return await privateSiteMail.route(req, res, u);
        return json(res, 404, { error:'not_found' });
      }
      if (u.pathname.startsWith(BDO_PARITY_PREFIX)) return await bdoParity.route(req,res,u);
      if (u.pathname.startsWith(BDO_OPS_PREFIX)) return await bdoOps.route(req, res, u);
      if (u.pathname === BDO_VOICE_TRANSFER_SETTINGS_PATH) return bdoVoiceTransferSettings ? await bdoVoiceTransferSettings(req,res) : json(res,404,{error:"not_found"});
      if (u.pathname === BDO_VOICE_TEST_APPROVAL_PATH) {
        return bdoPilot?.ownerTest ? await bdoPilot.ownerTest.route(req,res) : json(res,404,{error:'not_found'});
      }
      if (u.pathname === BDO_VOICE_ADMIN_PATH) {
        return bdoVoiceAdmin ? await bdoVoiceAdmin.route(req, res) : json(res, 404, { error:'not_found' });
      }
      if (req.method === 'GET' && u.pathname === '/') return html(res, 200, renderLanding());
      if (req.method === 'GET' && (u.pathname === '/privacy' || u.pathname === '/privacy-policy')) return html(res, 200, require('./legal').renderPrivacy(legalTenant()));
      if (req.method === 'GET' && (u.pathname === '/terms' || u.pathname === '/terms-of-service')) return html(res, 200, require('./legal').renderTerms(legalTenant()));
      if (req.method === 'GET' && u.pathname === '/robots.txt') return bytes(res, 200, 'text/plain; charset=utf-8', ROBOTS);
      if (req.method === 'GET' && u.pathname === '/sitemap.xml') return bytes(res, 200, 'application/xml; charset=utf-8', SITEMAP);
      if (req.method === 'GET' && (u.pathname === '/favicon.svg' || u.pathname === '/favicon')) return bytes(res, 200, 'image/svg+xml; charset=utf-8', FAVICON_SVG);
      if (req.method === 'GET' && u.pathname === '/favicon.ico') return bytes(res, 200, 'image/x-icon', faviconIco());
      if (req.method === 'GET' && u.pathname === '/health') return json(res, 200, { ok: true, tenants: d.tenants.list().length, active_calls: calls.size, mode: d.mode || 'unknown' });
      if (u.pathname === '/mail' || u.pathname.startsWith('/mail/')) return void await mail.route(req, res, u);
      if (u.pathname === '/admin' && req.method === 'GET' && (req.headers.authorization || '').startsWith('Bearer ')) return adminStatus(req, res);
      if (req.method === 'GET' && u.pathname === '/admin/status') return adminStatus(req, res);
      if (u.pathname === '/admin/usage/snapshot') return await usageSnapshotRoute(req, res);
      if (u.pathname === '/admin' || ADMIN_UI.has(u.pathname) || u.pathname === '/admin/subscribers' || u.pathname.startsWith('/admin/subscribers/') || u.pathname === '/admin/outbound' || u.pathname.startsWith('/admin/outbound/')) return await adminUi(req, res, u);
      if (u.pathname.startsWith('/bdo/')) return await bdoVerify.route(req, res, u);
      if (u.pathname.startsWith('/api/owner/v1/')) return await ownerApi.route(req, res, u);
      if (u.pathname.startsWith('/twilio/owner/')) return await owner.route(req, res, u, (t, params) => verifyTenantTwilio(t, sec, d.publicBaseUrl + req.url, params, req.headers));
      if (bdoPilot?.staff && bdoPilot.isStaffTransferCallback(req.url)) return await bdoPilot.staff.callback(req,res);
      if (bdoPilot && req.method === 'POST' && u.pathname === '/twilio/voice/router') return await bdoPilot.router(req, res);
      if (bdoPilot && req.method === 'POST' && req.url === '/openai/bdo/voice/incoming') {
        const { status, body } = await bdoPilot.incoming.handle({ rawBody: await readOpenAiVoiceBody(req), headers: req.headers });
        return json(res, status, body);
      }
      if (req.method === 'POST' && u.pathname === '/xai/webhook') return await xaiWebhook(req, res);
      if (req.method === 'POST' && u.pathname === '/twilio/sms') return await twilioSms(req, res);
      if (req.method === 'POST' && u.pathname === '/twilio/sms/status') return await twilioStatus(req, res);
      if (req.method === 'POST' && (u.pathname === '/twilio/voice' || u.pathname === '/twilio/voicemail')) return await voice(req, res);
      if (req.method === 'POST' && u.pathname === '/twilio/voice/recording') return await recording(req, res);
      if (u.pathname === '/newsletter/confirm' || u.pathname === '/newsletter/unsubscribe') return await newsletterRoute(req, res, u);
      if (req.method === 'GET' && u.pathname === '/admin/newsletter/subscribers') { if (!isAdmin(req)) return json(res, 401, { error: 'unauthorized' }); const subs = d.newsletter ? d.newsletter.subscribers() : []; return json(res, 200, { count: subs.length, subscribers: subs }); }
      if (u.pathname.startsWith('/admin/')) return await admin(req, res, u);
      if (u.pathname.startsWith('/connect/')) return await connect(req, res, u);
      return json(res, 404, { error: 'not_found' });
    } catch (e) { log('http.error', { path: u.pathname, err: redactSecrets(e.message) }); if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'internal_error' }); }
  };
  return { handler, approvals, calls, owner, closePrivateSiteMail:() => privateSiteMail?.close(), smsIdle: () => Promise.all([...smsJobs]) };
}

function readGaps(f) { try { return require('fs').readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } }
module.exports = { createApp };

// shopify via PATCH: domains and mode only. Credentials stay in env/secret store, never in the request.
function validShopifyPatch(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (Object.keys(v).some((k) => !['shop', 'mode', 'public_domain', 'admin_shop'].includes(k))) return false;
  const dom = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
  if (!dom.test(v.shop || '') || !['public', 'storefront'].includes(v.mode)) return false;
  if (v.public_domain != null && !dom.test(v.public_domain)) return false;
  if (v.admin_shop != null && !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(v.admin_shop)) return false;
  return true;
}


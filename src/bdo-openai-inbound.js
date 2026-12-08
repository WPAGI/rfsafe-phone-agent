'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');
const API = 'https://api.openai.com/v1/realtime/calls/';
const MODEL = 'gpt-realtime-2.1';
const CALL_ID = /^[A-Za-z0-9_-]{1,160}$/;
const EVENT_ID = /^[A-Za-z0-9_-]{1,200}$/;
const MAX_BODY = 64 * 1024;

function createOpenAiVerifier(secret, { clock = Date.now } = {}) {
  const encoded = typeof secret === 'string' && secret.startsWith('whsec_') ? secret.slice(6) : '';
  const key = /^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ? Buffer.from(encoded, 'base64') : null;
  return (body, headers) => {
    const id = headers['webhook-id'], ts = headers['webhook-timestamp'], signature = headers['webhook-signature'];
    if (!key?.length || !Buffer.isBuffer(body) || typeof id !== 'string' || !EVENT_ID.test(id) ||
      typeof ts !== 'string' || !/^\d{1,12}$/.test(ts) || Math.abs(clock() / 1000 - Number(ts)) > 300 ||
      typeof signature !== 'string' || signature.length > 1024) return false;
    const digest = createHmac('sha256', key).update(id + '.' + ts + '.').update(body).digest();
    return signature.split(' ').some((entry) => {
      if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(entry)) return false;
      const candidate = Buffer.from(entry.slice(3), 'base64');
      return candidate.length === digest.length && timingSafeEqual(candidate, digest);
    });
  };
}

// The integration must provide a websocket transport for the fixed OpenAI URL. This
// helper works on supported Node builds with undici's custom-headers constructor.
function openNodeSocket(url, headers) { return new WebSocket(url, { headers }); }

const LOOKUP_TOOLS = new Set(['kb_answer', 'product_search', 'website_lookup']);
const OWNER_SEND = Object.freeze({ send_owner_test_sms: 'sms', send_owner_test_email: 'email' });
const E164 = /^\+[1-9]\d{7,14}$/;
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const TEST_URL = 'https://bestdealon.app/';
const APPROVAL_WINDOW_MS = 120000;
const SEND_NOT_AVAILABLE = () => ({ ok: false, sent: false, error: 'owner_test_not_available' });

// Only trusted application config can supply ownerTestSend. The model sees two
// argument-less capabilities, never credentials, recipients or approval data.
function restrictPilotTools(tools, policy, auth, id, clock) {
  const readDefs = tools.definitions().filter(def => LOOKUP_TOOLS.has(def?.name));
  const caller = auth.caller;
  const sms = policy?.smsRecipient;
  const email = policy?.emailRecipient;
  const eligible = policy?.enabled === true && typeof caller === 'string' && E164.test(caller)
    && caller === policy.ownerCaller && sms === caller && typeof email === 'string'
    && email.length <= 254 && EMAIL.test(email) && auth.tenant.id === 'bestdealon'
    && typeof policy.consumeApproval === 'function' && typeof policy.deliveryTools?.ctxCall === 'function';
  const allowSms = eligible && (policy.channels === undefined || policy.channels.includes('sms')) && auth.tenant.sms_enabled === true
    && !(auth.tenant.approval_mode && !auth.tenant.instant_link_reply);
  const allowEmail = eligible && (policy.channels === undefined || policy.channels.includes('email')) && auth.tenant.email_enabled === true;
  const defs = readDefs.concat(Object.entries(OWNER_SEND)
    .filter(([, channel]) => channel === 'sms' ? allowSms : allowEmail)
    .map(([name, channel]) => ({ type: 'function', name,
      description: 'Send one fixed Best Deal On test ' + channel + ' to the configured owner after separate authenticated owner approval. Invoke only when requested. Say it was sent only if sent is true.',
      parameters: { type: 'object', properties: {}, additionalProperties: false } })));
  const busy = new Set(), attempted = new Set();
  return {
    definitions: () => defs,
    ctxCall: (ctx) => ({ run: async (name, args) => {
      if (LOOKUP_TOOLS.has(name)) return tools.ctxCall(ctx).run(name, args);
      if (!Object.hasOwn(OWNER_SEND, name) || !args || typeof args !== 'object' || Array.isArray(args)
          || Object.keys(args).length || ctx.closed) return SEND_NOT_AVAILABLE();
      const channel = OWNER_SEND[name];
      if (!(channel === 'sms' ? allowSms : allowEmail) || busy.has(channel) || attempted.has(channel)) {
        return SEND_NOT_AVAILABLE();
      }
      busy.add(channel);
      let resultStatus=null;
      try {
        const recipient = channel === 'sms' ? sms : email;
        const scope = Object.freeze({ tenantId: auth.tenant.id, callId: id, caller, channel, recipient });
        const approval = await policy.consumeApproval(scope);
        const now = clock();
        if (!approval || approval.source !== 'authenticated_owner_admin'
            || Object.keys(scope).some(key => approval[key] !== scope[key])
            || !Number.isFinite(approval.approvedAt) || !Number.isFinite(approval.expiresAt)
            || approval.approvedAt > now || approval.expiresAt <= now
            || approval.expiresAt - approval.approvedAt > APPROVAL_WINDOW_MS || ctx.closed) return SEND_NOT_AVAILABLE();

        attempted.add(channel); // one attempt, even if delivery outcome is ambiguous
        resultStatus='unconfirmed';
        // deliveryTools is a dedicated instance of the existing handlers configured
        // without newsletter effects. No unapproved model-supplied payload is forwarded.
        const transport = policy.deliveryTools.ctxCall(ctx);
        const confirmed = channel === 'sms'
          ? await transport.run('set_text_number', { use_caller_id: true })
          : await transport.run('set_email_address', { email, caller_said_yes: true });
        if (ctx.closed || clock() >= approval.expiresAt || confirmed?.ok !== true || confirmed?.confirmed !== true) {
          return SEND_NOT_AVAILABLE();
        }
        const sent = channel === 'sms'
          ? await transport.run('send_link_sms', { url: TEST_URL, news_optin: false })
          : await transport.run('send_email', { urls: [TEST_URL], topic: 'Best Deal On owner test', newsletter_optin: false });
        if (sent?.ok === true && sent?.sent === true) { resultStatus='provider_accepted'; return { ok: true, sent: true }; }
        return { ok: false, sent: false, error: 'owner_test_delivery_unconfirmed' };
      } catch {
        return { ok: false, sent: false, error: 'owner_test_delivery_unconfirmed' };
      } finally {
        if(resultStatus)try{ policy.noteResult?.(channel,resultStatus); }catch{}
        busy.delete(channel);
      }
    } }),
  };
}

function createOpenAiInbound({ enabled = false, apiKey, keyFromAuthorization = false, verifyWebhook, authorizeIncoming, prepareCall,
  fetchImpl = globalThis.fetch, openSocket = openNodeSocket, onError = () => {}, clock = Date.now } = {}) {
  const seenEvents = new Map(), seenCalls = new Map();
  const outcome = (status, body) => ({ status, body });
  const report = (code) => { try { onError(code); } catch { /* never let logging change call flow */ } };
  const authHeaders = (callKey) => ({ Authorization: 'Bearer ' + callKey });
  async function action(id, actionName, callKey, payload) {
    const response = await fetchImpl(API + id + '/' + actionName, {
      method: 'POST', headers: { ...authHeaders(callKey), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}), redirect: 'error', signal: AbortSignal.timeout(3500),
    });
    if (!response.ok) throw new Error('openai_' + actionName + '_failed');
  }

  function startSideband(ws, id, auth, call, defs, maxSeconds, callKey) {
    const ctx = { channel: 'voice', caller: auth.caller ?? null, tenant: auth.tenant, callId: id,
      afterHours: !!call.afterHours, transcript: [], events: [], started: clock(), closed: false };
    const known = new Set(defs.map(d => d.name));
    const usedIds = new Set(), responses = new Set(), pending = new Map();
    let connected = false;
    const send = (event) => { if (!ctx.closed) ws.send(JSON.stringify(event)); };
    const finish = (reason, hangup = false) => {
      if (ctx.closed) return;
      ctx.closed = true; clearTimeout(handshakeTimer); clearTimeout(timer);
      try { ws.close(); } catch {}
      if (hangup) void action(id, 'hangup', callKey).catch(() => report('hangup_failed'));
      try { Promise.resolve(call.onEnd?.(ctx, reason)).catch(() => report('end_hook_failed')); } catch { report('end_hook_failed'); }
    };
    const handshakeTimer = setTimeout(() => finish('sideband_open_timeout', true), 5000);
    const timer = setTimeout(() => finish('max_call_length', true), maxSeconds * 1000);
    handshakeTimer.unref?.(); timer.unref?.();

    const ready = () => {
      if (connected || ctx.closed) return;
      connected = true; clearTimeout(handshakeTimer);
      try { send({ type: 'response.create', response: { output_modalities: ['audio'],
        instructions: 'Say this opening to the caller now, verbatim: ' + JSON.stringify(call.greeting) } }); }
      catch { finish('greeting_failed', true); return; }
      if (!ctx.closed) {
        try { call.onReady?.(ctx); } catch { report('ready_hook_failed'); }
      }
    };
    ws.addEventListener('open', ready);
    ws.addEventListener('error', () => finish('sideband_error', true));
    ws.addEventListener('close', () => finish('sideband_closed', true));
    ws.addEventListener('message', ({ data }) => {
      if (ctx.closed || typeof data !== 'string' || data.length > MAX_BODY) return;
      let ev;
      try { ev = JSON.parse(data); } catch { return; }
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'response.output_audio_transcript.done' ||
          ev.type === 'conversation.item.input_audio_transcription.completed') {
        if (typeof ev.transcript === 'string' && ctx.transcript.length < 500) {
          ctx.transcript.push({ role: ev.type.startsWith('response.') ? 'agent' : 'caller', text: ev.transcript.slice(0, 4000) });
        }
      }
      if (ev.type === 'response.function_call_arguments.done') {
        if (!EVENT_ID.test(ev.call_id ?? '') || !EVENT_ID.test(ev.response_id ?? '') ||
          usedIds.has(ev.call_id) || responses.has(ev.response_id) || usedIds.size >= 200) return;
        usedIds.add(ev.call_id);
        const batch = pending.get(ev.response_id) || [];
        // Queue until response.done is completed. A cancelled/interrupted response must not
        // run a dispatched tool merely because it emitted arguments before cancellation.
        batch.push({ toolId: ev.call_id, name: ev.name, arguments: ev.arguments });
        pending.set(ev.response_id, batch);
      }
      if (ev.type === 'response.done' && EVENT_ID.test(ev.response?.id ?? '') &&
        !responses.has(ev.response.id) && responses.size < 500) {
        const rid = ev.response.id;
        responses.add(rid);
        const batch = pending.get(rid); pending.delete(rid);
        if (!batch?.length || ev.response.status !== 'completed') return;
        void (async () => {
          for (const tool of batch) {
            if (ctx.closed) return;
            let args, output = { ok: false, error: 'invalid_tool_request' };
            try { if (typeof tool.arguments === 'string' && tool.arguments.length <= 16000) args = JSON.parse(tool.arguments); } catch {}
            if (known.has(tool.name) && args && typeof args === 'object' && !Array.isArray(args)) {
              try { output = (await call.tools.ctxCall(ctx).run(tool.name, args)) ?? { ok: false, error: 'empty_tool_result' }; }
              catch { output = { ok: false, error: 'tool_failed' }; }
            }
            const detail = call.toolDetail?.(tool.name, args ?? {}, output) ?? { tool: tool.name, ok: output.ok !== false };
            ctx.events.push(detail);
            const serialized = JSON.stringify(output);
            send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: tool.toolId,
              output: serialized.length <= MAX_BODY ? serialized : '{"ok":false,"error":"tool_result_too_large"}' } });
          }
          send({ type: 'response.create' });
        })().catch(() => finish('tool_output_failed', true));
      }
    });
    if (ws.readyState === 1) ready();
  }

  return {
    async handle({ rawBody, headers = {} }) {
      if (!enabled || (!keyFromAuthorization && (typeof apiKey !== 'string' || !apiKey.trim())) || typeof verifyWebhook !== 'function' ||
        typeof authorizeIncoming !== 'function' || typeof prepareCall !== 'function') return outcome(404, { ok: false });
      if (!Buffer.isBuffer(rawBody) || rawBody.length > MAX_BODY) return outcome(400, { ok: false });
      const eventId = headers['webhook-id'];
      try {
        if (typeof eventId !== 'string' || !EVENT_ID.test(eventId) || (await verifyWebhook(rawBody, headers)) !== true) {
          return outcome(401, { ok: false });
        }
      } catch { return outcome(401, { ok: false }); }

      let event;
      try { event = JSON.parse(rawBody.toString('utf8')); } catch { return outcome(400, { ok: false }); }
      if (event?.type !== 'realtime.call.incoming') return outcome(200, { ignored: true });
      const id = event.data?.call_id;
      if (typeof id !== 'string' || !CALL_ID.test(id)) return outcome(400, { ok: false });

      const now = clock();
      for (const map of [seenEvents, seenCalls]) for (const [k, expires] of map) if (expires <= now) map.delete(k);
      if (seenEvents.has(eventId) || seenCalls.has(id)) return outcome(200, { duplicate: true });
      if (seenEvents.size >= 2000 || seenCalls.size >= 2000) return outcome(503, { ok: false });
      // Claim synchronously before waiting. Keep claims on upstream uncertainty so a retry
      // cannot accept twice. This local cache is not a substitute for atomic cross-worker routing claims.
      seenEvents.set(eventId, now + 600000); seenCalls.set(id, now + 3600000);
      try {
        const auth = await authorizeIncoming(event.data, { eventId, callId: id });
        if (!auth || auth.tenant?.id !== 'bestdealon' ||
            (auth.caller != null && (typeof auth.caller !== 'string' || !/^\+[1-9]\d{7,14}$/.test(auth.caller)))) {
          return outcome(200, { ignored: true });
        }
        const callKey = keyFromAuthorization ? auth.apiKey : apiKey;
        if (typeof callKey !== 'string' || !callKey.trim()) return outcome(200, { ignored: true });
        const callAuth = { tenant:auth.tenant, caller:auth.caller };
        const configuredCall = await prepareCall(callAuth, { eventId, callId: id });
        const call = configuredCall && { ...configuredCall, tools: typeof configuredCall.tools?.definitions === 'function'
          && typeof configuredCall.tools.ctxCall === 'function'
          ? restrictPilotTools(configuredCall.tools, configuredCall.ownerTestSend, callAuth, id, clock) : null };
        if (typeof call?.instructions !== 'string' || !call.instructions.trim() ||
          typeof call.voice !== 'string' || !call.voice.trim() ||
          typeof call.greeting !== 'string' || !call.greeting.trim() ||
          typeof call.tools?.definitions !== 'function' || typeof call.tools.ctxCall !== 'function') throw new Error('invalid_call_setup');
        const defs = call.tools.definitions();
        if (!Array.isArray(defs) || defs.some(d => d?.type !== 'function' || typeof d.name !== 'string')) throw new Error('invalid_tools');
        const maxSeconds = Math.min(600, Math.max(1, Number(call.maxSeconds) || 180));
        await action(id, 'accept', callKey, { type: 'realtime', model: MODEL, instructions: call.instructions,
          output_modalities: ['audio'], audio: { input: { transcription: { model: 'gpt-4o-mini-transcribe' } },
            output: { voice: call.voice } }, tools: defs });
        try {
          const ws = await openSocket('wss://api.openai.com/v1/realtime?call_id=' + encodeURIComponent(id), authHeaders(callKey));
          startSideband(ws, id, callAuth, call, defs, maxSeconds, callKey);
        } catch {
          report('sideband_setup_failed');
          void action(id, 'hangup', callKey).catch(() => report('hangup_failed'));
        }
        return outcome(200, { accepted: true });
      } catch {
        report('accept_failed');
        return outcome(200, { accepted: false });
      }
    },
  };
}

module.exports = { createOpenAiInbound, createOpenAiVerifier, openNodeSocket };

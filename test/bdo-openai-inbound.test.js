'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');
const { createOpenAiInbound, createOpenAiVerifier } = require('../src/bdo-openai-inbound');

class Socket extends EventTarget {
  constructor() { super(); this.sent = []; this.readyState = 0; }
  send(data) { assert.equal(this.readyState, 1); this.sent.push(JSON.parse(data)); }
  close() { if (this.readyState !== 3) { this.readyState = 3; this.dispatchEvent(new Event('close')); } }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  emit(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
}
const clock = () => 1796745660000;
const key = randomBytes(32);
const verifier = createOpenAiVerifier('whsec_' + key.toString('base64'), { clock });
function request({ id = 'wh_test1', callId = 'rtc_test1', type = 'realtime.call.incoming', ts = String(clock()/1000) } = {}) {
  const rawBody = Buffer.from(JSON.stringify({ type, data: { call_id: callId, sip_headers: [{ name: 'X-BDO-Route', value: 'mock-token' }] } }, null, 2));
  return { rawBody, headers: { 'webhook-id': id, 'webhook-timestamp': ts,
    'webhook-signature': 'v1,' + createHmac('sha256', key).update(id + '.' + ts + '.').update(rawBody).digest('base64') } };
}
function fixture(opts = {}) {
  const http = [], sockets = [], runs = [], ended = [], errors = [], ws = new Socket();
  const tenant = { id: 'bestdealon' };
  const call = { instructions: 'Use the approved knowledge base.', greeting: 'Hello from Best Deal On.',
    voice: 'marin', maxSeconds: 60, onEnd: (ctx, reason) => ended.push({ ctx, reason }),
    tools: { definitions: () => [{ type: 'function', name: 'kb_answer', parameters: { type: 'object' } }],
      ctxCall: (ctx) => ({ run: async (name, args) => {
        runs.push({ name, args, ctx }); return { ok: true, found: true };
      } }) } };
  const handler = createOpenAiInbound({ enabled: true, apiKey: 'mock_only_disabled_outside_tests',
    clock, verifyWebhook: verifier, authorizeIncoming: async (data) => data.sip_headers[0].value === 'mock-token'
      ? { tenant, caller: '+15550100123' } : null, prepareCall: () => call,
    fetchImpl: async (url, init) => { http.push({ url, init }); return { ok: true }; },
    openSocket: (url, headers) => { sockets.push({ url, headers }); return ws; },
    onError: code => errors.push(code), ...opts });
  return { handler, http, sockets, runs, ws, ended, errors };
}
test('disabled and unconfigured handlers fail closed; signature, exact bytes and timestamp guarded', async () => {
  const disabled = fixture({ enabled: false });
  assert.equal((await disabled.handler.handle(request())).status, 404);
  const f = fixture();
  const tampered = request();
  tampered.rawBody = Buffer.concat([tampered.rawBody, Buffer.from(' ')]);
  assert.equal((await f.handler.handle(tampered)).status, 401);
  assert.equal((await f.handler.handle(request({ ts: String(clock()/1000 - 301) }))).status, 401);
  assert.equal((await f.handler.handle(request({ callId: 'rtc_test1/other' }))).status, 400);
  assert.equal(f.http.length + f.sockets.length + disabled.http.length, 0);
});
test('a valid project webhook is insufficient without matching authorized Best Deal On route', async () => {
  for (const auth of [null, { tenant: { id: 'other' } }, { tenant: { id: 'bestdealon' }, caller: 'invalid' }]) {
    const f = fixture({ authorizeIncoming: () => auth, prepareCall: () => assert.fail('not authorized') });
    assert.deepEqual((await f.handler.handle(request())).body, { ignored: true });
    assert.equal(f.http.length + f.sockets.length, 0);
  }
});
test('authorized call accepted once, fixed destinations, existing prompt schema, greeting and injected tool context preserved', async () => {
  const f = fixture();
  const r = await Promise.all([f.handler.handle(request()), f.handler.handle(request({ id: 'wh_test2' })), f.handler.handle(request())]);
  assert.equal(r.filter(x => x.body.accepted === true).length, 1);
  assert.equal(r.filter(x => x.body.duplicate === true).length, 2);
  assert.equal(f.http.length, 1);
  assert.equal(f.http[0].url, 'https://api.openai.com/v1/realtime/calls/rtc_test1/accept');
  assert.equal(f.http[0].init.redirect, 'error');
  assert.deepEqual(JSON.parse(f.http[0].init.body), { type: 'realtime', model: 'gpt-realtime-2.1',
    instructions: 'Use the approved knowledge base.', output_modalities: ['audio'],
    audio: { input: { transcription: { model: 'gpt-4o-mini-transcribe' } }, output: { voice: 'marin' } },
    tools: [{ type: 'function', name: 'kb_answer', parameters: { type: 'object' } }] });
  assert.equal(f.sockets.length, 1);
  assert.equal(f.sockets[0].url, 'wss://api.openai.com/v1/realtime?call_id=rtc_test1');
  f.ws.open();
  assert.match(f.ws.sent[0].response.instructions, /Hello from Best Deal On/);
  f.ws.emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'What do you do?' });
  const item = { type: 'response.function_call_arguments.done', response_id: 'resp_a', call_id: 'tool_a',
    name: 'kb_answer', arguments: '{"question":"What do you do?"}' };
  f.ws.emit(item); f.ws.emit(item);
  assert.equal(f.runs.length, 0);
  const done = { type: 'response.done', response: { id: 'resp_a', status: 'completed' } };
  f.ws.emit(done); f.ws.emit(done);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runs.length, 1);
  const { ctx } = f.runs[0];
  assert.equal(ctx.caller, '+15550100123'); assert.equal(ctx.callId, 'rtc_test1'); assert.equal(ctx.channel, 'voice');
  assert.deepEqual(ctx.transcript, [{ role: 'caller', text: 'What do you do?' }]);
  assert.deepEqual(f.ws.sent.slice(1), [{ type: 'conversation.item.create',
    item: { type: 'function_call_output', call_id: 'tool_a', output: '{"ok":true,"found":true}' } }, { type: 'response.create' }]);
  f.ws.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.ended.length, 1);
  assert.equal(f.http[1].url, 'https://api.openai.com/v1/realtime/calls/rtc_test1/hangup');
});
test('cancelled responses and unregistered tools never trigger backend effects', async () => {
  const f = fixture();
  await f.handler.handle(request()); f.ws.open();
  f.ws.emit({ type: 'response.function_call_arguments.done', response_id: 'resp_a', call_id: 'tool_a',
    name: 'kb_answer', arguments: '{}' });
  f.ws.emit({ type: 'response.done', response: { id: 'resp_a', status: 'cancelled' } });
  f.ws.emit({ type: 'response.function_call_arguments.done', response_id: 'resp_b', call_id: 'tool_b',
    name: 'send_link', arguments: '{}' });
  f.ws.emit({ type: 'response.done', response: { id: 'resp_b', status: 'completed' } });
  assert.equal(f.runs.length, 0);
  assert.deepEqual(JSON.parse(f.ws.sent[1].item.output), { ok: false, error: 'invalid_tool_request' });
  f.ws.close();
});
test('a customer session keeps send, message and transfer tools and the 900 second limit', async () => {
  const names = ['kb_answer', 'send_link_sms', 'send_email', 'take_message', 'transfer_to_human'];
  const runs = [];
  const tools = { definitions: () => names.map(name => ({ type:'function', name, parameters:{ type:'object' } })),
    ctxCall: () => ({ run: async (name) => { runs.push(name); return { ok:true, sent:name === 'send_link_sms' || name === 'send_email' }; } }) };
  const delays = [];
  const orig = global.setTimeout;
  global.setTimeout = (fn, ms, ...rest) => { delays.push(ms); const timer = orig(fn, ms, ...rest); timer.unref?.(); return timer; };
  try {
    const f = fixture({ prepareCall: () => ({ instructions:'Use the approved knowledge base.', greeting:'Hello from Best Deal On.',
      voice:'marin', maxSeconds:900, tools }) });
    assert.deepEqual((await f.handler.handle(request({ id:'wh_tools', callId:'rtc_tools' }))).body, { accepted:true });
    assert.deepEqual(JSON.parse(f.http[0].init.body).tools.map(tool => tool.name), names);
    assert.ok(delays.includes(900000));
    f.ws.open();
    f.ws.emit({ type:'response.function_call_arguments.done', response_id:'resp_send', call_id:'tool_send',
      name:'send_link_sms', arguments:'{"url":"https://bestdealon.app/"}' });
    f.ws.emit({ type:'response.done', response:{ id:'resp_send', status:'completed' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(runs, ['send_link_sms']);
    f.ws.close();
  } finally { global.setTimeout = orig; }
});
test('accept failure attaches no socket and is not automatically retried', async () => {
  let requests = 0;
  const f = fixture({ fetchImpl: async () => { requests++; return { ok: false }; } });
  assert.deepEqual((await f.handler.handle(request())).body, { accepted: false });
  assert.deepEqual((await f.handler.handle(request())).body, { duplicate: true });
  assert.equal(requests, 1); assert.equal(f.sockets.length, 0);
  assert.deepEqual(f.errors, ['accept_failed']);
});

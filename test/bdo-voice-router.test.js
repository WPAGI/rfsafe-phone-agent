'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const test = require('node:test');
const { createBdoVoiceRouter, ROUTE } = require('../src/bdo-voice-router');

const to = '+15550100002';
const from = '+15550101188';
const account = 'AC' + 'a'.repeat(32);
const sid = 'CA' + 'b'.repeat(32);
const base = 'https://example.test';
const auth = 'fixture-key-not-a-live-token';
const tenant = { id: 'bestdealon', numbers: [to] };
const fields = { To: to, From: from, Direction: 'inbound', Called: to, AccountSid: account, CallSid: sid };
function sig(path, values) {
  const data = base + path + Object.keys(values).sort().map((k) => k + values[k]).join('');
  return crypto.createHmac('sha1', auth).update(data).digest('base64');
}
async function readTwilio(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  const params = Object.fromEntries(new URLSearchParams(body));
  return { params, tenant, ok: req.headers['x-twilio-signature'] === sig(req.url, params) };
}

async function fixture(t, config = {}) {
  const handle = createBdoVoiceRouter({ enabled: true, number: to, accountSid: account, readTwilio, ...config });
  const server = http.createServer(handle);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return async ({ params = fields, method = 'POST', path = ROUTE, signature = sig(path, params), type = 'application/x-www-form-urlencoded' } = {}) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method, headers: { 'content-type': type, 'x-twilio-signature': signature },
      body: method === 'POST' ? new URLSearchParams(params) : undefined,
    });
    return { status: res.status, body: await res.text(), headers: res.headers };
  };
}
function expectSip(result, sip) {
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.match(result.headers.get('content-type'), /^text\/xml/);
  assert.equal(result.body.match(/<Sip>([^<]+)<\/Sip>/g)?.length, 1);
  assert.equal(result.body.match(/<Sip>([^<]+)<\/Sip>/)?.[1], sip);
  assert.doesNotMatch(result.body, /callerId=|<Record\b|<Message\b/);
}
const grok = 'sip:' + to + '@sip.voice.x.ai;transport=tls';
const project = 'proj_OnlyFixture123';
const marker = 'routefixture.ABC_xyz-123';
const online = { providerFor: () => 'openai', openAiProjectId: project, openAiReady: () => true };

test('default signed inbound request dials only Grok, never emits from number or a callerId override', async (t) => {
  expectSip(await (await fixture(t))(), grok);
});

test('OpenAI route has TLS/SRTP and a bounded signed marker; next caller sees the new selection', async (t) => {
  let selected = 'grok', seen;
  const client = await fixture(t, { ...online, providerFor: () => selected, issueOpenAiMarker: (input) => { seen = input; return marker; } });
  expectSip(await client(), grok);
  assert.equal(seen, undefined);
  selected = 'openai';
  expectSip(await client({ params: { ...fields, CallSid: 'CA' + '2'.repeat(32) } }),
    'sip:' + project + '@sip.api.openai.com;transport=tls;secure=true?X-BDO-Route=' + marker);
  assert.deepEqual(seen, { CallSid: 'CA' + '2'.repeat(32), AccountSid: account, To: to, From: from });
  selected = 'grok';
  expectSip(await client({ params: { ...fields, CallSid: 'CA' + '3'.repeat(32) } }), grok);
});

test('off by default, wrong method, queried path and separate disaster-recovery path are not served', async (t) => {
  const off = await fixture(t, { enabled: undefined });
  assert.equal((await off()).status, 404);
  const on = await fixture(t);
  for (const request of [{ method: 'GET' }, { path: ROUTE + '?provider=openai' }, { path: '/twilio/voice' }]) {
    assert.equal((await on(request)).status, 404);
  }
});

test('signature failure, incorrect tenant/number/account/direction, and absent call SID cannot route', async (t) => {
  const client = await fixture(t);
  assert.equal((await client({ signature: sig(ROUTE, { ...fields, From: to }) })).status, 403);
  for (const patch of [{ To: from, From: to }, { Called: from }, { AccountSid: 'AC' + 'c'.repeat(32) },
      { Direction: 'outbound-api' }, { CallSid: '' }]) {
    const r = await client({ params: { ...fields, ...patch } });
    assert.equal(r.status, 403);
    assert.equal(r.body, '');
  }
  const otherTenant = await fixture(t, { readTwilio: async (req) => {
    const auth = await readTwilio(req);
    return { ...auth, tenant: { ...auth.tenant, id: 'rfsafe' } };
  } });
  assert.equal((await otherTenant()).status, 403);
  assert.equal((await client({ type: 'application/json' })).status, 415);
});

test('unready, missing signer, malformed project and marker failure all retain Grok', async (t) => {
  for (const patch of [
    { openAiReady: () => false, issueOpenAiMarker: () => { throw new Error('must not call when unready'); } },
    { openAiReady: () => { throw new Error('fixture failure'); }, issueOpenAiMarker: () => marker },
    {},
    { issueOpenAiMarker: () => 'bad?foo=bar&cmd=<Other>' },
    { issueOpenAiMarker: () => { throw new Error('signer failure'); } },
    { openAiProjectId: 'proj_foo@attacker.test', issueOpenAiMarker: () => marker },
  ]) expectSip(await (await fixture(t, { ...online, ...patch }))(), grok);
});

test('withheld caller goes to Grok without issuing an OpenAI marker', async (t) => {
  let calls = 0;
  const client = await fixture(t, { ...online, issueOpenAiMarker: () => { calls++; return marker; } });
  expectSip(await client({ params: { ...fields, From: 'anonymous' } }), grok);
  assert.equal(calls, 0);
});

test('destination override request fields are ignored and malformed admin selections fail closed', async (t) => {
  const client = await fixture(t);
  expectSip(await client({ params: { ...fields, provider: 'openai', SIP: 'sip:outside.invalid' } }), grok);
  for (const patch of [
    { providerFor: () => 'sip:outside.invalid' }, { providerFor: () => { throw new Error('store'); } },
    { number: '0002' }, { grokNumber: 'sip:outside.invalid' },
  ]) assert.equal((await (await fixture(t, patch))()).status, 503);
});

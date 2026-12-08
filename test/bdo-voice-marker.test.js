'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createVoiceMarker } = require('../src/bdo-voice-marker');
const number = '+12025550101';
const from = '+12025550102';
const params = { From: from, To: number, CallSid: 'CA' + 'a'.repeat(32) };
const create = (changes = {}) => createVoiceMarker({ secret: 'a'.repeat(64), number, clock: () => 1780000000000, ...changes });
test('permits the matching call and a retry but not a different call on the same marker', () => {
  const a = create();
  const marker = a.issue(params);
  assert.ok(marker && !marker.includes(from) && !marker.includes(number));
  assert.equal(a.claim({ marker, caller: from, callId: 'rtc_fixture123' }), true);
  assert.equal(a.claim({ marker, caller: from, callId: 'rtc_fixture123' }), true);
  assert.equal(a.claim({ marker, caller: from, callId: 'rtc_fixture456' }), false);
});
test('rejects wrong caller, altered token, wrong tenant number, anonymous routing', () => {
  const a = create(), marker = a.issue(params), callId = 'rtc_fixture123';
  assert.equal(a.claim({ marker, caller: '+12025550103', callId }), false);
  assert.equal(a.claim({ marker: marker.slice(0,-2) + 'AA', caller: from, callId }), false);
  assert.equal(create({ number: '+12025550104' }).claim({ marker, caller: from, callId }), false);
  assert.equal(a.issue({ ...params, To: '+12025550104' }), null);
  assert.equal(a.issue({ ...params, From: 'anonymous' }), null);
});
test('expiry and capped claims fail closed', () => {
  let t = 1780000000000;
  const a = create({ clock: () => t, maxClaims: 1, ttlSeconds: 15 });
  const marker = a.issue(params);
  assert.equal(a.claim({ marker, caller: from, callId: 'rtc_fixture123' }), true);
  const second = { ...params, CallSid: 'CA' + 'b'.repeat(32) };
  assert.equal(a.claim({ marker: a.issue(second), caller: from, callId: 'rtc_fixture456' }), false);
  t += 16000;
  assert.equal(a.claim({ marker, caller: from, callId: 'rtc_fixture123' }), false);
  assert.equal(a.claim({ marker: a.issue(second), caller: from, callId: 'rtc_fixture456' }), true);
});

'use strict';
const { createHmac, timingSafeEqual } = require('node:crypto');
const SID = /^CA[a-fA-F0-9]{32}$/;
const E164 = /^\+[1-9][0-9]{7,14}$/;
const OPENAI = /^[a-zA-Z0-9_-]{8,150}$/;
const MARKER = /^v1\.([0-9]{10})\.(CA[a-fA-F0-9]{32})\.([a-zA-Z0-9_-]{43})$/;
function createVoiceMarker({ secret, number, clock = Date.now, ttlSeconds = 90, maxClaims = 2048 }) {
  if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret) || !E164.test(number || '') || !Number.isInteger(ttlSeconds) || ttlSeconds < 10 || ttlSeconds > 120 || !Number.isInteger(maxClaims) || maxClaims < 1 || maxClaims > 8192) throw new Error('Invalid voice marker configuration');
  const key = Buffer.from(secret, 'hex');
  const claims = new Map();
  const now = () => Math.floor(clock() / 1000);
  const tag = (when, sid, from) => createHmac('sha256', key).update(['bestdealon', 'openai-inbound-v1', number, String(when), sid, from].join('\n')).digest();
  function issue(params) {
    const { From, To, CallSid } = params || {};
    if (To !== number || !E164.test(From || '') || !SID.test(CallSid || '')) return null;
    const when = now();
    return ['v1', when, CallSid, tag(when, CallSid, From).toString('base64url')].join('.');
  }
  function claim({ marker, caller, callId } = {}) {
    const m = typeof marker === 'string' && MARKER.exec(marker);
    if (!m || !E164.test(caller || '') || !OPENAI.test(callId || '')) return false;
    const t = now(), when = Number(m[1]), sid = m[2];
    if (when > t + 3 || when + ttlSeconds < t) return false;
    const encoded = Buffer.from(m[3], 'base64url');
    if (encoded.length !== 32 || encoded.toString('base64url') !== m[3] || !timingSafeEqual(encoded, tag(when, sid, caller))) return false;
    for (const [k, v] of claims) { if (v.expires < t) claims.delete(k); }
    const existing = claims.get(sid);
    if (existing) return existing.callId === callId;
    if (claims.size >= maxClaims) return false;
    claims.set(sid, { callId, expires: when + ttlSeconds });
    return true;
  }
  return { issue, claim };
}
module.exports = { createVoiceMarker };

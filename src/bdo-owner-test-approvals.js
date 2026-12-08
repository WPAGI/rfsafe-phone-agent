'use strict';

// Single-instance, ephemeral ledger. Call from trusted app composition only:
// registerCall after signed inbound authorization; approve from an authenticated,
// CSRF-checked owner action; consumeApproval from the restricted voice adapter.
function createBdoOwnerTestApprovals({ ownerCaller, emailRecipient,
  clock = Date.now, maxCalls = 8, maxCallAgeMs = 15 * 60000 } = {}) {
  if (!/^\+[1-9]\d{7,14}$/.test(ownerCaller || '') ||
      typeof emailRecipient !== 'string' || emailRecipient.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRecipient)) return null;
  const tenantId = 'bestdealon';
  const ttl = 120000;
  const calls = new Map();
  const allowed = new Map([['sms', ownerCaller], ['email', emailRecipient]]);
  function prune(now) {
    for (const [id, call] of calls) if (call.until <= now) calls.delete(id);
  }
  function find(s, now) {
    prune(now);
    if (!s || s.tenantId !== tenantId || s.caller !== ownerCaller) return null;
    return calls.get(s.callId) || null;
  }
  return Object.freeze({
    registerCall(s) {
      const now = clock();
      prune(now);
      if (!s || s.tenantId !== tenantId || s.caller !== ownerCaller ||
          typeof s.callId !== 'string' || !/^[A-Za-z0-9_-]{3,160}$/.test(s.callId) ||
          calls.has(s.callId) || calls.size >= maxCalls) return false;
      calls.set(s.callId, { until: now + maxCallAgeMs, grants: new Map() });
      return true;
    },
    closeCall(s) {
      const call = find(s, clock());
      if (!call) return false;
      call.until = Math.min(call.until, clock() + ttl);
      call.closed = true;
      call.grants.clear();
      return true;
    },
    approve(s, channels) {
      const now = clock(), call = find(s, now);
      if (!call || call.closed || !Array.isArray(channels) ||
          channels.length === 0 || channels.length > 2 ||
          new Set(channels).size !== channels.length ||
          channels.some(channel => !allowed.has(channel) || call.grants.has(channel))) return false;
      for (const channel of channels) {
        call.grants.set(channel, Object.freeze({
          source: 'authenticated_owner_admin', tenantId, callId: s.callId,
          caller: ownerCaller, channel, recipient: allowed.get(channel), approvedAt: now,
          expiresAt: Math.min(now + ttl, call.until)
        }));
      }
      return true;
    },
    consumeApproval(s) {
      const now = clock(), call = find(s, now);
      if (!call || call.closed || !allowed.has(s.channel) ||
          s.recipient !== allowed.get(s.channel)) return null;
      const grant = call.grants.get(s.channel);
      if (!grant || grant.expiresAt <= now) return null;
      call.grants.set(s.channel, null); // synchronous compare-and-consume; never re-arm this call
      return grant;
    }
  });
}
module.exports = { createBdoOwnerTestApprovals };

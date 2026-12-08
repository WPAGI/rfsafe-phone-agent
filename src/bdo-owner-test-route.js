'use strict';
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { createBdoOwnerTestApprovals } = require('./bdo-owner-test-approvals');
const APPROVAL_PATH = '/internal/bdo/voice-test-approval';
const HEX64 = /^[a-f0-9]{64}$/;
const PUBLIC_ID = /^[a-f0-9]{32}$/;
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const TTL = 120000;
const json = (res, status, body) => {
  res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});
  res.end(JSON.stringify(body));
};
const notFound = (res) => json(res, 404, {error:'not_found'});
const isPlain = value => !!value && typeof value === 'object' && !Array.isArray(value);
async function readApprovalCommand(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return null;
  let length = 0; const parts = [];
  for await (const data of req) {
    const part = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if ((length += part.length) > 512) return null;
    parts.push(part);
  }
  try {
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!isPlain(body) || Object.keys(body).length !== 2 ||
        typeof body.callId !== 'string' || !PUBLIC_ID.test(body.callId) ||
        !Array.isArray(body.channels) || !body.channels.length || body.channels.length > 2 ||
        new Set(body.channels).size !== body.channels.length ||
        body.channels.some(c => c !== 'sms' && c !== 'email')) return null;
    return body;
  } catch { return null; }
}
function createBdoOwnerTestRoute({ enabled, ownerCaller, emailRecipient, authToken, clock = Date.now } = {}) {
  if (enabled !== true || typeof authToken !== 'string' || !HEX64.test(authToken)
      || typeof emailRecipient !== 'string' || !EMAIL.test(emailRecipient)) return null;
  const ledger = createBdoOwnerTestApprovals({ ownerCaller, emailRecipient, clock, maxCalls:8, maxCallAgeMs:TTL });
  if (!ledger) return null;
  const expected = Buffer.from(authToken, 'hex');
  let active = null;

  function current() {
    if (active && active.until <= clock()) {
      ledger.closeCall(active.scope); active = null;
    }
    return active;
  }

  function forCall({ tenant, caller, callId, deliveryTools, smsReady = true, emailReady }) {
    if (tenant?.id !== 'bestdealon' || caller !== ownerCaller || !deliveryTools) return null;
    const channels = [];
    if (smsReady === true && tenant.sms_enabled === true && !(tenant.approval_mode && !tenant.instant_link_reply)) channels.push('sms');
    if (tenant.email_enabled === true && emailReady === true) channels.push('email');
    if (!channels.length) return null;
    const scope = Object.freeze({tenantId:tenant.id, caller, callId});
    let live = null;
    return {
      ownerTestSend: {enabled:true, ownerCaller, smsRecipient:ownerCaller, emailRecipient, deliveryTools, channels:Object.freeze([...channels]),
        consumeApproval: proof => {
          if (!live || current() !== live || !live.channels.includes(proof.channel)) return null;
          return ledger.consumeApproval(proof);
        },
        noteResult(channel,result) {
          if(live && current()===live && live.status[channel]==='approved' && ['provider_accepted','unconfirmed'].includes(result))
            live.status[channel]=result;
        }},
      onReady() {
        if (current() || !ledger.registerCall(scope)) return;
        live = {scope, channels,status:Object.fromEntries(channels.map(c=>[c,'awaiting_approval'])), publicId:randomBytes(16).toString('hex'), until:clock()+TTL};
        active = live;
      },
      onEnd() {
        if (!live) return;
        ledger.closeCall(scope);
        if (active === live) active = null;
        live = null;
      }
    };
  }

  async function route(req,res) {
    if (req.url !== APPROVAL_PATH) return notFound(res);
    const header = req.headers.authorization;
    const match = typeof header === 'string' && /^Bearer ([0-9a-f]{64})$/.exec(header);
    if (!match || !timingSafeEqual(expected, Buffer.from(match[1], 'hex'))) return notFound(res);
    if (Object.hasOwn(req.headers,'origin') || Object.hasOwn(req.headers,'sec-fetch-mode') || Object.hasOwn(req.headers,'sec-fetch-site')) {
      return json(res,403,{error:'forbidden'});
    }
    if (req.method === 'GET') {
      const session = current();
      if (!session) return json(res,200,{status:'none',callId:null,channels:[]});
      return json(res,200,{status:'active',callId:session.publicId,channels:session.channels,delivery:{...session.status},
        destinations:Object.fromEntries(session.channels.map(c => [c,c === 'sms' ? '•••• ' + ownerCaller.slice(-4) : '••••@••••']))});
    }
    if (req.method !== 'POST') return json(res,405,{error:'method_not_allowed'});
    let command;
    try { command = await readApprovalCommand(req); } catch { command = null; }
    if (!command) return json(res,400,{error:'invalid_request'});
    const session = current();
    if (!session || command.callId !== session.publicId ||
        command.channels.some(c => !session.channels.includes(c)) ||
        !ledger.approve(session.scope,command.channels)) return json(res,409,{error:'approval_unavailable'});
    for(const channel of command.channels) session.status[channel]='approved';
    return json(res,200,{ok:true});
  }
  return { forCall, route };
}

module.exports = { APPROVAL_PATH, createBdoOwnerTestRoute };

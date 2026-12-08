'use strict';
const crypto = require('node:crypto');
const legacy = require('./bdo-legacy-ops');
const {outboundPreflight} = require('./owner/preflight');
const mutations = require('./bdo-legacy-ops-write');
const { readJsonl } = require('./owner/summary');
const { ReceivedMail, addrDomain } = require('./mail/client');
const DOMAIN = 'bestdealon.app';
const P = '/internal/bdo-ops/v1/';
function createOps(deps = {}) {
  const { env = {}, tenants, callRecords, sentMessages, kbGapFile,
  listMail, mailFetch, clock = Date.now } = deps;
  const secret = env.BDO_OPS_READ_KEY || '';
  const enabled = env.BDO_OPS_READ_ENABLED === '1' && /^[a-zA-Z0-9_-]{43,128}$/.test(secret);
  const writeKey = env.BDO_OPS_WRITE_KEY || '';
  const writeEnabled = env.BDO_OPS_WRITE_ENABLED === '1' && /^[a-zA-Z0-9_-]{43,128}$/.test(writeKey) && writeKey !== secret;
  const mail = new ReceivedMail({ key: env.RESEND_MAIL_READ_KEY, allowed: DOMAIN, maxPages: 2, maxThreads: 10, fetchImpl: mailFetch });
  const queryMail = listMail || (() => mail.list());
  const hash = v => crypto.createHash('sha256').update(v).digest();
  const digest = hash('Bearer ' + secret);
  const writeDigest = hash(writeKey);
  const allowed = new Set(['calls', 'texts', 'sent-email', 'incoming-mail', 'missed', ...legacy.VIEWS, ...(env.BDO_OUTBOUND_PREFLIGHT_ENABLED==='1'?['outbound-preflight']:[])]);
  const clip = (v, n = 180) => typeof v === 'string' ? v.slice(0, n) : '';
  const contact = v => clip(v, 160).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]').replace(/\+?\d[\d .()-]{7,}\d/g, '[number]');
  let count = 0, limitFrom = -Infinity, inbox = null, inboxAt = -Infinity, pending = null;
  function respond(res, status, body) {
    res.writeHead(status, { 'Content-Type':'application/json', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' });
    res.end(JSON.stringify(body));
  }
  async function route(req, res, u) {
    const kind = u.pathname.startsWith(P) && u.pathname.slice(P.length);
    const write = req.method === 'POST';
    if (!enabled || (req.method !== 'GET' && !write) || (write && (!writeEnabled || !mutations.WRITE_VIEWS.has(kind))) || req.url.includes('?') || req.headers.origin || req.headers['sec-fetch-site'] || !allowed.has(kind)) return respond(res, 404, { error:'not_found' });
    const raw = req.headers.authorization || '';
    if (typeof raw !== 'string' || raw.length > 180 || !crypto.timingSafeEqual(hash(raw), digest)) return respond(res, 401, { error:'unauthorized' });
    if (write) {
      const supplied = req.headers['x-bdo-ops-write-key'];
      if (typeof supplied !== 'string' || supplied.length > 128 || !crypto.timingSafeEqual(hash(supplied), writeDigest)) return respond(res, 401, { error:'unauthorized' });
    }
    const t = (tenants?.list?.() || []).find(x => x.id === 'bestdealon' && x.brand?.site === DOMAIN);
    if (!t) return respond(res, 404, { error:'not_found' });
    const n = clock();
    if (n - limitFrom >= 60000) { limitFrom = n; count = 0; }
    if (++count > 30) return respond(res, 429, { error:'rate_limited' });
    const mine = x => x && x.tenant === t.id;
    const order = (rows, at) => rows.slice().sort((a,b) => String(at(b)).localeCompare(String(at(a)))).slice(0,50);
    try {
      if (write) { const r = await mutations.write(req, deps, t, n, kind); return respond(res, r.status, r.body); }
      let rows;
      if (kind === 'outbound-preflight') {
        if (!deps.owner?.files?.pins || typeof deps.owner?.pins?.has !== 'function') return respond(res,503,{error:'source_unavailable'});
        rows = [outboundPreflight({tenant:t,pinSet:deps.owner.pins.has(t.id),publicBaseUrl:deps.publicBaseUrl,mode:'live'})];
      }
      if (legacy.VIEWS.has(kind)) rows = legacy.project(kind, deps, t, n);
      if (kind === 'calls') rows = order((callRecords.read()).filter(mine),r=>r.at).map(r=>({at:clip(r.at,40), direction:clip(r.direction||'inbound',32), seconds:Number.isFinite(r.seconds)?r.seconds:null}));
      if (kind === 'texts' || kind === 'sent-email') rows = order((sentMessages.list(kind==='texts'?'sms':'email')).filter(mine),r=>r.at).map(r=>({at:clip(r.at,40), status:clip(r.status||'recorded',32), subject:contact(r.subject)}));
      if (kind === 'missed' && !kbGapFile) throw Error('source_unavailable');
      if (kind === 'missed') rows = order(readJsonl(kbGapFile).filter(mine),r=>r.at).map(r=>({at:clip(r.at,40), channel:clip(r.channel,24), question:contact(r.question)}));
      if (kind === 'incoming-mail') {
        if (!inbox || n - inboxAt >= 60000) {
          if (!pending) pending = Promise.resolve().then(queryMail).then(r => {
            if (!Array.isArray(r.messages)) throw Error('mail_unavailable');
            const scoped = r.messages.filter(x => x && [x.to,x.cc,x.bcc].flat().some(v => addrDomain(String(v||''))===DOMAIN));
            if (r.errors?.length && !scoped.length) throw Error('mail_unavailable');
            return { items:order(scoped,r=>r.created_at).map(r=>({at:clip(r.created_at,40), subject:contact(r.subject)})), partial:!!r.errors?.length };
          }).then(r => { inbox = r; inboxAt = clock(); }, e => { inbox = null; throw e; }).finally(() => { pending = null; });
          await pending;
        }
        return respond(res,200,{site:DOMAIN,view:kind,...inbox});
      }
      return respond(res,200,{site:DOMAIN,view:kind,items:rows});
    } catch { return respond(res,502,{error:'source_unavailable'}); }
  }
  return { route };
}
module.exports = { createOps, P };

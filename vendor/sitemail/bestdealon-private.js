'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, timingSafeEqual } = require('node:crypto');
const { Readable } = require('node:stream');
const { createMailbox } = require('./src/mailbox');
const { createKbAdmin } = require('./src/kbadmin');
const { ReceivedMail, merge } = require('./src/mail/client');
const { open } = require('./src/kbapi');
const { catalog } = require('./src/kbcontrol');
const { createBrainReview, path: brainReviewPath } = require('./bdo-brain-review');

const PREFIX = '/internal/bdo/sitemail';
const ID = '[a-zA-Z0-9-]{8,80}';
const validId = new RegExp('^' + ID + '$');
const TOKEN = /^[a-f0-9]{64}$/;
const draft = /^d_[A-Za-z0-9_-]{4,80}$/;
const inert = { start() {}, stop() {} };
const denied = async () => { throw new Error('network_disabled'); };

function reply(res, code, value) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function scopedReader({ inboxId, address, key, fetchImpl }) {
  const item = new RegExp('^i\\.' + inboxId + '\\.' + ID + '\\.' + ID + '$');
  const base = '/inboxes/' + inboxId;
  const route = new RegExp('^' + base + '(?:/threads(?:/' + ID + '/emails(?:/' + ID + ')?)?)?$');
  const reader = new ReceivedMail({
    key, allowed: 'bestdealon.app', inboxIds: inboxId, maxThreads: 25,
    fetchImpl: (url, options) => {
      const u = new URL(url);
      if (u.origin !== 'https://api.resend.com' || u.username || u.password || !route.test(u.pathname) ||
          [...u.searchParams.keys()].some(k => !['limit', 'after', 'folders'].includes(k))) return denied();
      return fetchImpl(u.href, { ...options, method: 'GET', redirect: 'error' });
    },
  });
  const inScope = (m) => m && item.test(m.id) && m.to.includes(address);
  async function validate() {
    if ((await reader.allowedInboxes()).get(inboxId) !== address) throw new Error('mail_unavailable');
  }
  return {
    item, client: {
      allowed: new Set(['bestdealon.app']),
      async list() {
        await validate();
        return { messages: merge((await reader.listInboxes()).filter(inScope)), errors: [] };
      },
      async get(id) {
        if (!item.test(id)) return null;
        await validate();
        const m = await reader.get(id);
        return inScope(m) ? m : null;
      },
    },
  };
}

async function body(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new Error('invalid_json');
  let size = 0;
  const chunks = [];
  for await (const v of req.iterator({ destroyOnReturn: false })) {
    const p = Buffer.from(v);
    size += p.length;
    if (size > 32768) { req.resume(); throw new Error('invalid_json'); }
    chunks.push(p);
  }
  const b = JSON.parse(Buffer.concat(chunks).toString());
  if (!b || Array.isArray(b) || typeof b !== 'object') throw new Error('invalid_json');
  return b;
}

function mountBestDealOnPrivate({ env = process.env, dataDir, tenant, bestDealOnCatalog, fetchImpl = globalThis.fetch } = {}) {
  if (env.BDO_SITEMAIL_PRIVATE_ENABLED !== '1') return { enabled: false, route: async () => false, close() {} };
  const token = env.BDO_SITEMAIL_OWNER_TOKEN;
  const enc = env.BDO_SITEMAIL_MAILBOX_ENC_KEY;
  const inboxId = String(env.BDO_SITEMAIL_INBOX_ID || '');
  const address = String(env.BDO_SITEMAIL_INBOX_ADDRESS || '').trim().toLowerCase();
  const reviewToken = env.BDO_SITEMAIL_REVIEW_WRITE_TOKEN;
  const reviewEnabled = env.BDO_SITEMAIL_AGENT_REVIEW_WRITES_ENABLED === '1' && TOKEN.test(reviewToken || '') &&
    reviewToken !== token && reviewToken !== enc;
  const key = env.BDO_SITEMAIL_RESEND_READ_KEY ||
    (env.BDO_SITEMAIL_ALLOW_LEGACY_READ_KEY === '1' ? env.RESEND_MAIL_READ_KEY : undefined);
  const brainWriteToken=env.BDO_SITEMAIL_BRAIN_REVIEW_WRITE_TOKEN;
  const brainReviewEnabled=env.BDO_SITEMAIL_BRAIN_REVIEW_WRITES_ENABLED==='1' && TOKEN.test(brainWriteToken || '') &&
    ![token,enc,key,reviewToken].includes(brainWriteToken);
  if (tenant?.id !== 'bestdealon' || !path.isAbsolute(dataDir || '') || !TOKEN.test(token || '') ||
      !validId.test(inboxId) || !/^[a-z0-9][a-z0-9._+-]{0,63}@bestdealon\.app$/.test(address) || !key || !enc || enc === token || key === token) throw new Error('bdo_sitemail_config');
  const ns = path.join(fs.realpathSync(dataDir), 'bdo-sitemail-private-v1');
  fs.mkdirSync(ns, { mode: 0o700, recursive: true });
  if (fs.realpathSync(ns) !== ns || !fs.lstatSync(ns).isDirectory()) throw new Error('bdo_sitemail_data_directory');
  const { item, client } = scopedReader({ inboxId, address, key, fetchImpl });
  const mailbox = createMailbox({
    env: { MAILBOX_ENC_KEY: enc }, client, noSchedule: true, trackContentRevision: true, fetchImpl: denied,
    file: path.join(ns, 'mailbox.json'), phoneCatalog: inert, orderIndex: inert,
    fromAddress: address, siteName: 'Best Deal On',
  });
  if (!mailbox.enabled) throw new Error('bdo_sitemail_config');
  const mailPolicy = { auto_sort_promo: false, auto_send: false, kill_switch: true };
  if (Object.entries(mailPolicy).some(([k,v]) => mailbox.store.settings()[k] !== v)) mailbox.store.setSettings(mailPolicy, 'bdo-private-policy');

  const isolatedTenant = { id: 'bestdealon', kb: { dirs: [] } };
  const kbApiStore = open({ dataDir: ns });
  const kb = createKbAdmin({
    dataDir: ns, kbApiStore, tenant: () => isolatedTenant, kbReset: () => {},
    catalog: () => {
      const local = catalog({ tenant: isolatedTenant, dataDir: ns, apiStore: kbApiStore }).entries;
      if (typeof bestDealOnCatalog !== 'function') return { entries: local };
      const source = bestDealOnCatalog('bestdealon');
      if (!source || source.tenant !== 'bestdealon' || !Array.isArray(source.entries)) throw new Error('kb_unavailable');
      const known = new Set(local.map(e => e.slug));
      return { entries: [...local, ...source.entries.filter(e => e && !known.has(e.slug))] };
    },
    runnerFetch: denied,
  });

  const brainReview = createBrainReview(kb);
  const agentCapabilities = Object.freeze({ automatic_review:false, send:false, local_review:reviewEnabled && reviewToken !== key });
  const short = (value, n) => (typeof value === 'string' ? value.slice(0,n) : '');
  const activeDraft = id => {
    if (!draft.test(id)) return null;
    const meta = mailbox.store.db.drafts[id];
    if (!meta || !['draft','held'].includes(meta.status) || !item.test(meta.reply_to_id || '')) return null;
    if (['spam','trash'].includes(mailbox.store.state(meta.reply_to_id).folder)) return null;
    return mailbox.store.draft(id);
  };
  const reviewsFor = d => {
    const embedded = Array.isArray(d.notes) ? d.notes : [];
    const native = mailbox.bots.notes(d.reply_to_id);
    const reviews = embedded.filter(x => x && (x.draft == null || x.draft === d.id) && typeof x.verdict === 'string');
    if (!reviews.length && Array.isArray(native)) reviews.push(...native.filter(x => x?.draft === d.id));
    return reviews.slice(-30).map(x => ({
      at:short(x.at,40) || null,
      decision:short(x.verdict,32),
      note:short(x.notes,1000),
      agent:short(x.bot,80) || null,
    }));
  };
  const workflow = d => d.bdo_review && Array.isArray(d.bdo_review.history) ? d.bdo_review : {seq:0,history:[],state:d.status==='held'?'held':'pending_review'};
  const revision = d => createHash('sha256').update(JSON.stringify([
    d.id,d.reply_to_id,d.content_generation || '',d.subject,d.body,d.status,workflow(d).seq,
  ])).digest('hex');
  const summary = (d,reviews) => ({
    id:d.id,subject:short(d.subject,200),status:d.status,updated:d.updated,
    reply_to_id:d.reply_to_id,review_count:reviews.length,
    revision:revision(d),review_state:workflow(d).state,
  });
  const detail = (d,reviews) => ({
    draft:{...summary(d,reviews),body:short(d.body,20000)},reviews,
    versions:(Array.isArray(d.versions)?d.versions:[]).slice(-20).reverse().map(v=>({
      at:short(v.at,40),subject:short(v.subject,200)||null,body:short(v.body,20000),status:short(v.status,24),
    })),
    decisions:workflow(d).history.slice(-30).map(e=>({
      at:e.at,action:e.action,decision:e.decision||null,note:e.note,source:'owner-recorded',reviewed_revision:e.reviewed_revision,
    })),
    capabilities:agentCapabilities,
    allowed_actions:agentCapabilities.local_review ? Object.keys(actions).filter(k=>actions[k].from.includes(workflow(d).state)) : [],
  });
  const actions = Object.freeze({
    review:{ confirm:'REVIEW', from:['pending_review'] },
    hold:{ confirm:'HOLD',from:['pending_review','awaiting_owner'] },
    requeue:{ confirm:'REQUEUE',from:['held','approved'] },
    approve:{ confirm:'APPROVE',from:['awaiting_owner'] },
  });

  async function route(req, res, u = new URL(req.url, 'https://localhost')) {
    if (u.pathname !== PREFIX && !u.pathname.startsWith(PREFIX + '/')) return false;
    res.setHeader('Cache-Control', 'no-store');
    const reject = (code, error) => { reply(res, code, { error }); return true; };
    if (req.headers.origin !== undefined || req.headers['sec-fetch-mode'] !== undefined || req.headers['sec-fetch-site'] !== undefined) return reject(403, 'forbidden');
    const p = u.pathname.slice(PREFIX.length);
    const decision = req.method === 'POST' && /^\/agent-inbox\/draft\/(d_[A-Za-z0-9_-]{4,80})\/(review|hold|requeue|approve)$/.exec(p);
    const brainDecision = req.method === 'POST' && brainReviewPath.exec(p);
    if ((decision && !agentCapabilities.local_review) || (brainDecision && !brainReviewEnabled)) return reject(404,'not_found');
    const expectedToken = decision ? reviewToken : brainDecision ? brainWriteToken : token;
    const auth = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
    if (!auth || !timingSafeEqual(Buffer.from(auth[1]), Buffer.from(expectedToken))) return reject(401, 'unauthorized');

    const read = req.method === 'GET';
    const m = /^\/mailbox\/message\/([^/]+)$/.exec(p);
    const sub = p.slice('/mailbox'.length);
    try {
      // Independent read-only agent workspace; shares native owner draft and checker records.
      if (read && p === '/agent-inbox/queue') {
        const ids = Object.values(mailbox.store.db.drafts)
          .filter(d => d && ['draft','held'].includes(d.status) && item.test(d.reply_to_id || ''))
          .sort((a,b) => String(b.updated || '').localeCompare(String(a.updated || '')))
          .filter(d => !['spam','trash'].includes(mailbox.store.state(d.reply_to_id).folder));
        const items = ids.slice(0,100).map(x => activeDraft(x.id)).filter(Boolean).map(d => summary(d,reviewsFor(d)));
        reply(res,200,{items,total:ids.length,capabilities:agentCapabilities}); return true;
      }
      const selected = /^\/agent-inbox\/draft\/([^/]+)$/.exec(p);
      if (read && selected) {
        const d = activeDraft(selected[1]);
        if (!d) return reject(404,'not_found');
        const reviews = reviewsFor(d);
        reply(res,200,detail(d,reviews)); return true;
      }
      if (decision) {
        const id=decision[1], action=decision[2], rule=actions[action];
        const b=await body(req);
        if (!TOKEN.test(b.revision || '') || typeof b.revision !== 'string' || b.confirm!==rule.confirm ||
            Object.keys(b).some(k=>!['revision','confirm','note',...(action==='review'?['decision']:[])].includes(k)) ||
            (action==='review' && !['pass','fail'].includes(b.decision)) ||
            (b.note!==undefined && (typeof b.note!=='string' || b.note.length>1000))) return reject(400,'invalid_action');
        const d=activeDraft(id);
        if (!d) return reject(404,'not_found');
        if (revision(d)!==b.revision) return reject(409,'draft_changed');
        const work=workflow(d);
        if (!rule.from.includes(work.state)) return reject(409,'review_transition_not_allowed');
        const state = action==='approve'?'approved':action==='requeue'?'pending_review':action==='hold'||b.decision==='fail'?'held':'awaiting_owner';
        const history = [...work.history,{at:mailbox.store.iso(),action,decision:b.decision||null,note:short(b.note,1000),
          reviewed_revision:b.revision}].slice(-30);
        const saved=mailbox.store.updateDraft(id,{bdo_review:{state,seq:work.seq+1,history}},
          state==='held'?'held':'draft');
        reply(res,200,{ok:true,delivery:'none',...detail(saved,reviewsFor(saved))}); return true;
      }
      if (read && p === '/mailbox/folder') {
        if (!['inbox','spam','trash','archive','drafts'].includes(u.searchParams.get('f') || 'inbox')) return reject(400, 'invalid_folder');
        await mailbox.ownerRoute(req, res, '/api/v2/folder', u); return true;
      }
      if (read && m && (item.test(m[1]) || draft.test(m[1]))) {
        await mailbox.ownerRoute(req, res, '/api/v2/message/' + m[1], u); return true;
      }
      if (read && p==='/brain-box/review-controls') {
        reply(res,200,{review_writes:brainReviewEnabled,knowledge_scope:'private_overlay_only',live_published:false}); return true;
      }
      if (brainDecision) {
        const result=brainReview(brainDecision,await body(req));
        reply(res,result.ok?(p==='/brain-box/proposals'?201:200):result.status,result); return true;
      }
      if (read && /^\/brain-box\/(?:state|folder|entries|activity|entry\/[a-z0-9-]{1,160}|proposal\/p_[a-f0-9]{12})$/.test(p)) {
        await kb.ownerRoute(req, res, '/kb/api' + p.slice('/brain-box'.length), u); return true;
      }
      const edit = /^\/brain-box\/entry\/([a-z0-9]+(?:-[a-z0-9]+)*)\/edit$/.exec(p);
      if (req.method === 'POST' && edit && edit[1].length <= 160) {
        if (env.BDO_SITEMAIL_PRIVATE_WRITES_ENABLED !== '1') return reject(403, 'writes_disabled');
        const b = await body(req);
        const bounds = { title: 240, text: 20000, note: 1000 };
        if (typeof b.title !== 'string' || typeof b.text !== 'string' ||
            Object.entries(b).some(([k,v]) => !Object.hasOwn(bounds,k) || typeof v !== 'string' || v.length > bounds[k])) {
          return reject(400, 'invalid_action');
        }
        const forwarded = Object.assign(Readable.from([Buffer.from(JSON.stringify(b))]), { method: 'POST', headers: { 'content-type': 'application/json' } });
        await kb.ownerRoute(forwarded, res, '/kb/api/entry/' + edit[1] + '/edit', u); return true;
      }
      const draftAction = /^\/drafts\/(d_[A-Za-z0-9_-]{4,80})\/(save|discard)$/.exec(sub);
      if (req.method === 'POST' && p.startsWith('/mailbox/') && (sub === '/drafts/new' || sub === '/move' || draftAction)) {
        if (env.BDO_SITEMAIL_PRIVATE_WRITES_ENABLED !== '1') return reject(403, 'writes_disabled');
        const b = await body(req);
        let safe;
        const fields = (...allowed) => Object.keys(b).every(k => allowed.includes(k));
        const text = (field, max) => !(field in b) || (typeof b[field] === 'string' && b[field].length <= max);
        if (sub === '/drafts/new' && fields('reply_to_id','subject','body') && item.test(b.reply_to_id || '') && text('subject',200) && text('body',20000)) {
          safe = { reply_to_id: b.reply_to_id, subject: b.subject, body: b.body };
        } else if (sub === '/move' && fields('id','folder') && item.test(b.id || '') && ['inbox','spam','trash','archive'].includes(b.folder)) {
          safe = { id: b.id, folder: b.folder };
        } else if (draftAction && ((draftAction[2] === 'discard' && fields()) || (draftAction[2] === 'save' && fields('subject','body') && text('subject',200) && text('body',20000)))) {
          safe = { subject: b.subject, body: b.body };
        }
        if (!safe) return reject(400, 'invalid_action');
        const forwarded = Object.assign(Readable.from([Buffer.from(JSON.stringify(safe))]), { method: 'POST', headers: { 'content-type': 'application/json' } });
        await mailbox.ownerRoute(forwarded, res, '/api/v2' + sub, u); return true;
      }
      return reject(404, 'not_found');
    } catch (e) {
      if (!res.headersSent) return reject(e instanceof SyntaxError || e.message === 'invalid_json' ? 400 : 503, e instanceof SyntaxError || e.message === 'invalid_json' ? 'invalid_json' : 'unavailable');
      return true;
    }
  }
  return { enabled: true, route, close() { mailbox.close(); kb.closeStreams?.(); } };
}

module.exports = { mountBestDealOnPrivate };

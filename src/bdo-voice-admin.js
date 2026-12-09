'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } = require('node:crypto');

const ADMIN_PATH = '/internal/bdo/voice-providers';
const PROVIDERS = ['grok', 'openai'];
const TOKEN = /^[0-9a-f]{64}$/;
const KEY = {
  grok: /^xai-[a-zA-Z0-9_-]{20,300}$/,
  openai: /^sk-[a-zA-Z0-9_-]{20,300}$/,
};
const PROJECT = /^proj_[a-zA-Z0-9]{8,100}$/;
const AUDIT_LIMIT = 96;
const AAD = Buffer.from('bestdealon:voice-admin:v1');
const existsProvider = p => typeof p === 'string' && PROVIDERS.includes(p);
function err(code) { return Object.assign(new Error(code), { code }); }
function emptyState() {
  return { version:1, active:'grok', providers:{ grok:null, openai:null },
    linked:{ grok:false, openai:false }, unlinked:{ grok:false, openai:false },
    revision:{ grok:0, openai:0 }, audit:[] };
}
function usableKey(provider, value) {
  return typeof value === 'string' && KEY[provider].test(value) ? value : null;
}
function ensureFlags(state) {
  for (const name of ['linked', 'unlinked', 'enabled']) {
    if (!state[name] || typeof state[name] !== 'object' || Array.isArray(state[name])) state[name] = {};
    for (const p of PROVIDERS) if (typeof state[name][p] !== 'boolean') state[name][p] = name === 'enabled' && (p === 'grok' || state.active === p);
  }
}
function credential(provider, state, envKeys) {
  if (state.unlinked[provider]) return null;
  const saved = usableKey(provider, state.providers[provider]);
  const server = usableKey(provider, envKeys?.[provider]);
  return saved ? {key:saved,source:'entered'} : server ? {key:server,source:'server'} : null;
}
function present(state, envKeys, routingMode, readyFor, verified) {
  ensureFlags(state);
  const views = Object.fromEntries(PROVIDERS.map(provider => {
    const candidate = credential(provider, state, envKeys);
    const connected = candidate != null && verified(provider, candidate.key);
    const ready = connected && readyFor(provider) === true;
    const enabled = state.enabled[provider] && !state.unlinked[provider];
    return [provider,{connected,ready,enabled,can_activate:ready,source:connected ? candidate.source : null,
      server_available:connected && candidate.source === 'server', key:connected ? candidate.key : null}];
  }));
  const selected = existsProvider(state.active) && views[state.active].enabled ? state.active : null;
  const eligible = p => p && views[p].enabled && views[p].ready;
  const active = eligible(selected) ? selected : PROVIDERS.find(eligible) || null;
  return { body:{ active, selected, answering:routingMode === 'legacy_router' ? 'grok' : active,
    ...(routingMode ? {routing_mode:routingMode} : {}),
    providers:Object.fromEntries(PROVIDERS.map(p => { const {key,...card} = views[p]; return [p,card]; })) },
    keys:Object.fromEntries(PROVIDERS.map(p => [p,views[p].key])) };
}
function safeState(s) {
  if (!s || s.version !== 1 || (s.active !== null && !existsProvider(s.active)) || !s.providers ||
      PROVIDERS.some(p => s.providers[p] !== null && (typeof s.providers[p] !== 'string' || !KEY[p].test(s.providers[p]))) ||
      !s.revision || PROVIDERS.some(p => !Number.isSafeInteger(s.revision[p]) || s.revision[p] < 0) ||
      !Array.isArray(s.audit) || s.audit.length > AUDIT_LIMIT) throw err('vault_unavailable');
  for (const entry of s.audit) {
    if (!entry || typeof entry.at !== 'string' || !['save','remove','activate','deactivate','bind_server'].includes(entry.action) ||
        !existsProvider(entry.provider) || (entry.active !== null && !existsProvider(entry.active))) throw err('vault_unavailable');
  }
  return s;
}
function vaultFor({ dataDir, encryptionSecret }) {
  if (!path.isAbsolute(dataDir || '') || !TOKEN.test(encryptionSecret || '')) throw err('vault_unavailable');
  const key = Buffer.from(encryptionSecret, 'hex');
  const file = path.join(dataDir, 'bdo-voice-providers.enc.json');
  const lock = file + '.lock';
  function load() {
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 128 * 1024 || (stat.mode & 0o077)) throw err('vault_unavailable');
      const envelope = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (envelope.v !== 1 || !/^[a-zA-Z0-9_-]{16}$/.test(envelope.iv || '') ||
          !/^[a-zA-Z0-9_-]{22}$/.test(envelope.tag || '') ||
          !/^[a-zA-Z0-9_-]{1,120000}$/.test(envelope.data || '')) throw err('vault_unavailable');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64url'));
      decipher.setAAD(AAD);
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
      const body = Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64url')), decipher.final()]);
      return safeState(JSON.parse(body.toString('utf8')));
    } catch (e) {
      if (e.code === 'ENOENT' && fd == null) return emptyState();
      throw err('vault_unavailable');
    } finally { if (fd != null) fs.closeSync(fd); }
  }
  function persist(state) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(AAD);
    const data = Buffer.concat([cipher.update(JSON.stringify(safeState(state))), cipher.final()]);
    const body = JSON.stringify({ v:1, iv:iv.toString('base64url'), tag:cipher.getAuthTag().toString('base64url'), data:data.toString('base64url') });
    const tmp = file + '.' + randomBytes(12).toString('hex') + '.tmp';
    let fd, dirFd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, body);
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = null;
      fs.renameSync(tmp, file);
      dirFd = fs.openSync(dataDir, 'r');
      fs.fsyncSync(dirFd);
    } finally {
      if (fd != null) fs.closeSync(fd);
      if (dirFd != null) fs.closeSync(dirFd);
      try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  function update(mutator) {
    let fd;
    try { fd = fs.openSync(lock, 'wx', 0o600); }
    catch (e) { throw err(e.code === 'EEXIST' ? 'voice_settings_busy' : 'vault_unavailable'); }
    try {
      const state = load();
      mutator(state);
      persist(state);
      return state;
    } finally { try { fs.closeSync(fd); } finally { fs.unlinkSync(lock); } }
  }
  return { load, update };
}

function createProviderKeyCheck({ projectId, fetchImpl = globalThis.fetch } = {}) {
  return async (provider, candidate) => {
    if (!existsProvider(provider) || typeof candidate !== 'string' || !KEY[provider].test(candidate)) return 'invalid';
    const headers = { Authorization:'Bearer ' + candidate };
    if (provider === 'openai' && PROJECT.test(projectId || '')) headers['OpenAI-Project'] = projectId;
    const url = provider === 'openai' ? 'https://api.openai.com/v1/models/gpt-realtime-2.1' : 'https://api.x.ai/v1/api-key';
    try {
      const r = await fetchImpl(url, { method:'GET', redirect:'error', headers, signal:AbortSignal.timeout(3000) });
      try { await r.body?.cancel(); } catch { /* avoid retrieving provider payloads */ }
      if (r.ok) return 'valid';
      if ([400,401,403,404].includes(r.status)) return 'invalid';
    } catch { /* never retain or report exception text */ }
    return 'unavailable';
  };
}

async function readCommand(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw err('invalid_request');
  const chunks = []; let size = 0;
  // Iterator does not destroy the connection on a capped read. Discard remainder without storing.
  const iterator = req.iterator({ destroyOnReturn:false });
  try {
    for await (const chunk of iterator) {
      size += chunk.length;
      if (size > 2048) { req.resume(); throw err('invalid_request'); }
      chunks.push(chunk);
    }
  } catch { throw err('invalid_request'); }
  let obj;
  try { obj = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); } catch { throw err('invalid_request'); }
  if (!obj || Array.isArray(obj) || !existsProvider(obj.provider) || !['save','remove','activate','deactivate'].includes(obj.action)) throw err('invalid_request');
  if (Object.keys(obj).some(k => !['provider','action','key'].includes(k)) ||
      (obj.action === 'save' ? !Object.hasOwn(obj,'key') : Object.hasOwn(obj,'key'))) throw err('invalid_request');
  if (obj.action === 'save' && (typeof obj.key !== 'string' || !KEY[obj.provider].test(obj.key))) throw err('invalid_key');
  return obj;
}

const CODE_STATUS = { invalid_request:400, invalid_key:422, provider_unready:409, provider_not_connected:409,
  settings_changed:409, voice_settings_busy:409, credential_check_unavailable:503, vault_unavailable:503 };
function json(res, status, payload) {
  res.writeHead(status, { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store', 'x-content-type-options':'nosniff' });
  return res.end(JSON.stringify(payload));
}
function createBdoVoiceAdmin({ enabled, tenant, dataDir, authToken, encryptionSecret, validateKey, readyFor,
  envKeys = {}, routingMode, clock = Date.now } = {}) {
  if (routingMode != null && routingMode !== 'managed_router_enabled' && routingMode !== 'legacy_router') routingMode = undefined;
  if (enabled !== true || tenant?.id !== 'bestdealon' || typeof authToken !== 'string' ||
      !TOKEN.test(authToken) || !TOKEN.test(encryptionSecret || '') || authToken === encryptionSecret ||
      typeof validateKey !== 'function' || typeof readyFor !== 'function') return null;
  let vault;
  try { vault = vaultFor({ dataDir, encryptionSecret }); } catch { return null; }
  const expected = Buffer.from(authToken, 'hex');
  // At most one validation per exact provider/key per minute (short retry on outage).
  // Never cache authorization in the vault across restarts or use the old key's verdict after rotation.
  const checks = Object.create(null);
  function probe(provider, key, force = false) {
    const old = checks[provider];
    if (old?.key === key && (old.pending || (!force && old.expires > clock()))) return old.promise;
    const item = {key,pending:true,...(old?.key === key ? {result:old.result,expires:old.expires} : {})};
    checks[provider] = item;
    item.promise = Promise.resolve().then(() => validateKey(provider,key)).catch(() => 'unavailable').then(result => {
      item.pending = false;
      item.result = result;
      item.expires = clock() + (result === 'valid' ? 60000 : 5000);
      return result;
    });
    return item.promise;
  }
  function verified(provider, key) {
    const last = checks[provider];
    return last?.key === key && last.result === 'valid' && last.expires > clock();
  }
  async function requireValid(provider, key) {
    const result = await probe(provider,key,true);
    if (result === 'invalid') throw err('invalid_key');
    if (result !== 'valid') throw err('credential_check_unavailable');
  }
  async function readResolved({ routing = false } = {}) {
    const before = vault.load();
    ensureFlags(before);
    await Promise.all(PROVIDERS.map(p => {
      if (routing && !before.enabled[p]) return null;
      const candidate = credential(p,before,envKeys);
      return candidate && probe(p,candidate.key);
    }));
    // Re-read after I/O: concurrent unlink/deactivation must win over validation.
    const state = vault.load();
    return { state, ...present(state,envKeys,routingMode,readyFor,verified) };
  }
  const requireReady = provider => { if (readyFor(provider) !== true) throw err('provider_unready'); };
  async function route(req, res) {
    if (req.url !== ADMIN_PATH) return json(res, 404, { error:'not_found' });
    const header = req.headers.authorization;
    const match = typeof header === 'string' && /^Bearer ([0-9a-f]{64})$/.exec(header);
    if (!match || !timingSafeEqual(expected, Buffer.from(match[1], 'hex'))) return json(res, 404, { error:'not_found' });
    if (req.headers.origin || req.headers['sec-fetch-mode']) return json(res, 403, { error:'forbidden' });
    if (req.method !== 'POST' && req.method !== 'GET') return json(res, 405, { error:'method_not_allowed' });
    try {
      if (req.method === 'GET') return json(res, 200, (await readResolved()).body);
      const command = await readCommand(req);
      const { action, provider, key } = command;
      let snapshot;
      if (action === 'save') await requireValid(provider,key);
      if (action === 'activate') {
        const before = vault.load();
        ensureFlags(before);
        const candidate = credential(provider,before,envKeys);
        if (!candidate) throw err('provider_not_connected');
        snapshot = { key:candidate.key, revision:before.revision[provider] };
        requireReady(provider);
        await requireValid(provider,snapshot.key);
      }
      vault.update(state => {
        ensureFlags(state);
        if (action === 'save') {
          state.providers[provider] = key;
          state.unlinked[provider] = false;
          state.revision[provider]++;
        } else if (action === 'activate') {
          if (snapshot.revision !== state.revision[provider] || credential(provider,state,envKeys)?.key !== snapshot.key)
            throw err('settings_changed');
          requireReady(provider);
          state.active = provider;
          state.enabled[provider] = true;
          state.revision[provider]++;
        } else {
          state.enabled[provider] = false;
          if (action === 'remove') {
            state.providers[provider] = null;
            state.linked[provider] = false;
            state.unlinked[provider] = true;
          }
          state.revision[provider]++;
          if (state.active === provider) state.active = null;
        }
        state.audit.push({ at:new Date(clock()).toISOString(), action, provider, active:state.active });
        state.audit = state.audit.slice(-AUDIT_LIMIT);
      });
      return json(res, 200, (await readResolved()).body);
    } catch (e) {
      const code = Object.hasOwn(CODE_STATUS, e?.code || '') ? e.code : 'vault_unavailable';
      return json(res, CODE_STATUS[code], { error:code });
    }
  }
  async function snapshotForRouting() {
    const { state, body, keys } = await readResolved({ routing:true });
    const provider = body.active;
    if (!provider) return null;
    return { provider, key:keys[provider], direct:provider === 'grok' && state.providers.grok == null };
  }
  return { route, snapshotForRouting };
}
module.exports = { ADMIN_PATH, createBdoVoiceAdmin, createProviderKeyCheck, vaultFor };

'use strict';
// Multi-tenant config. Each tenant is a JSON file in TENANTS_DIR. Secrets are NEVER in tenant files:
// they are references ("env:NAME") resolved at runtime, or values in the encrypted SecretStore.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { validateBrand } = require('./brand');

const E164 = /^\+[1-9]\d{7,14}$/;
const ID = /^[a-z0-9][a-z0-9-]{1,40}$/;

function validateTenant(t) {
  const errs = [];
  if (!ID.test(t.id || '')) errs.push('id must be lowercase slug');
  if (!t.name) errs.push('name required');
  if (!Array.isArray(t.numbers) || !t.numbers.every((n) => E164.test(n))) errs.push('numbers must be E.164 array');
  if (!Array.isArray(t.link_allowlist) || !t.link_allowlist.length) errs.push('link_allowlist required');
  else if (!t.link_allowlist.every((d) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d))) errs.push('link_allowlist must be bare domains');
  if (t.transfer_target && !/^(tel:\+[1-9]\d{7,14}|sip:[^\s]+)$/.test(t.transfer_target)) errs.push('transfer_target must be tel:+E164 or sip:');
  if (t.hours && !(t.hours.tz && /^\d\d:\d\d$/.test(t.hours.open) && /^\d\d:\d\d$/.test(t.hours.close))) errs.push('hours needs tz, open, close (HH:MM)');
  for (const [k, v] of Object.entries(t.secrets || {})) if (!/^env:[A-Z][A-Z0-9_]*$|^store:[a-z0-9_.-]+$/.test(String(v))) errs.push(`secrets.${k} must be env:NAME or store:KEY reference, never a value`);
  if (t.payments_enabled) errs.push('payments are never supported');
  if (t.known_callers != null) {
    if (typeof t.known_callers !== 'object' || Array.isArray(t.known_callers)) errs.push('known_callers must be an object of E.164 number -> {name, role?, greeting?}');
    else for (const [n, v] of Object.entries(t.known_callers)) {
      if (!E164.test(n)) errs.push(`known_callers key ${n} must be E.164`);
      if (!v || typeof v.name !== 'string' || !v.name.trim() || v.name.length > 40) errs.push(`known_callers.${n}.name required (max 40)`);
      if (v && v.role != null && (typeof v.role !== 'string' || v.role.length > 120)) errs.push(`known_callers.${n}.role max 120 chars`);
      if (v && v.greeting != null && (typeof v.greeting !== 'string' || v.greeting.length > 200)) errs.push(`known_callers.${n}.greeting max 200 chars`);
      if (v && Object.keys(v).some((k) => !['name', 'role', 'greeting'].includes(k))) errs.push(`known_callers.${n} allows only name, role, greeting`);
    }
  }
  for (const k of ['returning_caller_include_unconfirmed', 'bdo_caller_lookup', 'callback_offer']) if (t[k] != null && typeof t[k] !== 'boolean') errs.push(`${k} must be true/false`);
  if (t.welcome_back != null && (typeof t.welcome_back !== 'string' || !t.welcome_back.includes('{name}') || t.welcome_back.length > 200 || /[\r\n<>]/.test(t.welcome_back))) errs.push('welcome_back must be one line with {name}, max 200');
  if (t.bdo_caller_lookup === true && t.id !== 'bestdealon') errs.push('bdo_caller_lookup is only for the bestdealon tenant');
  if (t.support_email != null && !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(t.support_email)) errs.push('support_email must be an email address');
  errs.push(...validateBrand(t.brand));
  if (t.take_message != null) {
    const m = t.take_message;
    if (typeof m !== 'object' || Array.isArray(m) || Object.keys(m).some((k) => !['enabled', 'record_audio', 'deliver'].includes(k))) errs.push('take_message allows only enabled, record_audio, deliver');
    else {
      if (m.enabled != null && typeof m.enabled !== 'boolean') errs.push('take_message.enabled must be true/false');
      if (m.record_audio != null && typeof m.record_audio !== 'boolean') errs.push('take_message.record_audio must be true/false');
      if (m.deliver != null && !['outbox', 'email'].includes(m.deliver)) errs.push('take_message.deliver must be outbox or email');
      if (m.deliver === 'email' && !(t.brand && t.brand.email_from)) errs.push('take_message.deliver email needs brand.email_from');
    }
  }
  if (t.twilio != null) {
    const tw = t.twilio;
    if (typeof tw !== 'object' || Array.isArray(tw)) errs.push('twilio must be an object');
    else {
      if (tw.account_sid != null && !/^AC[0-9a-f]{32}$/.test(tw.account_sid)) errs.push('twilio.account_sid must be AC + 32 hex');
      if (tw.api_key_sid != null && !/^SK[0-9a-f]{32}$/.test(tw.api_key_sid)) errs.push('twilio.api_key_sid must be SK + 32 hex');
      for (const k of ['account_sid_env', 'api_key_sid_env']) if (tw[k] != null && !/^[A-Z][A-Z0-9_]{2,63}$/.test(tw[k])) errs.push(`twilio.${k} must be an env var name`);
      if (tw.api_key_sid_env != null && !(t.secrets || {}).twilio_api_key_secret) errs.push('twilio.api_key_sid_env needs secrets.twilio_api_key_secret');
      if (tw.api_key_sid != null && !(t.secrets || {}).twilio_api_key_secret) errs.push('twilio.api_key_sid needs secrets.twilio_api_key_secret');
      if (tw.webhook_keys != null) {
        if (typeof tw.webhook_keys !== 'object' || Array.isArray(tw.webhook_keys)) errs.push('twilio.webhook_keys must map sharedKeyId -> secret name');
        else for (const [id, name] of Object.entries(tw.webhook_keys)) {
          if (!/^webhooks_sharedkey_[A-Za-z0-9]{26}$/.test(id)) errs.push(`twilio.webhook_keys key ${id} must be webhooks_sharedkey_ + 26 chars`);
          if (!/^[a-z0-9_]{1,40}$/.test(String(name)) || !(t.secrets || {})[name]) errs.push(`twilio.webhook_keys.${id} must name a secret in secrets`);
        }
      }
      if (tw.require_shared_key != null && typeof tw.require_shared_key !== 'boolean') errs.push('twilio.require_shared_key must be true/false');
      if (tw.require_shared_key && !Object.keys(tw.webhook_keys || {}).length) errs.push('twilio.require_shared_key needs webhook_keys');
    }
  }
  return errs;
}

const DEFAULTS = {
  voice: 'eve',
  disclosure: 'Hi, you have reached {name}. This call may be recorded and is answered by an AI assistant.',
  approval_mode: true,
  order_lookup_enabled: false,
  max_call_seconds: 900,
  blocked_topics: [],
};

class TenantRegistry {
  constructor(dir, { skipExample = false } = {}) { this.dir = dir; this.skipExample = skipExample; this.byId = new Map(); this.byNumber = new Map(); this.files = new Map(); if (dir) this.loadDir(dir); }
  // In live mode, EXAMPLE tenant files (seeded demo data with 555 numbers) are ignored so they never route calls or block readiness.
  loadDir(dir) { for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) { const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (this.skipExample && raw._note && /EXAMPLE/.test(raw._note)) continue; const t = this.add(raw); if (t && t.id) this.files.set(t.id, f); } }
  add(raw) {
    const t = { ...DEFAULTS, ...raw };
    const errs = validateTenant(t);
    if (errs.length) throw Object.assign(new Error('invalid tenant ' + (raw.id || '?') + ': ' + errs.join('; ')), { status: 400 });
    if (this.byId.has(t.id)) throw Object.assign(new Error('tenant exists'), { status: 409 });
    for (const n of t.numbers) if (this.byNumber.has(n)) throw Object.assign(new Error('number already assigned to another tenant'), { status: 409 });
    this.byId.set(t.id, t); for (const n of t.numbers) this.byNumber.set(n, t.id);
    return t;
  }
  get(id) { return this.byId.get(id) || null; }
  forNumber(num) { const id = this.byNumber.get(normNumber(num)); return id ? this.byId.get(id) : null; }
  save(t) { if (!this.dir) return; fs.writeFileSync(path.join(this.dir, this.files.get(t.id) || (t.id + '.json')), JSON.stringify(t, null, 2)); } // rewrite the file it was loaded from, so a save never leaves two files claiming one number
  // Explicit durable save for guarded BDO configuration writes. Existing callers of save() are unchanged.
  saveAtomic(t) {
    if (!this.dir || !this.files.has(t.id) || !this.byId.has(t.id)) throw Error('tenant_storage_unavailable');
    const out = path.join(this.dir, this.files.get(t.id));
    const tmp = out + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      try { fs.writeFileSync(fd, JSON.stringify(t, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, out);
      const dir = fs.openSync(this.dir, 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    } finally { try { fs.unlinkSync(tmp); } catch {} }
  }
  list() { return [...this.byId.values()]; }
}

function normNumber(s) {
  s = String(s || '').replace(/^sip:/, '').replace(/^tel:/, '').split(/[@;]/)[0].replace(/[^\d+]/g, '');
  if (/^\d{10}$/.test(s)) s = '+1' + s; else if (/^1\d{10}$/.test(s)) s = '+' + s;
  return s;
}

// Encrypted per-tenant secret store (AES-256-GCM). Keys are namespaced "<tenant>.<name>", so one tenant's
// tools can never resolve another tenant's token. Master key comes from env PA_MASTER_KEY (32-byte base64).
class SecretStore {
  constructor(file, masterKeyB64) {
    this.file = file; this.key = masterKeyB64 ? Buffer.from(masterKeyB64, 'base64') : null;
    if (this.key && this.key.length !== 32) throw new Error('PA_MASTER_KEY must be 32 bytes base64');
    this.data = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  }
  put(tenantId, name, value) {
    if (!this.key) throw new Error('secret store has no master key');
    const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    c.setAAD(Buffer.from(tenantId + '.' + name));
    const ct = Buffer.concat([c.update(String(value), 'utf8'), c.final()]);
    this.data[tenantId + '.' + name] = [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
    if (this.file) { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.data), { mode: 0o600 }); }
    return 'store:' + name;
  }
  get(tenantId, name) {
    const v = this.data[tenantId + '.' + name]; if (!v || !this.key) return null;
    const [iv, tag, ct] = v.split('.').map((s) => Buffer.from(s, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, iv); d.setAAD(Buffer.from(tenantId + '.' + name)); d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  }
}

// Resolve a tenant secret reference. Isolation: a tenant can only read refs declared in its own config.
function resolveSecret(tenant, name, { env = process.env, store } = {}) {
  const ref = (tenant.secrets || {})[name]; if (!ref) return null;
  if (ref.startsWith('env:')) return env[ref.slice(4)] || null;
  if (ref.startsWith('store:') && store) return store.get(tenant.id, ref.slice(6));
  return null;
}

module.exports = { TenantRegistry, SecretStore, resolveSecret, validateTenant, normNumber };

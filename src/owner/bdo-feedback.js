'use strict';
// PIN-gated owner feedback. Append-only, per tenant, on disk. Records stay unreviewed
// (approval false) no matter what the file or the model claims. Content is untrusted data.
const fs = require('fs');
const path = require('path');

const FEEDBACK_QUESTION = 'Would you like to leave any feedback for the team?';
const PROV = /^[a-z0-9_.:-]{1,64}$/;

function redactFeedback(s) {
  let t = String(s || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
  t = t.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]');
  t = t.replace(/(?:\d[ -]?){13,19}/g, '[redacted]');
  t = t.replace(/\+?\d[\d\s().-]{8,}\d/g, (m) => (m.replace(/\D/g, '').length >= 10 ? '[phone]' : m));
  t = t.replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[redacted]');
  t = t.replace(/\b\d{4,8}\b/g, '[redacted]');
  return t.replace(/\s+/g, ' ').trim().slice(0, 2000);
}

function present(rec, tenant) {
  if (!rec || rec._unreadable || rec.tenant !== tenant) return null;
  const provenance = PROV.test(String(rec.provenance || '')) ? String(rec.provenance) : 'unknown';
  return {
    id: String(rec.id || '').slice(0, 80),
    at: typeof rec.at === 'string' ? rec.at.slice(0, 40) : null,
    tenant,
    call_id: rec.call_id == null ? null : String(rec.call_id).slice(0, 80),
    content: String(rec.content || '').slice(0, 2000),
    status: 'unreviewed',
    approval: false,
    provenance,
    kb_applied: false,
    email_sent: false,
    untrusted: true,
  };
}

function readRaw(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { out.push({ _unreadable: true }); }
  }
  return out;
}

function durableAppend(file, line) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeSync(fd, line);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.chmodSync(file, 0o600);
}

class FeedbackStore {
  constructor({ file, write = null } = {}) { this.file = file; this.write = write; }
  append(rec) {
    if (!this.file) throw new Error('no_feedback_file');
    if (!rec || rec.tenant == null || rec.approval !== false || rec.status !== 'unreviewed' || rec.kb_applied !== false || rec.email_sent !== false) throw new Error('refused_record');
    const line = JSON.stringify(rec) + '\n';
    if (this.write) this.write(this.file, line); else durableAppend(this.file, line);
    const seen = readRaw(this.file).filter((r) => r && r.id === rec.id && r.tenant === rec.tenant);
    if (seen.length !== 1) throw new Error('persist_unconfirmed');
    const shown = present(seen[0], rec.tenant);
    if (!shown || shown.approval !== false || shown.status !== 'unreviewed' || shown.kb_applied !== false) throw new Error('persist_unconfirmed');
    return shown;
  }
  read(tenant) {
    if (!tenant || !this.file) return [];
    return readRaw(this.file).map((r) => present(r, tenant)).filter(Boolean);
  }
}

module.exports = {FEEDBACK_QUESTION, redactFeedback, FeedbackStore, readRaw};

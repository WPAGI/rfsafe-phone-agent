'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parse } = require('./kb');
const DOMAIN = 'bestdealon.app';
const ID = 'bestdealon';
const PREFIX = '/internal/bdo/sitemail';
const contains = (a, b) => a === b || (!path.relative(a,b).startsWith('..' + path.sep) && path.relative(a,b) !== '..' && !path.isAbsolute(path.relative(a,b)));
const canonical = p => { try { return fs.realpathSync(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

function buildBdoCatalog({ tenants, dirsFor }) {
  return id => {
    const t = tenants.get(id);
    if (id !== ID || t?.id !== ID || t.brand?.site !== DOMAIN) throw new Error('bdo_catalog_unavailable');
    const dirs = dirsFor(t).map(canonical).filter(Boolean);
    const otherDirs = tenants.list().filter(other => other.id !== ID).flatMap(dirsFor).map(canonical).filter(Boolean);
    if (!dirs.length || dirs.some(a => otherDirs.some(b => contains(a,b) || contains(b,a)))) throw new Error('bdo_catalog_unavailable');
    const entries = [];
    const slugs = new Set();
    let total = 0;
    function walk(dir) {
      for (const ent of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
        if (++total > 10000) throw new Error('bdo_catalog_limit');
        const file = path.join(dir,ent.name);
        if (ent.isDirectory()) { walk(file); continue; }
        // Never follow links or open special files. The phone KB root is trusted and must not be web-writable.
        if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
        const slug = ent.name.slice(0,-3);
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 160 || slugs.has(slug)) continue;
        const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
        let document; let st;
        try {
          st = fs.fstatSync(fd);
          if (!st.isFile() || st.size > 262144) continue;
          document = parse(fs.readFileSync(fd,'utf8'),file);
        } finally { fs.closeSync(fd); }
        slugs.add(slug);
        entries.push({ slug, title:document.title, text:document.body.trim(), aliases:document.aliases,
          source:document.source || '', updated:st.mtime.toISOString(), kind:document.curated?'curated':'base', enabled:true });
      }
    }
    for (const dir of [...new Set(dirs)]) walk(dir);
    return { tenant:ID, entries };
  };
}

function mountBdoSiteMail(d, log = () => {}) {
  if (d.env?.BDO_SITEMAIL_PRIVATE_ENABLED !== '1') return null;
  try {
    const tenant = d.tenants.get?.(ID);
    if (tenant?.id !== ID || tenant.brand?.site !== DOMAIN || typeof d.bestDealOnCatalog !== 'function' ||
        (d.mode !== 'live' && typeof d.bdoSiteMailFetch !== 'function')) throw new Error('bdo_sitemail_config');
    return require('../vendor/sitemail/bestdealon-private').mountBestDealOnPrivate({
      env:d.env, tenant, dataDir:d.dataDir, bestDealOnCatalog:d.bestDealOnCatalog, fetchImpl:d.bdoSiteMailFetch,
    });
  } catch {
    // A missing optional module setting cannot take down the working voice path; do not log credentials.
    log('bdo_sitemail.disabled', { reason:'configuration_invalid' });
    return null;
  }
}
module.exports = { buildBdoCatalog, mountBdoSiteMail, PREFIX };

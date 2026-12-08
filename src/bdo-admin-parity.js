'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { newsletterRows } = require('./admin');
const edgeHistory=require('./bdo-edge-history');
const { makeBdoLocal } = require('./bdo-admin-local');
const { readJsonl, scrub } = require('./owner/summary');

const DOMAIN = 'bestdealon.app';
const TENANT = 'bestdealon';
const PREFIX = '/internal/bdo-parity/v1/';
const FILES = {
  'calls': ['at','ended_at','tenant','direction','caller','seconds','summary','kb_queries','tools','newsletter_optin'],
  'newsletter': ['name','email','tenant','confirmed_at','source','consent_method','unsubscribed_at','phone','email_optin','sms_optin','sms_requested_at','sms_confirmed_at','sms_stopped_at'],
  'kb-gaps': ['at','tenant','channel','reason','question'],
  'sent-texts': ['at','channel','status','tenant','to','text'],
  'sent-emails': ['at','channel','status','tenant','to','subject','text'],
};
const names = { 'kb-gaps':'kb-gaps.csv','sent-texts':'sent-texts.csv','sent-emails':'sent-emails.csv',calls:'calls.csv',newsletter:'newsletter.csv' };
const CAP = Object.freeze({ write:false, send:false });
const EDGE = Object.freeze({ ...CAP, draft_run:false, model_grade:false, fixture_check:true });
const NL = new Set(['confirmed','unsubscribed','sms_pending','sms_confirmed','sms_stopped']);
const VIA = new Set(['phone','sms','email','web','admin','api','voice','website']);
const clip = (v,n=240) => typeof v === 'string' ? v.slice(0,n) : '';
const membership = v => ['subscribed','pending','unsubscribed'].includes(v) ? v : '';
const mine = r => r && r.tenant === TENANT;
const newest = rows => rows.slice().sort((a,b)=>String(b.at || '').localeCompare(String(a.at || '')));
const hash = s => crypto.createHash('sha256').update(s).digest();

function cell(v) {
  let s = String(v ?? '').replace(/\u0000/g,'');
  // Spreadsheet apps may ignore leading spaces, tabs, BOM and other controls when interpreting formulas.
  if (/^[\t\r\n]|^[\p{White_Space}\p{Cf}\p{Cc}]*[=+@\-＝＋＠－]/u.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g,'""') + '"';
}
const csv = (cols, rows) => [cols.join(','), ...rows.map(row=>cols.map(k=>cell(row[k])).join(','))].join('\r\n') + '\r\n';
const select = (row, cols) => Object.fromEntries(cols.map(k=>[k,clip(row[k],2000)]));

function createBdoParity(d = {}) {
  const local=makeBdoLocal(d);
  const key = d.env?.BDO_OPS_READ_KEY;
  const enabled = d.env?.BDO_OPS_READ_ENABLED === '1' && /^[a-zA-Z0-9_-]{43,128}$/.test(key || '');
  const expected = hash('Bearer '+key);
  const edgePath = d.dataDir && path.join(d.dataDir, 'edge-testing', DOMAIN+'.json');
  const list = (all = false) => newsletterRows(d.newsletterFile,{ all, tenant:TENANT }).filter(mine);
  const consentCounts = rows => ({
    email_subscribed:rows.filter(x => x.email_optin==='subscribed').length,
    sms_subscribed:rows.filter(x => x.sms_optin==='subscribed').length,
    sms_pending:rows.filter(x => x.sms_optin==='pending').length,
    email_unsubscribed:rows.filter(x => x.email_optin==='unsubscribed').length,
    sms_unsubscribed:rows.filter(x => x.sms_optin==='unsubscribed').length,
  });
  const events = () => newest(readJsonl(d.newsletterFile).filter(r => mine(r) && NL.has(r.kind))).map(x=>({
    at:clip(x.at,45),event:x.kind,via:VIA.has(x.source) ? x.source : (x.kind.startsWith('sms_')?'sms':'email'),
  }));
  function cases() {
    const { EdgeStore } = require('../vendor/sitemail/src/edgetest/store');
    const { normalize } = require('../vendor/sitemail/src/edgetest/importer');
    const parent=path.dirname(edgePath);
    try { if (fs.realpathSync(parent)!==path.join(fs.realpathSync(d.dataDir),'edge-testing')) throw new Error('invalid_edge_directory'); }
    catch(e) { if(e.code!=='ENOENT')throw e; }
    // Native store treats an unreadable file like a fresh store. Surface corrupt/denied storage instead.
    let present = true;
    try { present = fs.lstatSync(edgePath).isFile(); }
    catch (e) { if (e.code !== 'ENOENT') throw e; present = false; }
    if (present) {
      const verified = JSON.parse(fs.readFileSync(edgePath,'utf8'));
      if (!verified || verified.v !== 1) throw new Error('invalid_edge_store');
    } else {
      // A missing file is an empty native store; do not follow non-regular entries or create anything.
      try { fs.lstatSync(edgePath); throw new Error('invalid_edge_store'); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    const store = new EdgeStore({file:edgePath});
    return { store, normalize };
  }
  const shape = (view, items, extra={}, cap=CAP) => ({site:DOMAIN,view,items:items.slice(0,100),total:items.length,capabilities:cap,...extra});
  const json = (res,status,body) => {
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    res.end(JSON.stringify(body));
  };
  function exportRows(kind) {
    if (kind==='newsletter') { if (!d.newsletterFile) throw new Error('unavailable'); return list().map(r=>select(r,FILES.newsletter)); }
    if (kind==='calls') {
      return newest(d.callRecords.read().filter(mine)).map(r=>({
        ...select(r,FILES.calls), seconds:Number.isFinite(r.seconds)?r.seconds:'',
        caller:r.caller ? 'ending '+String(r.caller).replace(/\D/g,'').slice(-4) : '',
        summary:scrub(r.summary,600), kb_queries:(Array.isArray(r.kb_queries)?r.kb_queries:[]).slice(0,15).map(q=>scrub(q,160)).join(' | '),
        tools:(Array.isArray(r.tools)?r.tools:[]).slice(0,30).map(v=>clip(v,80)).join(' '), newsletter_optin:r.newsletter_optin?'yes':'no',
      }));
    }
    if (kind==='kb-gaps') {
      if (!d.kbGapFile) throw new Error('unavailable');
      return newest(readJsonl(d.kbGapFile).filter(mine)).map(r=>({...select(r,FILES[kind]),question:scrub(r.question,500)}));
    }
    const ch=kind==='sent-emails'?'email':'sms';
    return newest(d.sentMessages.list(ch,{tenant:TENANT}).filter(r=>mine(r) && r.channel===ch)).map(r=>({
      ...select(r,FILES[kind]), text:clip(r.text,100000),
    }));
  }
  async function route(req,res,u) {
    const kind=u.pathname.startsWith(PREFIX)?u.pathname.slice(PREFIX.length):'';
    if (!enabled || !['GET','POST'].includes(req.method) || u.search || req.headers.origin!==undefined ||
        req.headers['sec-fetch-mode']!==undefined || req.headers['sec-fetch-site']!==undefined) return json(res,404,{error:'not_found'});
    const tenant=d.tenants?.get?.(TENANT);
    if (tenant?.id!==TENANT || tenant.brand?.site!==DOMAIN) return json(res,404,{error:'not_found'});
    try {
      if(req.method==='POST') return json(res,200,await local.route(req,kind,cases,tenant));
      const auth=req.headers.authorization;
      if (typeof auth!=='string' || auth.length>160 || !crypto.timingSafeEqual(expected,hash(auth))) return json(res,401,{error:'unauthorized'});
      if(kind==='newsletter/drafts' && local.enabled) return json(res,200,shape(kind,local.drafts(),{}, {...CAP,save_draft:true}));
      if (kind==='subscribers' || kind==='newsletter') {
        if (!d.newsletterFile) return json(res,503,{error:'source_unavailable'});
        const rows=list(true);
        if (kind==='newsletter') return json(res,200,shape(kind,events(),{counts:consentCounts(rows)},{...CAP,save_draft:local.enabled}));
        const projected=local.subscriberMetadata.project(rows.slice(0,100)).map(r=>({name:clip(r.name,100),email:clip(r.email,254),phone:clip(r.phone,24),
          email_optin:membership(r.email_optin),sms_optin:membership(r.sms_optin),id:local.subscriberId(r),
          ...(local.subscriberMetadata.active?{display_name:r.display_name,metadata_revision:r.metadata_revision}:{})}));
        return json(res,200,shape(kind,projected,{counts:consentCounts(rows),total:rows.length},{...CAP,opt_out:local.enabled,edit_display_name:local.subscriberMetadata.active}));
      }
      if(/^edge-testing\/history\/[A-Za-z0-9._:-]{1,160}$/.test(kind)) {
        if(!edgePath)return json(res,503,{error:'source_unavailable'});
        return json(res,200,edgeHistory.history(cases,kind.slice('edge-testing/history/'.length)));
      }
      if (kind==='edge-testing' || /^edge-testing\/check\/[a-zA-Z0-9._:-]{1,160}$/.test(kind)) {
        if (!edgePath) return json(res,503,{error:'source_unavailable'});
        const { store, normalize } = cases();
        if (kind!=='edge-testing') {
          const test=store.test(kind.slice('edge-testing/check/'.length));
          if (!test || test.site!==DOMAIN || test.archived) return json(res,404,{error:'not_found'});
          const result=normalize(test);
          const baselines=store.runs(DOMAIN).filter(r=>store.result(r.id,test.id) && /^[A-Za-z0-9._:-]{1,160}$/.test(r.id||'')).slice(-20).reverse()
            .map(r=>({id:r.id,product_version:clip(r.product_version,40),run_number:Number.isSafeInteger(r.run_number)?r.run_number:null, verified_current_revision:store.result(r.id,test.id)?.fixture_revision===edgeHistory.fixtureRevision(test)}));
          return json(res,200,{site:DOMAIN,view:'edge-fixture-check',id:test.id,revision:edgeHistory.fixtureRevision(test),valid:result.ok,
            reasons:result.reasons||[],redactions:result.redactions||{},baselines,
            capabilities:{...EDGE,draft_run:local.actions(),model_grade:local.actions(),fixture_writes:local.edgeWrites,persist_dry_run:local.edgeWrites&&local.actions()}});
        }
        const runs=store.runs(DOMAIN);
        const items=store.tests(DOMAIN).map(t=>{
          const checked=normalize(t);
          const status=!checked.ok?'invalid_fixture':(runs.some(r=>store.result(r.id,t.id))?'has_saved_result':'saved');
          return {id:t.id,title:checked.ok?checked.test.subject:'Invalid saved fixture',created_at:clip(t.created,45),revision:edgeHistory.fixtureRevision(t),status};
        });
        return json(res,200,shape(kind,items,{saved_runs:runs.length},{...EDGE,draft_run:local.actions(),model_grade:local.actions(),fixture_writes:local.edgeWrites,persist_dry_run:local.edgeWrites&&local.actions()}));
      }
      if (kind.startsWith('export/')) {
        const name=kind.slice('export/'.length);
        if (!Object.hasOwn(FILES,name)) return json(res,404,{error:'not_found'});
        const rows=exportRows(name);
        res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="'+names[name]+'"',
          'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
        return res.end(csv(FILES[name],rows));
      }
      return json(res,404,{error:'not_found'});
    } catch(e) { if (!res.headersSent) return json(res,e.status||503,{error:e.status?e.code:'source_unavailable'}); }
  }
  return {route};
}
module.exports={createBdoParity,PREFIX};

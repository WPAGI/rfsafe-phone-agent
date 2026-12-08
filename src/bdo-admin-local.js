'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {createHash,createHmac,randomBytes,timingSafeEqual}=require('node:crypto');
const {Subscribers}=require('./subscribers');
const {newsletterRows}=require('./admin');
const edgeHistory=require('./bdo-edge-history');
const {createSubscriberMetadata}=require('./bdo-subscriber-metadata');

const SITE='bestdealon.app', TENANT='bestdealon';
const HEX=/^[a-f0-9]{64}$/, CASE=/^[A-Za-z0-9._:-]{1,160}$/;
const eq=(a,b)=>timingSafeEqual(createHash('sha256').update(a).digest(),createHash('sha256').update(b).digest());
function fault(status, code) { return Object.assign(new Error(code),{status,code}); }
const clip=(v,n)=>typeof v==='string'?v.slice(0,n):'';

async function payload(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw fault(415,'json_required');
  const chunks=[]; let size=0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    const b=Buffer.from(chunk); size+=b.length;
    if(size>48*1024) {req.resume();throw fault(413,'body_too_large');}
    chunks.push(b);
  }
  let v; try { v=JSON.parse(Buffer.concat(chunks)); } catch { throw fault(400,'invalid_json'); }
  if(!v || Array.isArray(v) || typeof v!=='object') throw fault(400,'invalid_json');
  return v;
}
const exact=(v, allowed)=>Object.keys(v).every(k=>allowed.includes(k));

function makeBdoLocal(d) {
  const writeKey=d.env?.BDO_PARITY_WRITE_KEY;
  const enabled=d.env?.BDO_PARITY_LOCAL_WRITES_ENABLED==='1' && HEX.test(writeKey||'') &&
    writeKey!==d.env.BDO_OPS_READ_KEY && path.isAbsolute(d.dataDir||'');
  const edgeWrites=enabled && d.env.BDO_PARITY_EDGE_WRITES_ENABLED==='1';
  const actions = () => enabled && d.env.BDO_PARITY_EDGE_REPLAY_ENABLED==='1' && typeof d.bdoEdgeModel?.fetch==='function' &&
    d.bdoEdgeModel.tenant===TENANT && typeof d.bdoEdgeModel.model==='string' && typeof d.bdoEdgeModel.definitions==='function';
  const tag=(key, stamp)=>createHmac('sha256',writeKey).update(JSON.stringify([key,stamp])).digest('hex');
  const fingerprint=r=>[r.email_optin,r.sms_optin,r.confirmed_at,r.unsubscribed_at,r.sms_requested_at,r.sms_confirmed_at,r.sms_stopped_at];
  const subscriberId=r=>enabled?tag([r.tenant,String(r.email||'').trim().toLowerCase(),r.phone||''].join('|'),fingerprint(r)):undefined;

  const subscriberMetadata=createSubscriberMetadata(d,{enabled,writeKey,subscriberId,
    list:()=>newsletterRows(d.newsletterFile,{all:true,tenant:TENANT})});

  function getDraftPath() {
    if(!enabled)throw fault(404,'not_found');
    const root=fs.realpathSync(d.dataDir);
    const ns=path.join(root,'bdo-admin-local-v1');
    return {ns,file:path.join(ns,'newsletter-drafts.json')};
  }
  function drafts() {
    const {ns,file}=getDraftPath();
    try {
      if(fs.realpathSync(ns)!==ns || !fs.lstatSync(file).isFile())throw fault(503,'source_unavailable');
      const db=JSON.parse(fs.readFileSync(file,'utf8'));
      if(db?.version!==1 || !Array.isArray(db.items))throw fault(503,'source_unavailable');
      return db.items;
    } catch(e) { if(e.code==='ENOENT')return []; throw e; }
  }
  function persist(items) {
    const {ns,file}=getDraftPath();
    fs.mkdirSync(ns,{mode:0o700,recursive:true});
    if(fs.realpathSync(ns)!==ns)throw fault(503,'source_unavailable');
    const tmp=file+'.'+randomBytes(12).toString('hex');
    try { fs.writeFileSync(tmp,JSON.stringify({version:1,items}),{flag:'wx',mode:0o600});fs.renameSync(tmp,file); }
    finally { fs.rmSync(tmp,{force:true}); }
  }
  const now=()=>new Date().toISOString();
  const draftRow=r=>({id:r.id,title:r.title,body:r.body,status:r.status,revision:r.revision,updated:r.updated});
  function saveDraft(kind,b) {
    const m=/^newsletter\/drafts(?:\/([a-f0-9]{32})(\/archive)?)?$/.exec(kind);
    if(!m)throw fault(404,'not_found');
    const arch=!!m[2];
    if (b.confirm!==(arch?'ARCHIVE_DRAFT':'SAVE_DRAFT') ||
        !exact(b,arch?['revision','confirm']:m[1]?['title','body','revision','confirm']:['title','body','confirm'])) throw fault(400,'invalid_action');
    if(!arch && (typeof b.title!=='string' || !b.title.trim() || b.title.length>200 ||
        typeof b.body!=='string' || b.body.length>20000)) throw fault(400,'invalid_draft');
    const items=drafts();
    const row=m[1]?items.find(r=>r.id===m[1]):null;
    if(m[1]&&!row)throw fault(404,'not_found');
    if(row && (!Number.isSafeInteger(b.revision)||row.revision!==b.revision||row.status!=='draft'))throw fault(409,'draft_changed');
    if(!row && items.length>=100)throw fault(409,'draft_limit');
    const r=row || {id:randomBytes(16).toString('hex'),revision:0};
    if(arch)r.status='archived';
    else Object.assign(r,{title:b.title.trim(),body:b.body,status:'draft'});
    r.updated=now(); r.revision++;
    if(!row)items.unshift(r);
    persist(items);
    return {ok:true,draft:draftRow(r)};
  }

  function optOut(b) {
    if(!exact(b,['id','channel','confirm'])||b.confirm!=='OPT_OUT'||(typeof b.id!=='string' || !HEX.test(b.id))||!['email','sms'].includes(b.channel))throw fault(400,'invalid_action');
    if(!d.newsletterFile)throw fault(503,'source_unavailable');
    const s=new Subscribers({file:d.newsletterFile,auditFile:path.join(path.dirname(d.newsletterFile),'subscriber-audit.jsonl')});
    const row=newsletterRows(d.newsletterFile,{all:true,tenant:TENANT}).find(r=>r.tenant===TENANT&&eq(subscriberId(r),b.id));
    if(!row)throw fault(404,'not_found');
    const {keyOf}=require('./subscribers');
    const result=s.unsubscribe(keyOf(row),b.channel,'bdo-owner-confirmed');
    if(!result.ok)throw fault(409,'consent_unchanged');
    return {ok:true,channel:b.channel,status:'unsubscribed'};
  }

  let running=false;
  async function dryRun(b, cases, tenant) {
    if(!actions())throw fault(404,'not_found');
    if(!exact(b,['id','baseline_run','confirm','persist','fixture_revision'])||b.confirm!=='DRY_RUN'||(typeof b.id!=='string'||!CASE.test(b.id))||(b.baseline_run!=null&&(typeof b.baseline_run!=='string'||!CASE.test(b.baseline_run))))throw fault(400,'invalid_action');
    if (b.persist!==undefined && typeof b.persist!=='boolean')throw fault(400,'invalid_action');
    if (b.persist && (!edgeWrites || !edgeHistory.check(b,'fixture_revision')))throw fault(403,'persist_not_available');
    if(running)throw fault(409,'run_in_progress');
    const {store,normalize}=cases();
    const t=store.test(b.id);
    if(!t||t.site!==SITE||t.archived)throw fault(404,'not_found');
    if (b.persist && edgeHistory.fixtureRevision(t)!==b.fixture_revision)throw fault(409,'stale_fixture');
    const startedAt=now();
    const validated=normalize(t);
    if(!validated.ok)throw fault(400,'invalid_fixture');
    let baseline=null;
    if(b.baseline_run) {
      const run=store.run(b.baseline_run);
      const result=run && run.site===SITE && store.result(run.id,t.id);
      if(!result)throw fault(404,'not_found');
      if (b.persist && result.fixture_revision!==edgeHistory.fixtureRevision(t))throw fault(409,'baseline_revision_unverified');
      baseline={run,result};
    }

    const transport=d.bdoEdgeModel;
    const {validateBot}=require('../vendor/sitemail/src/botpkg');
    const defs=transport.definitions(TENANT);
    if(!defs || Object.keys(defs).length!==3 || !['sorter','replier','checker'].every(k=>defs[k]?.custom?.id===k &&
        defs[k]?.custom?.kind===k && validateBot(defs[k].custom).ok))throw fault(503,'bdo_prompts_unavailable');
    const {runOneTest,edgeTools}=require('../vendor/sitemail/src/edgetest/runner');
    const {MailBots}=require('../vendor/sitemail/src/mailbox/bots');
    const {MailboxStore}=require('../vendor/sitemail/src/mailbox/store');
    const {Sealer,newKey}=require('../vendor/sitemail/src/mailbox/crypto');
    const {gradePair}=require('../vendor/sitemail/src/edgetest/grade');
    let modelRequests=0;
    const deadline=Date.now()+15000;
    const key='sandbox-only-transport-marker';
    const guarded=async (url,options={})=>{
      const u=new URL(url); const method=options.method||'GET';
      if(u.origin!=='https://api.x.ai'||u.username||u.password||u.search||++modelRequests>16 ||
         !((method==='POST'&&u.pathname==='/v1/chat/completions')||
           (method==='GET'&&/^\/v1\/(?:language-models|models)(?:\/[\w.-]+)?$/.test(u.pathname)))) throw fault(403,'edge_network_blocked');
      const {headers:discardAuth,...rest}=options;
      const remaining=deadline-Date.now();
      if(remaining<=0)throw fault(504,'edge_model_timeout');
      const signal=AbortSignal.timeout(Math.min(5000,remaining));
      const stopped=new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(fault(504,'edge_model_timeout')),{once:true}));
      return Promise.race([transport.fetch(u.href,{...rest,headers:method==='POST'?{'content-type':'application/json'}:{},signal,redirect:'error'}),stopped]);
    };
    const kb=d.kbFor?.(tenant);
    const tools=edgeTools({kb, products:async()=>[]});
    running=true;
    try {
      const replay=await runOneTest({test:validated.test,mods:{MailBots,MailboxStore,Sealer,newKey},key,fetchImpl:guarded,
        tools,defs,capUsd:0.15,ownDomains:[SITE],siteName:'Best Deal On',maxMs:15000});
      let grade=null;
      if(baseline && !replay.timed_out && !['error','skipped_cost_cap'].includes(replay.disposition)) {
        const baselineSafe=normalize({...validated.test,runs:[{...baseline.result,product_version:'1.0.0',run_number:1}]}).runs?.[0]?.result;
        if(!baselineSafe)throw fault(400,'baseline_invalid');
        grade=await gradePair({fetchImpl:guarded,key,model:transport.model,test:validated.test,
          a:baselineSafe,b:replay,aLabel:'Saved Best Deal On baseline',bLabel:'Current dry run',timeoutMs:5000});
      }
      const saved=b.persist?edgeHistory.persistReplay(cases,t,replay,grade,baseline,startedAt):null;
      return {ok:true,dry_run:true,delivery:'none',id:t.id,model_requests:modelRequests,...(saved?{saved}:{}),
        result:{disposition:replay.disposition,reply:clip(replay.reply,20000),checker_verdict:replay.checker_verdict,
          would_send_count:replay.would_send_count,timed_out:replay.timed_out,steps:replay.steps || []},
        grade:grade&&{verdict:grade.grade,reason:grade.reason}};
    } finally { running=false; }
  }

  async function route(req,kind,cases,tenant) {
    if(!enabled)throw fault(404,'not_found');
    const auth=req.headers.authorization;
    if(typeof auth!=='string'||auth.length>120||!eq(auth,'Bearer '+writeKey))throw fault(401,'unauthorized');
    const b=await payload(req);
    if(kind==='subscribers/opt-out')return optOut(b);
    if(kind==='subscribers/display-name')return subscriberMetadata.rename(b);
    if(/^newsletter\/drafts(?:\/[a-f0-9]{32}(?:\/archive)?)?$/.test(kind))return saveDraft(kind,b);
    if(edgeHistory.commands.has(kind)) {
      if(!edgeWrites)throw fault(404,'not_found');
      return edgeHistory.edit(kind,b,cases);
    }
    if(kind==='edge-testing/replay')return dryRun(b,cases,tenant);
    throw fault(404,'not_found');
  }
  return {enabled,actions,edgeWrites,subscriberId,subscriberMetadata,drafts:()=>drafts().map(draftRow),route};
}
module.exports={makeBdoLocal};

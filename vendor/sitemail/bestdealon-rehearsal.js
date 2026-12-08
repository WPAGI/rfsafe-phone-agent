'use strict';
const cfg = {
  site: { id:'bestdealon', name:'Best Deal On', company:'Quanta X Technology LLC',
    product:'Best Deal On', domain:'bestdealon.app', public_base_url:'https://bestdealon.app', link_allowlist:['bestdealon.app'] },
  mail: { from:'Best Deal On <support@bestdealon.app>', domains:['bestdealon.app'], base:'/inbox', owner_email:'support@bestdealon.app' },
  kb: { tenant_id:'bestdealon', host_kb_dirs:[], seed_import:false, growth:{ proposals_per_day:0 },
    light_first:{ mail:false, phone:false, sms:false, phone_tenants:[] } },
  data: { namespace:'bdo-sitemail-rehearsal' },
  modules: { mail_viewer:true, mailbox:true, brainbox_api:true, brainbox_admin:true,
    public_kb:false, web_research:false, order_lookup:false, kb_growth:false, read_api:false, rerun_api:false },
  store:{ enabled:false }, prompts:{ replace:[] },
  secrets:{
    RESEND_MAIL_READ_KEY:'BDO_FIXTURE_RESEND_READ', MAILBOX_ENC_KEY:'BDO_FIXTURE_ENC_KEY',
    MAIL_SESSION_SECRET:'BDO_FIXTURE_SESSION_SECRET', MAILBOX_RESEND_WEBHOOK_SECRET:'BDO_FIXTURE_RESEND_WEBHOOK',
    XAI_API_KEY:'BDO_FIXTURE_MODEL_KEY', KB_API_WRITE_TOKEN_HASH:'BDO_FIXTURE_KB_HASH',
    MAIL_READ_TOKEN_HASH:'BDO_FIXTURE_MAIL_HASH', MAIL_RERUN_TOKEN_HASH:'BDO_FIXTURE_RERUN_HASH',
    SITEMAIL_SHOPIFY_ORDERS_HMAC:'BDO_FIXTURE_SHOP_ORDERS_HMAC'
  },
  shared_env:[], enable_env:'BDO_SITEMAIL_REHEARSAL',
};
function mountRehearsal(host) {
  const off={ enabled:false, route:async()=>false, close:()=>{} };
  if (host?.env?.BDO_SITEMAIL_REHEARSAL !== '1') return off;
  if (!host.auth || typeof host.auth.session!=='function' || typeof host.auth.csrfFor!=='function')
    throw new Error('Fixture owner authentication required');
  if (!host.dataDir || typeof host.fetchImpl!=='function') throw new Error('Isolated fixture directory and HTTP stub required');
  const mockConfig={...cfg,mail:{...cfg.mail,owner_email:'owner@bestdealon.app'}};
  const env={BDO_SITEMAIL_REHEARSAL:'1',MAIL_MOCK:'1',SITEMAIL_MOCK:'1',BDO_FIXTURE_RESEND_READ:'synthetic-fixture-only',BDO_FIXTURE_ENC_KEY:host.env.BDO_FIXTURE_ENC_KEY};
  const module=require('./port/mount').mountSiteMail({env,dataDir:host.dataDir,rootDir:__dirname,
    auth:host.auth, fetchImpl:host.fetchImpl, sendEmail:async()=>{throw new Error('Sending disabled in rehearsal');}},mockConfig);
  return { ...module, async route(req,res,u) {
    if (req.method!=='GET' || !(u.pathname==='/inbox'||u.pathname.startsWith('/inbox/'))
        || /^\/inbox\/(?:login|logout|auth)(?:\/|$)/.test(u.pathname)) return false;
    return module.route(req,res,u);
  } };
}
module.exports={cfg,mountRehearsal};

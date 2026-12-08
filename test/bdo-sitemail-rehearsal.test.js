const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {newKey}=require('../vendor/sitemail/src/mailbox/crypto');
const {validate}=require('../vendor/sitemail/port/lib/config');
const {cfg,mountRehearsal}=require('../vendor/sitemail/bestdealon-rehearsal');
const base='https://bestdealon.app';
const mail={id:'example1234',to:['support@bestdealon.app'],from:'guest@example.test',subject:'Best Deal On test',text:'Synthetic fixture',created_at:'2026-12-08T16:00:00Z'};
function request(m,path,{method='GET',auth=true,csrf='fixture-csrf'}={}){
 const req={url:path,method,headers:{host:'bestdealon.app',origin:base,cookie:auth?'mail_session=owner-fixture':'','x-csrf':csrf}};
 let status,headers,body;const res={writeHead(s,h){status=s;headers=h},setHeader(){},end(v){body=v}};
 return m.route(req,res,new URL(base+path)).then(handled=>({handled,status,headers,body}));
}
test('pilot is inert unless explicitly rehearsing, with no seed or phone KB takeover',async()=>{
 assert.equal(mountRehearsal({}).enabled,false);
 assert.equal(validate(cfg).ok,true);
 assert.equal(cfg.kb.seed_import,false);
 assert.deepEqual(cfg.kb.light_first,{phone:false,sms:false,mail:false,phone_tenants:[]});
 assert.equal(cfg.modules.public_kb,false);
 assert.throws(()=>mountRehearsal({env:{BDO_SITEMAIL_REHEARSAL:'1'}}),/authentication/);
});
test('the existing Mailbox and Brain Box render; access, fixture domain filtering and no-send are enforced',async(t)=>{
 const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'bdo-mailbox-rehearsal-'));
 t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
 const fetchImpl=async(url,opts={})=>{
  assert.equal(opts.method||'GET','GET','fixture provider is read-only');
  const u=new URL(url);assert.equal(u.host,'api.resend.com');
  if(u.pathname==='/emails/receiving')return Response.json({data:[mail,{...mail,id:'other1234',to:['support@rfsafe.app'],subject:'must not appear'}],has_more:false});
  if(u.pathname==='/emails/receiving/example1234')return Response.json(mail);
  return Response.json({data:[],has_more:false});
 };
 const m=mountRehearsal({env:{BDO_SITEMAIL_REHEARSAL:'1',BDO_FIXTURE_ENC_KEY:newKey()},
   dataDir,auth:{email:'owner@bestdealon.app',session:x=>x==='owner-fixture'?{sid:'fixture'}:null,csrfFor:()=>'fixture-csrf'},fetchImpl});
 t.after(()=>m.close());
 assert.equal(m.enabled,true);
 assert.equal((await request(m,'/inbox/api/messages',{auth:false})).status,401);
 assert.equal((await request(m,'/inbox/kb/api/state',{csrf:'wrong'})).status,403);
 const inbox=await request(m,'/inbox');assert.equal(inbox.status,200);assert.match(inbox.body,/Drafts/);
 const l=await request(m,'/inbox/api/messages');assert.equal(l.status,200);assert.deepEqual(JSON.parse(l.body).messages.map(x=>x.subject),['Best Deal On test']);
 const d=await request(m,'/inbox/api/messages/r.example1234');assert.equal(d.status,200);assert.match(d.body,/Synthetic fixture/);
 const kb=await request(m,'/inbox/kb');assert.equal(kb.status,200);assert.match(kb.body,/Knowledge Base Admin/);
 assert.equal((await request(m,'/inbox/api/v2/send',{method:'POST'})).handled,false);
 assert.equal((await request(m,'/twilio/voice')).handled,false);
});

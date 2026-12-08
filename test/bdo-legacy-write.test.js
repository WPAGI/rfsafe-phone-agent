'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const os=require('node:os');
const {buildDeps}=require('../src/runtime');
const {createApp}=require('../src/app');
const {ENV}=require('./helpers');
const {FeedbackStore}=require('../src/owner/bdo-feedback');
const read='R'.repeat(48), write='W'.repeat(48);
const clock=()=>new Date('2026-12-08T16:00:00.000Z');
const own='+14155550123';
const tenant={id:'bestdealon',name:'Best Deal On fixture', numbers:[own], link_allowlist:['bestdealon.app'],
  brand:{site:'bestdealon.app',team_name:'Best Deal On',email_from:'Team <noreply@bestdealon.app>'},
  approval_mode:true,sms_enabled:true,email_enabled:false,owner_briefing:{enabled:true,owner_numbers:[own]},
};
async function fixture(t, flags={BDO_OPS_WRITE_ENABLED:'1',BDO_OWNER_FEEDBACK_CAPTURE_ENABLED:'1'}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bdo-legacy-synthetic-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const tenantsDir=path.join(dir,'tenants'); fs.mkdirSync(tenantsDir);
  const tenantFile=path.join(tenantsDir,'bestdealon.json');
  fs.writeFileSync(tenantFile,JSON.stringify(tenant));
  const peerFile=path.join(tenantsDir,'peer.json');
  fs.writeFileSync(peerFile,JSON.stringify({...tenant,id:'peer',numbers:['+14155550124'],brand:{...tenant.brand,site:'rf-test.invalid'}}));
  const deps=buildDeps({mode:'demo',env:{...ENV,BDO_OPS_READ_ENABLED:'1',BDO_OPS_READ_KEY:read,BDO_OPS_WRITE_KEY:write,...flags},
    tenantsDir,dataDir:dir,log:()=>{}});
  const boom=()=>{throw Error('external effect forbidden')};
  const {handler,owner}=createApp({...deps,clock:()=>+clock(),now:clock,smsFor:boom,emailFor:boom,ownerVoiceFor:boom,notify:boom});
  const server=http.createServer(handler);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  async function request(view, data, headers={}) {
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/internal/bdo-ops/v1/'+view,{
      method:data===undefined?'GET':'POST',headers:{authorization:'Bearer '+read,'x-bdo-ops-write-key':write,'content-type':'application/json',...headers},
      body:data===undefined?undefined:JSON.stringify(data),
    });
    return {status:res.status,body:await res.json()};
  }
  return {request,owner,deps,dir,readTenant:()=>JSON.parse(fs.readFileSync(tenantFile)),readPeer:()=>JSON.parse(fs.readFileSync(peerFile))};
}
const set=(channel,enabled)=>({confirmed:true,action:'set',channel,enabled});
const save=settings=>({confirmed:true,action:'settings',settings});
const pin={confirmed:true,action:'pin',pin:'4391',pin_confirm:'4391'};
test('controls require a distinct write key, explicit confirmation, and a server request',async t=>{
  let f=await fixture(t,{});
  assert.equal((await f.request('channels',set('email',true))).status,404);
  assert.equal((await f.request('channels')).status,200);
  f=await fixture(t,{BDO_OPS_WRITE_ENABLED:'1'});
  assert.equal((await f.request('channels',set('email',true),{'x-bdo-ops-write-key':read})).status,401);
  assert.equal((await f.request('channels',set('email',true),{origin:'https://bestdealon.app'})).status,404);
  assert.equal((await f.request('channels',{...set('email',true),confirmed:false})).status,422);
  assert.equal(f.readTenant().email_enabled,false);
});
test('toggles save native settings and audit safely; no SMS enable bypass and no cross-tenant body',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request('channels',{...set('email',true),tenant:'peer'})).status,422);
  assert.equal((await f.request('channels',set('email',true))).status,200);
  assert.equal((await f.request('channels',set('sms',false))).status,200);
  assert.equal((await f.request('channels',set('sms',true))).body.error,'sms_enable_requires_native_validation');
  assert.equal((await f.request('channels',set('instant',false))).status,200);
  assert.equal(f.readTenant().email_enabled,true);
  assert.equal(f.readTenant().approval_mode,true);
  assert.equal(f.readTenant().sms_enabled,false);
  assert.equal(f.readPeer().email_enabled,false);
  const {items}= (await f.request('channels')).body;
  assert.equal(items.filter(r=>r.kind==='change').length,3);
});
test('outbound can stop then save future settings, but cannot start dispatcher; the PIN is never echoed',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request('outbound',save({daily_time:'21:23'}))).body.error,'dispatch_activation_not_supported');
  assert.equal((await f.request('outbound',save({enabled:false,daily_time:'21:23',daily_call:true}))).status,200);
  assert.equal(f.readTenant().owner_briefing.enabled,false);
  assert.equal(f.readTenant().owner_briefing.daily_time,'21:23');
  assert.equal((await f.request('outbound',save({enabled:true}))).status,409);
  assert.equal((await f.request('outbound',save({quiet_hours:{start:'00:00',end:'25:00'}}))).status,422);
  assert.equal((await f.request('outbound',{...pin,pin_confirm:'1234'})).status,422);
  const p=await f.request('outbound',pin);
  assert.equal(p.status,200);
  assert.ok(!JSON.stringify(p).includes(pin.pin));
  assert.ok(!fs.readFileSync(path.join(f.dir,'owner-pins.json'),'utf8').includes('"'+pin.pin+'"'));
  const read=await f.request('outbound');
  assert.ok(read.body.items.some(r=>r.label==='Owner PIN'&&r.value==='Set'));
});
const args={feedback:'Improve the recap. Demo email test@example.invalid.',asked_feedback:true,confirmed_readback:true};
const spyTools={definitions:()=>[{name:'end_call'}],run:()=>({ok:false,error:'unknown_tool'})};
test('owner feedback capture needs existing authenticated PIN/call identity; persists locally only and review never approves',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request('outbound',pin)).status,200);
  const tr=f.deps.tenants.get('bestdealon');
  const w=f.owner.wrapTools(tr,own,spyTools);
  const ctx={caller:own,channel:'voice',callId:'synthetic-call'};
  assert.equal(w.definitions().some(x=>x.name==='owner_leave_feedback'),false);
  assert.equal((await w.run('owner_leave_feedback',args,ctx)).ok,false);
  assert.equal((await w.run('owner_briefing',{pin:pin.pin},ctx)).ok,true);
  assert.equal(w.definitions().some(x=>x.name==='owner_leave_feedback'),true);
  assert.equal((await w.run('owner_leave_feedback',{...args,confirmed_readback:false},ctx)).saved,false);
  assert.equal((await w.run('owner_leave_feedback',args,{...ctx,caller:'+14155550124'})).saved,false);
  const r=await w.run('owner_leave_feedback',args,ctx);
  assert.equal(r.saved,true);
  assert.equal((await w.run('owner_leave_feedback',args,ctx)).error,'duplicate');
  const cross=new FeedbackStore({file:path.join(f.dir,'owner-feedback.jsonl')});
  cross.append({id:'fb_unrelatedrecord',at:clock().toISOString(),tenant:'peer',provenance:'owner_verified_call',
    content:'not ours',status:'unreviewed',approval:false,kb_applied:false,email_sent:false});
  assert.equal((await f.request('owner-feedback',{action:'review',confirmed:true,id:'fb_unrelatedrecord'})).status,404);
  assert.equal((await f.request('owner-feedback',{action:'review',confirmed:true,id:r.id})).body.status,'reviewed');
  assert.equal((await f.request('owner-feedback',{action:'review',confirmed:true,id:r.id})).body.status,'unchanged');
  const {items}=(await f.request('owner-feedback')).body;
  assert.equal(items.length,1);
  assert.equal(items[0].reviewed,true);
  assert.equal(items[0].status,'unreviewed'); assert.equal(items[0].approval,false);
  assert.match(items[0].content,/\[email\]/);
  assert.ok(!items[0].content.includes('example.invalid'));
});
test('outbound provider feedback requires verified signed claim, PIN, and separate enable flag',async t=>{
  let f=await fixture(t,{BDO_OPS_WRITE_ENABLED:'1'});
  await f.request('outbound',pin);
  let tr=f.deps.tenants.get('bestdealon');
  let g=f.owner.grokSession(tr,{ok:true,to:own},spyTools).tools;
  const ctx={caller:own,channel:'voice',callId:'outbound-call'};
  assert.equal((await g.run('owner_briefing',{pin:pin.pin},ctx)).ok,true);
  assert.equal((await g.run('owner_leave_feedback',args,ctx)).ok,false);
  f=await fixture(t); await f.request('outbound',pin); tr=f.deps.tenants.get('bestdealon');
  g=f.owner.grokSession(tr,{ok:true,to:own},spyTools).tools;
  assert.equal((await g.run('owner_leave_feedback',args,ctx)).ok,false);
  assert.equal((await g.run('owner_briefing',{pin:pin.pin},ctx)).ok,true);
  assert.equal((await g.run('owner_leave_feedback',args,ctx)).saved,true);
});

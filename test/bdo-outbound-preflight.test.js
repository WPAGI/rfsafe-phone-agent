'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {buildDeps}=require('../src/runtime');
const {createApp}=require('../src/app');
const {ENV}=require('./helpers');
const key='synthetic_'+ 'x'.repeat(44);
const phone='+14155550120', owner='+14155550121';
const url='https://phone-test.example.invalid';
const fail=()=>{throw Error('Provider dependencies must not be invoked')};
async function fixture(t,{flag='1',site='bestdealon.app',provider='grok',callback=url,enabled=true,pin=true}={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bdo-preflight-local-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'fixture.json'),JSON.stringify({id:'bestdealon',name:'BDO fixture',
    numbers:[phone], link_allowlist:[site], owner_briefing:{enabled,daily_call:false,owner_numbers:[owner],voice:provider},
    brand:{site,team_name:'BDO fixture',email_from:'Fixture <contact@'+site+'>'}}));
  const dep=buildDeps({mode:'demo',env:{...ENV,BDO_OPS_READ_ENABLED:'1',BDO_OPS_READ_KEY:key,BDO_OUTBOUND_PREFLIGHT_ENABLED:flag},
    tenantsDir:dir,dataDir:dir,log:()=>{}});
  const app=createApp({...dep,publicBaseUrl:callback,smsFor:fail,emailFor:fail,ownerVoiceFor:fail,openRealtime:fail});
  if(pin) app.owner.pins.set('bestdealon','7312');
  const server=http.createServer(app.handler);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port+'/internal/bdo-ops/v1/outbound-preflight';
  const req=async ({method='GET',authorization='Bearer '+key,headers={},query=''}={})=>{
    const r=await fetch(base+query,{method,headers:{authorization,...headers}});
    return {status:r.status,cache:r.headers.get('cache-control'),body:await r.json()};
  };
  return {dir,req};
}
test('inactive view is not exposed; enabled view still needs server-only owner bridge authorization',async t=>{
  const {req:off}=await fixture(t,{flag:'0'});
  assert.equal((await off()).status,404);
  const {req}=await fixture(t);
  assert.equal((await req({authorization:'Bearer bogus'})).status,401);
  assert.equal((await req({method:'POST'})).status,404);
  assert.equal((await req({query:'?provider=openai'})).status,404);
  assert.equal((await req({headers:{origin:'https://bestdealon.app'}})).status,404);
  const {req:peer}=await fixture(t,{site:'other.example.invalid'});
  assert.equal((await peer()).status,404);
});
test('pass is local only; no contact information, call effect or schedule state is created',async t=>{
  const {req,dir}=await fixture(t);
  const r=await req();
  assert.equal(r.status,200); assert.equal(r.cache,'no-store');
  assert.deepEqual(r.body,{site:'bestdealon.app',view:'outbound-preflight',items:[{
    provider:'grok',status:'local_checks_passed',checks:{provider_path_supported:true,owner_briefing_enabled:true,owner_pin_set:true,
      recipient_plan_configured:true,callback_plan_valid:true},provider_connectivity:'not_checked',live_audio:'not_checked',call_placed:false
  }]});
  const payload=JSON.stringify(r.body);
  for(const leak of [phone,owner,url,key,'7312']) assert.ok(!payload.includes(leak));
  for(const effect of ['owner-state.json','owner-calls.jsonl','owner-audit.jsonl']) assert.equal(fs.existsSync(path.join(dir,effect)),false);
});
test('non-HTTPS base, missing PIN, disabled briefing and unsupported OpenAI path are blocked distinctly',async t=>{
  const {req}=await fixture(t,{provider:'openai',callback:'http://127.0.0.1:1234',enabled:false,pin:false});
  const item=(await req()).body.items[0];
  assert.deepEqual(item,{provider:'openai',status:'local_checks_blocked',checks:{provider_path_supported:false,
    owner_briefing_enabled:false,owner_pin_set:false,recipient_plan_configured:true,callback_plan_valid:false},
    provider_connectivity:'not_checked',live_audio:'not_checked',call_placed:false});
});

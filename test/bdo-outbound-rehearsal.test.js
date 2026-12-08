'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {buildDeps}=require('../src/runtime');
const {createApp}=require('../src/app');
const {twilioSignature}=require('../src/twilio');
const {signWebhook}=require('../src/xai');
const {TwilioVoiceRest}=require('../src/owner/voice');
const {HEADER}=require('../src/owner/token');
const {planDispatch}=require('../src/owner/dispatch');
const {ENV}=require('./helpers');
const own='+14155550123', line='+14155550102', wrong='+14155550124';
const pin='4821', CA='CA'+'0'.repeat(32), AC='AC'+'0'.repeat(32);
const FAIL=()=>{throw Error('rehearsal cannot reach a provider')};
const seed={
  id:'bestdealon',name:'Synthetic BDO',numbers:[line],link_allowlist:['bestdealon.app'],
  owner_briefing:{enabled:false,daily_call:false,copy_sms:false,copy_email:false,owner_numbers:[own],voice:'grok'},
  brand:{site:'bestdealon.app',team_name:'Synthetic BDO',email_from:'Synthetic <unused@bestdealon.app>'},
  secrets:{xai_webhook_secret:'env:DEMO_XAI_WEBHOOK_SECRET',twilio_auth_token:'env:DEMO_TWILIO_AUTH_TOKEN'},
};
async function setup(t, configure) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bdo-outbound-offline-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'bdo.json'),JSON.stringify(seed));
  const deps=buildDeps({mode:'demo',env:ENV,tenantsDir:dir,dataDir:dir,log:()=>{}});
  deps.now=()=>new Date();
  const tenant=deps.tenants.get('bestdealon');
  const plan=[];
  const transport=new TwilioVoiceRest({accountSid:AC,authToken:'mock-only',fetchImpl:async(url,o)=>{
    assert.equal(url,'https://api.twilio.com/2010-04-01/Accounts/'+AC+'/Calls.json');
    assert.equal(o.method,'POST');
    plan.push(Object.fromEntries(o.body));
    return {ok:true,json:async()=>({sid:CA})};
  }});
  let ws;
  const open=deps.openRealtime;
  Object.assign(deps,{ownerVoiceFor:()=>transport,smsFor:FAIL,emailFor:FAIL,notify:FAIL,
    openRealtime:async(...a)=>(ws=await open(...a)), ...configure});
  const app=createApp(deps);
  const server=http.createServer(app.handler);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base=deps.publicBaseUrl='http://127.0.0.1:'+server.address().port;
  async function post(url,params,valid=true){
    assert.equal(new URL(url).origin,base);
    return fetch(url,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',
      'x-twilio-signature':twilioSignature(valid?ENV.DEMO_TWILIO_AUTH_TOKEN:'invalid',url,params)},body:new URLSearchParams(params)});
  }
  async function incoming(token){
    const id='evt_synthetic_'+Math.random().toString(36).slice(2), now=String(Math.floor(Date.now()/1000));
    const body=JSON.stringify({id,type:'realtime.call.incoming',data:{call_id:'c_'+id,sip_headers:[{name:'From',value:line},{name:'To',value:line},{name:HEADER,value:token}]}});
    return fetch(base+'/xai/webhook',{method:'POST',body,headers:{'webhook-id':id,'webhook-timestamp':now,'webhook-signature':signWebhook(ENV.DEMO_XAI_WEBHOOK_SECRET,id,now,body)}});
  }
  return {app,tenant,deps,dir,base,post,incoming,plan,ws:()=>ws};
}
const turn=()=>new Promise(r=>setTimeout(r,22));
test('pure plan rejects non-owner and arbitrary callback origins; defaults cannot arm a call',()=>{
  const args={tenant:seed,to:own,kind:'test',mode:'live',publicBaseUrl:'https://voice.example.invalid'};
  assert.equal(planDispatch(args).ok,true);
  for(const update of [{to:wrong},{kind:'misroute'},{alert:'legal'},{publicBaseUrl:'javascript:bad'},{publicBaseUrl:'https://x.invalid/foo'},{publicBaseUrl:'https://name@x.invalid'},{publicBaseUrl:'http://127.0.0.1:7788'}])
    assert.equal(planDispatch({...args,...update}).ok,false);
});
test('native manual dispatch through synthetic Twilio REST, signed callbacks, Grok claim/PIN and completion',async t=>{
  const f=await setup(t);
  await f.app.owner.tick();
  assert.equal(f.plan.length,0);
  assert.equal((await f.app.owner.testCall(f.tenant,own,'offline')).error,'owner_briefing_disabled');
  f.tenant.owner_briefing.enabled=true;
  assert.equal((await f.app.owner.testCall(f.tenant,own,'offline')).error,'pin_not_set');
  f.app.owner.pins.set(f.tenant.id,pin);
  assert.equal((await f.app.owner.testCall(f.tenant,wrong,'offline')).error,'not_owner_number');
  assert.equal((await f.app.owner.testCall(f.tenant,own,'offline')).sid,CA);
  await f.app.owner.tick(); // daily flag stays false, even in fixture
  assert.equal(f.plan.length,1);
  const req=f.plan[0], q='?t=bestdealon&k=test';
  assert.deepEqual(req,{From:line,To:own,Url:f.base+'/twilio/owner/answer'+q,Method:'POST',Timeout:'25',
    MachineDetection:'DetectMessageEnd',MachineDetectionTimeout:'30',StatusCallback:f.base+'/twilio/owner/status'+q,StatusCallbackMethod:'POST',StatusCallbackEvent:'completed'});
  const params={To:own,From:line,CallSid:CA,AnsweredBy:'human'};
  assert.equal((await f.post(req.Url,params,false)).status,403);
  assert.match(await (await f.post(req.Url,{...params,To:wrong})).text(),/<Hangup/);
  const voicemail=await (await f.post(req.Url,{...params,AnsweredBy:'machine_end_beep'})).text();
  assert.doesNotMatch(voicemail,/<Sip|summary|token/i);
  const twiml=await (await f.post(req.Url,params)).text();
  assert.match(twiml,/sip:\+14155550102@sip\.voice\.x\.ai;transport=tls/);
  assert.match(twiml,/k=test/);
  assert.doesNotMatch(twiml,/summary|4821/);
  const token=/rfs_owner_token=([A-Za-z0-9._-]+)/.exec(twiml)[1];
  assert.equal((await f.incoming(token)).status,200);
  await turn();
  const ws=f.ws();
  assert.match(ws.sent.find(m=>m.item?.content?.[0]).item.content[0].text,/test of your owner briefing/);
  const fn=async digits=>{
    ws.serverEvent({type:'response.function_call_arguments.done',name:'owner_briefing',call_id:'tool_'+digits,arguments:JSON.stringify({pin:digits})});
    ws.serverEvent({type:'response.done'});
    await turn();
    return JSON.parse(ws.sent.filter(m=>m.item?.type==='function_call_output').at(-1).item.output);
  };
  assert.equal((await fn('0000')).briefing,undefined);
  assert.match((await fn(pin)).briefing,/today's summary/);
  assert.equal((await f.post(req.StatusCallback,{...params,CallStatus:'completed',CallDuration:'9'})).status,204);
  assert.ok(f.app.owner.recentCalls(f.tenant).some(r=>r.call===CA&&r.kind==='test'&&r.seconds===9&&r.status==='completed'));
});
test('native TTS fallback prompts for the PIN on the same call without another dispatch',async t=>{
  const f=await setup(t);
  f.tenant.owner_briefing.enabled=true;
  f.app.owner.pins.set(f.tenant.id,pin);
  await f.app.owner.testCall(f.tenant,own,'offline');
  const p={To:own,From:line,CallSid:CA,AnsweredBy:'human',DialCallStatus:'failed'};
  const q='?t=bestdealon&k=test';
  const gather=await (await f.post(f.base+'/twilio/owner/grok-result'+q,p)).text();
  assert.match(gather,/<Gather input="dtmf speech"/);
  assert.doesNotMatch(gather,/today's summary/);
  const response=await (await f.post(f.base+'/twilio/owner/pin'+q,{...p,Digits:pin})).text();
  assert.match(response,/today&apos;s summary/);
  assert.equal(f.plan.length,1);
});

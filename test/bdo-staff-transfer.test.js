'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path'), http=require('node:http');
const {buildDeps}=require('../src/runtime');
const {createApp}=require('../src/app');
const {signWebhook}=require('../src/xai');
const {sharedKeySignature}=require('../src/twilio');
const {createStaffTransfer}=require('../src/bdo-staff-transfer');
const {ENV}=require('./helpers');
const line='+14155550002', caller='+14155550129', staff='+14155550130', other='+14155550131';
const signer='synthetic-twilio-signing', sharedId='webhooks_sharedkey_'+'b'.repeat(26), account='AC'+'a'.repeat(32);
const openAiKey='sk-'+'o'.repeat(32), openAiSign='whsec_'+Buffer.alloc(32,7).toString('base64');
const site='https://synthetic-phone.example.invalid', token='ab'.repeat(32);
const ca=i=>'CA'+i.toString(16).repeat(32);
class Socket extends EventTarget {
  readyState=1; sent=[];
  send(x){this.sent.push(JSON.parse(x));}
  emit(x){this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(x)}));}
  close(){this.readyState=3;this.dispatchEvent(new Event('close'));}
}
const pause=()=>new Promise(r=>setTimeout(r,18));
async function setup(t,{enabled=true}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bdo-transfer-fixture-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'bdo.json'),JSON.stringify({
    id:'bestdealon',name:'Fixture BDO',numbers:[line],link_allowlist:['bestdealon.app'],transfer_target:'tel:'+staff,
    brand:{site:'bestdealon.app',team_name:'Fixture',email_from:'Fixture <none@bestdealon.app>'},
    secrets:{xai_webhook_secret:'env:DEMO_XAI_WEBHOOK_SECRET',hook:'env:TEST_TWILIO_VOICE_KEY'},
    twilio:{webhook_keys:{[sharedId]:'hook'},require_shared_key:true},take_message:{record_audio:false},
  }));
  const env={...ENV,TEST_TWILIO_VOICE_KEY:signer,BDO_VOICE_ADMIN_ENABLED:'1',BDO_VOICE_ADMIN_MANAGED_ROUTING:'1',
    BDO_VOICE_ROUTER_ENABLED:'1',BDO_VOICE_ROUTER_NUMBER:line,BDO_VOICE_TWILIO_ACCOUNT_SID:account,
    BDO_VOICE_ADMIN_TOKEN:token,BDO_VOICE_ADMIN_ENCRYPTION_KEY:'bc'.repeat(32),BDO_VOICE_ROUTE_SECRET:'cd'.repeat(32),
    BDO_OPENAI_PROJECT_ID:'proj_FixtureAudio123',BDO_OPENAI_INBOUND_ENABLED:'1',BDO_OPENAI_WEBHOOK_SECRET:openAiSign,
    BDO_OPENAI_STAFF_TRANSFER_ENABLED:enabled?'1':'0'};
  const d=buildDeps({mode:'demo',dataDir:dir,tenantsDir:dir,env,log:()=>{}});
  const raw=[],sockets=new Map();
  Object.assign(d,{mode:'live',publicBaseUrl:site,bdoVoiceKeyCheck:async()=> 'valid',
    bdoOpenAiFetch:async(url,ops)=>{raw.push({url,body:JSON.parse(ops.body)});return {ok:true,status:200};},
    bdoOpenAiSocket:async url=>{const s=new Socket();sockets.set(new URL(url).searchParams.get('call_id'),s);return s;}});
  const ap=createApp(d);const srv=http.createServer(ap.handler);
  await new Promise(r=>srv.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>{for(const s of sockets.values())s.close();srv.closeAllConnections();srv.close(r);}));
  function post(route,headers,data){
    return new Promise((resolve,reject)=>{
      const q=http.request({host:'127.0.0.1',port:srv.address().port,path:route,method:'POST',headers},res=>{
        let text='';res.on('data',d=>{text+=d;});res.on('end',()=>resolve({status:res.statusCode,text}));
      });q.on('error',reject);q.end(data);
    });
  }
  async function admin(action) { return post('/internal/bdo/voice-providers',{'content-type':'application/json',authorization:'Bearer '+token},JSON.stringify(action)); }
  async function twilio(route,params,good=true){
    const p={AccountSid:account,...params};
    return post(route,{'content-type':'application/x-www-form-urlencoded','x-twilio-webhooks-signature-settings':'key='+sharedId+',algorithm=HMAC_SHA256',
      'x-twilio-signature':sharedKeySignature(good?signer:'wrong','HMAC_SHA256',site+route,p)},new URLSearchParams(p).toString());
  }
  const router=(index=1,from=caller)=>twilio('/twilio/voice/router',{CallSid:ca(index),To:line,Called:line,From:from,Direction:'inbound'});
  let n=0;
  async function incoming(marker,id='rtc_fixture'){
    const event='wh_fixture_'+ ++n;
    const ts=String(Math.floor(Date.now()/1000));
    const body=JSON.stringify({type:'realtime.call.incoming',data:{call_id:id,sip_headers:[{name:'From',value:caller},{name:'X-BDO-Route',value:marker}]}});
    return post('/openai/bdo/voice/incoming',{'webhook-id':event,'webhook-timestamp':ts,'webhook-signature':signWebhook(openAiSign,event,ts,body)},body);
  }
  async function requestStaff(id='rtc_fixture'){
    const s=sockets.get(id), k='fn_'+ ++n;
    s.emit({type:'response.function_call_arguments.done',name:'transfer_to_human',response_id:k,call_id:k,arguments:'{"reason":"Caller requested staff"}'});
    s.emit({type:'response.done',response:{id:k,status:'completed'}});
    await pause();
    return JSON.parse(s.sent.find(x=>x.item?.call_id===k).item.output);
  }
  assert.equal((await admin({action:'save',provider:'openai',key:openAiKey})).status,200);
  assert.equal((await admin({action:'activate',provider:'openai'})).status,200);
  return {router,twilio,incoming,requestStaff,raw,admin,tenant:d.tenants.get('bestdealon')};
}
const attr=(xml,name)=>{
  const u=new URL(xml.match(new RegExp(name+'="([^"]+)'))[1].replaceAll('&amp;','&'));
  assert.equal(u.pathname,'/twilio/voice/router');
  return u.pathname+u.search;
};
const mark=xml=>xml.match(/X-BDO-Route=([^<]+)/)[1];

test('managed OpenAI signed SIP transfer uses authorized fixed staff, keeps AI bridge, and never redials on callback repeats',async t=>{
  const f=await setup(t);
  const {text}=await f.router();
  assert.match(text,/<Dial answerOnBridge="true" timeout="20" referUrl="https:/);
  const refer=attr(text,'referUrl'), sipCb=attr(text,'statusCallback');
  assert.match(refer,/^\/twilio\/voice\/router\?staff=refer&v=[a-f0-9]{48}$/);
  assert.equal((await f.twilio(refer+'&other=1',{CallSid:ca(1),ReferTransferTarget:'tel:'+staff})).status,404);
  assert.equal((await f.twilio(refer.replace('staff=refer','staff=unknown'),{CallSid:ca(1),ReferTransferTarget:'tel:'+staff})).status,404);
  assert.equal((await f.twilio(refer,{CallSid:ca(1),ReferTransferTarget:'tel:'+staff})).status,403);
  assert.equal((await f.incoming(mark(text))).status,200);
  const out=await f.requestStaff();
  assert.equal(out.transfer_requested,true); assert.equal(out.transferred,undefined);
  assert.equal(f.raw.filter(x=>x.url.endsWith('/refer')).length,1);
  assert.equal(f.raw.find(x=>x.url.endsWith('/refer')).body.target_uri,'tel:'+staff);
  assert.equal((await f.twilio(refer,{CallSid:ca(1),ReferTransferTarget:'tel:'+staff},false)).status,403);
  assert.equal((await f.twilio(refer,{CallSid:ca(1),AccountSid:'AC'+'b'.repeat(32),ReferTransferTarget:'tel:'+staff})).status,403);
  assert.equal((await f.twilio(refer,{CallSid:ca(3),ReferTransferTarget:'tel:'+staff})).status,403);
  assert.equal((await f.twilio(refer,{CallSid:ca(1),ReferTransferTarget:'tel:'+other})).status,403);
  assert.equal((await f.twilio(refer,{CallSid:ca(1),ReferTransferTarget:'tel:'+line})).status,403);
  assert.equal((await f.twilio(sipCb,{CallSid:ca(2),ParentCallSid:ca(1)})).status,204);
  const accepted=await f.twilio(refer,{CallSid:ca(2),ReferTransferTarget:'<tel:'+staff+'>'});
  assert.equal(accepted.status,200);assert.match(accepted.text,/<Dial answerOnBridge="true" timeout="18">/);
  assert.ok(accepted.text.includes('>'+staff+'</Number>'));
  assert.doesNotMatch(accepted.text,/<Sip|<Record|<Redirect|<Hangup|referUrl/);
  assert.equal((await f.twilio(refer,{CallSid:ca(2),ReferTransferTarget:'tel:'+staff})).status,409);
  const status=attr(accepted.text,'statusCallback');
  assert.equal((await f.twilio(status,{CallSid:ca(4),ParentCallSid:ca(1),CallStatus:'no-answer'})).status,204);
  assert.equal((await f.requestStaff()).error,'transfer_no_answer');
  assert.equal(f.raw.filter(x=>x.url.endsWith('/refer')).length,1);
});

test('deactivated transfer, self/ingress, changed target and Grok never emit an unsafe dial',async t=>{
  const off=await setup(t,{enabled:false});
  let text=(await off.router()).text;
  assert.doesNotMatch(text,/referUrl/);
  await off.incoming(mark(text));
  assert.equal((await off.requestStaff()).error,'transfer_failed');
  assert.ok(!off.raw.some(x=>x.url.endsWith('/refer')));
  const f=await setup(t);
  assert.doesNotMatch((await f.router(2,staff)).text,/referUrl/);
  f.tenant.transfer_target='tel:'+line;
  assert.doesNotMatch((await f.router(3)).text,/referUrl/);
  f.tenant.transfer_target='tel:'+staff;
  text=(await f.router(4)).text;
  assert.equal((await f.incoming(mark(text))).status,200);
  await f.requestStaff();
  f.tenant.transfer_target='tel:'+other;
  assert.equal((await f.twilio(attr(text,'referUrl'),{CallSid:ca(4),ReferTransferTarget:'tel:'+staff})).status,403);
  assert.equal((await f.admin({action:'save',provider:'grok',key:'xai-'+'g'.repeat(32)})).status,200);
  assert.equal((await f.admin({action:'activate',provider:'grok'})).status,200);
  assert.match((await f.router(5)).text,/@sip\.voice\.x\.ai/);
  assert.doesNotMatch((await f.router(5)).text,/referUrl/);
  assert.equal(createStaffTransfer({enabled:true,tenant:{id:'rfsafe'},number:line}),null);
});

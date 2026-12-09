'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { Readable } = require('node:stream');
const { createManagedVoice } = require('../src/bdo-managed-voice');
const { createBdoVoiceRouter, ROUTE } = require('../src/bdo-voice-router');
const { createOpenAiInbound } = require('../src/bdo-openai-inbound');
const to = '+15550100002', from = '+15550101188';
const tenant = { id:'bestdealon', numbers:[to] };
const grok = 'xai-fixture' + 'g'.repeat(24), openai = 'sk-fixture' + 'o'.repeat(24);
const projectId = 'proj_OnlyFixture123';
const env = { BDO_VOICE_ROUTER_NUMBER:to, BDO_OPENAI_PROJECT_ID:projectId, BDO_OPENAI_INBOUND_ENABLED:'1',
  BDO_OPENAI_WEBHOOK_SECRET:'whsec_'+Buffer.alloc(32,7).toString('base64'), BDO_VOICE_ROUTE_SECRET:'23'.repeat(32) };
const params = idx => ({ To:to, From:from, CallSid:'CA'+String(idx).repeat(32), Direction:'inbound' });
const sip = (marker, caller=from) => ({ sip_headers:[ {name:'From',value:caller}, {name:'x-bdo-route',value:marker} ] });
const events = data => { const event = { type:'realtime.call.incoming', data:{call_id:'rtc_fixture_123', ...data} }; return {
  rawBody:Buffer.from(JSON.stringify(event)), headers:{'webhook-id':'wh_fixture_123'},
}; };
function managedFixture(overrides={}) {
  let clock = 1780000000000, choice;
  const managed = createManagedVoice({ env, tenant, getVoiceAdmin:() => ({ snapshotForRouting:()=>choice }),
    grokSigningReady:true, callerIdFromSip:data=>data.sip_headers.find(h=>h.name==='From')?.value, clock:()=>clock, ...overrides });
  return { managed, select:(provider,key) => { choice=provider ? {provider,key} : null; }, advance:ms => { clock+=ms; } };
}
function xmlTest(router, p) {
  const req=Object.assign(Readable.from([]), { url:ROUTE, method:'POST', headers:{'content-type':'application/x-www-form-urlencoded'}, p });
  let code, xml;
  return router(req,{writeHead:s=>{code=s;},end:s=>{xml=s;}}).then(()=>({code,xml}));
}
test('managed TwiML never falls back to an env provider; empty selection dials Grok; bound dial snapshots survive switch/removal in same process', async () => {
  const f=managedFixture();
  const fallback='<Response><Say>Unavailable</Say></Response>';
  const grokDial='<?xml version="1.0" encoding="UTF-8"?><Response><Dial answerOnBridge="true" timeout="20"><Sip>sip:'+to+'@sip.voice.x.ai;transport=tls</Sip></Dial></Response>';
  const r=createBdoVoiceRouter({enabled:true, number:to, openAiProjectId:projectId,
    readTwilio:req=>({ok:true,tenant,params:req.p}), providerFor:()=>assert.fail('legacy read is forbidden in managed mode'),
    managedRouteForCall:f.managed.routeForCall, safeFallback:t=>{assert.equal(t,tenant);return fallback;}});
  assert.deepEqual(await xmlTest(r,params(1)),{code:200,xml:grokDial});
  f.select('grok',grok);
  const one=await xmlTest(r,params(2));
  assert.match(one.xml,/sip\.voice\.x\.ai;transport=tls\?X-BDO-Route=/);
  const grokMarker=one.xml.match(/X-BDO-Route=([^<]+)/)[1];
  assert.ok(!one.xml.includes(grok));
  f.select('openai',openai);
  const two=await xmlTest(r,params(3));
  assert.match(two.xml,/sip\.api\.openai\.com;transport=tls;secure=true\?X-BDO-Route=/);
  assert.ok(!two.xml.includes(openai));
  const openMarker=two.xml.match(/X-BDO-Route=([^<]+)/)[1];
  f.select();
  assert.deepEqual(await xmlTest(r,params(4)),{code:200,xml:grokDial});
  assert.deepEqual(await xmlTest(r,params(2)),one);
  assert.equal(f.managed.bindIncoming('grok',sip(grokMarker),'rtc_fixture_grok').auth.apiKey,grok);
  assert.equal(f.managed.bindIncoming('openai',sip(openMarker),'rtc_fixture_openai').auth.apiKey,openai);
  assert.equal(f.managed.bindIncoming('openai',sip(grokMarker),'rtc_fixture_openai').auth,undefined);
  assert.equal(f.managed.bindIncoming('grok',sip(grokMarker, '+15550102222'),'rtc_fixture_grok').auth,undefined);
  assert.equal(f.managed.bindIncoming('grok',{sip_headers:[{name:'From',value:from}]},'rtc_direct').present,false);
  f.advance(91000);
  assert.equal(f.managed.bindIncoming('grok',sip(grokMarker),'rtc_fixture_grok').auth,undefined);
});

test('managed OpenAI takes the authorized call-scoped key for accept, socket and late hangup only', async () => {
  const f=managedFixture(), operations=[];
  f.select('openai',openai);
  const {marker}=f.managed.routeForCall(params(5));
  f.select('grok',grok);
  class MockSocket extends EventTarget {
    readyState=1;
    send() {}
    close() { this.readyState=3; }
  }
  const socket=new MockSocket();
  const incoming=createOpenAiInbound({ enabled:true, keyFromAuthorization:true, apiKey:'not-the-right-key',
    verifyWebhook:()=>true, authorizeIncoming:(data,{callId})=>f.managed.bindIncoming('openai',data,callId).auth,
    prepareCall:auth=>{ assert.equal(auth.apiKey,undefined); return { instructions:'fixture', greeting:'hello', voice:'marin',
      tools:{ definitions:()=>[], ctxCall:()=>({}) } }; },
    fetchImpl:async(url,init)=>{operations.push([url,init.headers.Authorization]);return {ok:true};},
    openSocket:async(url,headers)=>{operations.push([url,headers.Authorization]);return socket;},
  });
  assert.deepEqual((await incoming.handle(events(sip(marker)))).body,{accepted:true});
  socket.dispatchEvent(new Event('close'));
  assert.deepEqual(operations.map(x=>x[0].split('/').at(-1)),['accept','realtime?call_id=rtc_fixture_123','hangup']);
  assert.ok(operations.every(x=>x[1]==='Bearer '+openai));
});

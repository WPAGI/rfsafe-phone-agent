'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createProviderSetup, readOnlyPilotTools } = require('../src/bdo-provider-setup');
const { createBdoVoiceRouter } = require('../src/bdo-voice-router');
const { createOpenAiInbound } = require('../src/bdo-openai-inbound');
const { createHmac } = require('node:crypto');
const number = '+12025550002', caller = '+12025550111', clock = () => 1780000000000;
const wh = Buffer.from('fixture webhook key with 256 bits');
const fixtureEnv = { BDO_VOICE_ROUTER_ENABLED:'1', BDO_VOICE_ROUTER_NUMBER:number, BDO_OPENAI_INBOUND_ENABLED:'1', BDO_VOICE_PILOT_PROVIDER:'openai',
  BDO_OPENAI_API_KEY:'sk-fixture'+ 'a'.repeat(30), BDO_OPENAI_PROJECT_ID:'proj_fixture1234',
  BDO_OPENAI_WEBHOOK_SECRET:'whsec_'+wh.toString('base64'), BDO_VOICE_ROUTE_SECRET:'2a'.repeat(32) };
const tenant = { id:'bestdealon', numbers:[number] };
const callerIdFromSip = ({sip_headers}) => sip_headers.find(x => x.name === 'From')?.value;
function configured(env=fixtureEnv, t=tenant) { return createProviderSetup({ env, findTenant:() => t, callerIdFromSip, clock }); }
test('stays off without opt-in, excludes other brands, and will not select unconfigured OpenAI', () => {
  assert.equal(configured({}), null);
  assert.equal(configured(fixtureEnv,{...tenant,id:'rfsafe'}), null);
  const s = configured({...fixtureEnv,BDO_OPENAI_WEBHOOK_SECRET:''});
  assert.equal(s.providerFor(),'grok');
  assert.equal(s.issueOpenAiMarker({}),null);
});
test('router and signed OpenAI event pass a shared marker through, but wrong caller cannot accept', async () => {
  const setup = configured(), accepted=[];
  const route = createBdoVoiceRouter({ enabled:true, number, openAiProjectId:setup.projectId, openAiReady:()=>setup.openAiReady,
    providerFor:setup.providerFor, issueOpenAiMarker:setup.issueOpenAiMarker,
    readTwilio:async()=>({ok:true,tenant,params:{To:number,From:caller,Direction:'inbound',CallSid:'CA'+'f'.repeat(32)}}) });
  let xml;
  await route({url:'/twilio/voice/router',method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'}},
    {writeHead(status){assert.equal(status,200);},end(text){xml=text;}});
  assert.match(xml, /@sip\.api\.openai\.com/);
  const marker = /X-BDO-Route=([\w.-]+)/.exec(xml)[1];
  const handler = createOpenAiInbound({enabled:true,apiKey:setup.key,verifyWebhook:setup.verifyWebhook,authorizeIncoming:setup.authorizeIncoming,clock,
    prepareCall:async ({caller: c})=>{assert.equal(c,caller);return {instructions:'Fixture only',voice:'marin',greeting:'Hello',tools:readOnlyPilotTools({definitions:()=>[],ctxCall:()=>({})})};},
    fetchImpl:async(url)=>{accepted.push(url);return {ok:true};},
    openSocket:async()=>({readyState:0,addEventListener(){},close(){}}) });
  function signed(from,id) {
    const eventId = 'evt_fixture'+id, ts = String(Math.floor(clock()/1000));
    const rawBody = Buffer.from(JSON.stringify({type:'realtime.call.incoming',data:{call_id:'rtc_fixture'+id,sip_headers:[{name:'From',value:from},{name:'X-BDO-Route',value:marker}]}}));
    const sig=createHmac('sha256',wh).update(eventId+'.'+ts+'.').update(rawBody).digest('base64');
    return handler.handle({rawBody,headers:{'webhook-id':eventId,'webhook-timestamp':ts,'webhook-signature':'v1,'+sig}});
  }
  assert.deepEqual((await signed('+12025550112','wrong')).body,{ignored:true});
  assert.deepEqual((await signed(caller,'correct')).body,{accepted:true});
  assert.deepEqual((await signed(caller,'second')).body,{ignored:true});
  assert.equal(accepted.length,1);
});
test('initial voice pilot exposes and executes only approved lookup tools', async () => {
  const calls=[];
  const tools=readOnlyPilotTools({definitions:()=>[{name:'kb_answer'},{name:'send_link'},{name:'send_email'}],
    ctxCall:()=>({run:async(name)=>{calls.push(name);return {ok:true};}})});
  assert.deepEqual(tools.definitions().map(x=>x.name),['kb_answer']);
  assert.equal((await tools.ctxCall({}).run('send_email',{})).ok,false);
  await tools.ctxCall({}).run('kb_answer',{});
  assert.deepEqual(calls,['kb_answer']);
});

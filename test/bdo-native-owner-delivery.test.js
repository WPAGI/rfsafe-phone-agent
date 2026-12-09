'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Readable}=require('node:stream');
const {createHmac}=require('node:crypto');
const {buildDeps}=require('../src/runtime');
const {createApp}=require('../src/app');
const {TwilioRest,twilioSignature}=require('../src/twilio');
const {ResendEmail}=require('../src/email');

const TARGET='+15550100002', OWNER='+15550100999', MAIL='allowed-owner@example.invalid';
const ACCOUNT='AC'+'4'.repeat(32), TOKEN='ab'.repeat(32), SECRET='twilio-local-fixture', BASE='https://example.invalid';
const openaiSecret=Buffer.from('Synthetic OpenAI webhook key for native tests');
const matchSid='SM'+'a'.repeat(32);
const matchMail='12345678-aaaa-4bbb-8ccc-123456789abc';
const fixedTime=1780000000000;
const AP='/internal/bdo/voice-test-approval';

class Ws extends EventTarget {
  readyState=1; output=[];
  send(m){this.output.push(JSON.parse(m));}
  close(){this.readyState=3;this.dispatchEvent(new Event('close'));}
  emit(m){this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(m)}));}
}
function setup(t,{ownerFlag=true,smsReply={sid:matchSid,status:'queued'},emailReply={id:matchMail},smsEnabled=true,emailEnabled=true,transportReady=true}={}) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'bdo-native-delivery-'));
  const tenantsDir=path.join(dataDir,'tenants');fs.mkdirSync(tenantsDir);
  const base=require('../deploy/bestdealon/tenants/bestdealon.json');
  const nativeTenant={...base,numbers:[TARGET], sms_enabled:smsEnabled,email_enabled:emailEnabled,approval_mode:false,
    link_allowlist:['bestdealon.app'],twilio:{},secrets:{twilio_auth_token:'env:NATIVE_TWILIO_SECRET'}};
  fs.writeFileSync(path.join(tenantsDir,'fixture.json'),JSON.stringify(nativeTenant));
  const env={
    NATIVE_TWILIO_SECRET:SECRET,BDO_VOICE_ROUTER_ENABLED:'1',BDO_VOICE_ROUTER_NUMBER:TARGET,BDO_VOICE_TWILIO_ACCOUNT_SID:ACCOUNT,
    BDO_VOICE_PILOT_PROVIDER:'openai',BDO_OPENAI_INBOUND_ENABLED:'1',BDO_OPENAI_PROJECT_ID:'proj_fixture123456',
    BDO_OPENAI_API_KEY:'sk-local-fixture-'+'z'.repeat(40),
    BDO_OPENAI_WEBHOOK_SECRET:'whsec_'+openaiSecret.toString('base64'),BDO_VOICE_ROUTE_SECRET:'99'.repeat(32),
    BDO_VOICE_OWNER_SEND_TEST_ENABLED:ownerFlag?'1':'0',BDO_OWNER_TEST_CALLER:OWNER,BDO_OWNER_TEST_EMAIL:MAIL,BDO_VOICE_SITE_LINK_TOKEN:TOKEN,
    PUBLIC_BASE_URL:BASE,
  };
  const diagnostics=[];
  const d=buildDeps({mode:'demo',tenantsDir,dataDir,env,log:(name,fields)=>{if(name==='bdo.openai_owner_delivery')diagnostics.push(fields);}});
  // Exercise application live-pilot composition so no default stubs can mask transport behavior.
  // Everything that could connect externally is replaced with an explicit in-process test transport.
  d.mode='live';d.clock=()=>fixedTime;
  const ws=new Ws(), requests=[], accepts=[];
  d.bdoOpenAiSocket=()=>ws;
  d.bdoOpenAiFetch=async(url,options)=>{
    assert.equal(new URL(url).hostname,'api.openai.com');
    if(url.endsWith('/accept'))accepts.push(JSON.parse(options.body));
    return Response.json({});
  };
  d.smsFor=()=>new TwilioRest({accountSid:ACCOUNT,authToken:'synthetic',fetchImpl:async(url,opts)=>{
    assert.equal(new URL(url).hostname,'api.twilio.com');
    requests.push({channel:'sms',to:opts.body.get('To'),body:opts.body.get('Body')});
    return Response.json(smsReply);
  }});
  d.emailFor=()=>new ResendEmail({apiKey:'synthetic',fetchImpl:async(url,opts)=>{
    assert.equal(new URL(url).hostname,'api.resend.com');
    const p=JSON.parse(opts.body);
    requests.push({channel:'email',to:p.to,body:p.text,idempotency:opts.headers['Idempotency-Key']});
    return Response.json(emailReply);
  }});
  d.bdoOwnerDeliveryReady=()=>transportReady;
  const api=createApp(d);
  t.after(()=>{ws.close();api.closePrivateSiteMail();fs.rmSync(dataDir,{force:true,recursive:true});});
  async function request(url,{body,headers={}}={}) {
    const r=Object.assign(Readable.from(body?[Buffer.from(body)]:[]),{url,method:body?'POST':'GET',headers});
    const b={}; await api.handler(r,{writeHead(s){this.headersSent=true;b.status=s;},setHeader(){},end(x){
      b.text=x||'';try {b.body=JSON.parse(x);}catch{}
    }});
    return b;
  }
  async function open({phone=OWNER,signed=true}={}) {
    const params={To:TARGET,From:phone,Direction:'inbound',AccountSid:ACCOUNT,CallSid:'CA'+'a'.repeat(32)};
    const route='/twilio/voice/router';
    const twilio=await request(route,{body:new URLSearchParams(params).toString(),headers:{
      'content-type':'application/x-www-form-urlencoded','x-twilio-signature':twilioSignature(SECRET,BASE+route,params),
    }});
    assert.equal(twilio.status,200,twilio.text);
    const m=/X-BDO-Route=([\w.-]+)/.exec(twilio.text);
    assert.ok(m,twilio.text);
    const body=JSON.stringify({type:'realtime.call.incoming',data:{call_id:'rtc_synthetic',sip_headers:[
      {name:'From',value:phone},{name:'X-BDO-Route',value:m[1]},
    ]}});
    const id='event_synthetic', ts=String(fixedTime/1000);
    const signature=createHmac('sha256',openaiSecret).update(id+'.'+ts+'.'+body).digest('base64');
    return request('/openai/bdo/voice/incoming',{body,headers:{'webhook-id':id,'webhook-timestamp':ts,'webhook-signature':signed?'v1,'+signature:'bogus'}});
  }
  async function allow(channels) {
    const status=await request(AP,{headers:{authorization:'Bearer '+TOKEN}});
    assert.equal(status.status,200,status.text);
    return request(AP,{body:JSON.stringify({callId:status.body.callId,channels}),headers:{authorization:'Bearer '+TOKEN,'content-type':'application/json'}});
  }
  let seq=0;
  async function tool(channel,args={},name='send_owner_test_'+channel,status='completed') {
    const call_id='tool_'+ ++seq,response_id='response_'+seq;
    ws.emit({type:'response.function_call_arguments.done',call_id,response_id,name,arguments:JSON.stringify(args)});
    ws.emit({type:'response.done',response:{id:response_id,status}});
    await new Promise(r=>setImmediate(r));
    return JSON.parse(ws.output.find(x=>x.item?.call_id===call_id)?.item.output??'null');
  }
  return {d,api,request,open,allow,tool,requests,accepts,diagnostics,ws,status:()=>request(AP,{headers:{authorization:'Bearer '+TOKEN}})};
}
test('real app environment pilot uses native Twilio and Resend, with Admin grants rather than durable or verbal consent',async t=>{
  const f=setup(t);
  assert.deepEqual((await f.open()).body,{accepted:true});
  assert.equal((await f.tool('sms')).sent,false);
  assert.equal(f.requests.length,0);
  assert.equal((await f.allow(['sms','email'])).status,200);
  assert.equal((await f.tool('email',{to:'x@example.invalid'})).sent,false);
  assert.deepEqual(await f.tool('sms'),{ok:true,sent:true});
  assert.deepEqual(await f.tool('email'),{ok:true,sent:true});
  assert.equal((await f.tool('sms')).sent,false); assert.equal((await f.tool('email')).sent,false);
  assert.equal((await f.allow(['email'])).status,409);
  assert.deepEqual(f.requests.map(x=>[x.channel,x.to]),[['sms',OWNER],['email',[MAIL]]]);
  assert.match(f.requests[0].body,/https:\/\/bestdealon\.app/);
  assert.doesNotMatch(f.requests[0].body+f.requests[1].body,/newsletter|subscriber|reply YES/i);
  assert.match(f.requests[1].idempotency,/^bdo-voice-owner-email-[a-f0-9]{64}$/);
  assert.equal(f.d.consent.canText('bestdealon',OWNER),false,'one admin grant is not reusable SMS consent');
  const emailAudit=fs.readFileSync(f.d.emailLogFile,'utf8');
  assert.match(emailAudit,/consent_authenticated_owner_admin/);assert.doesNotMatch(emailAudit,/consent_verbal/);
  const st=(await f.status()).body;
  assert.deepEqual(st.delivery,{sms:'provider_accepted',email:'provider_accepted'});
  assert.doesNotMatch(JSON.stringify(st),/allowed-owner@example|15550100999|rtc_synthetic/);
});
test('wrong caller, unsigned webhook, disabled channels and default-off flag lead to zero real dispatcher calls',async t=>{
  for (const row of [
    {ask:{phone:'+15550100998'}},{ask:{signed:false}},{setup:{ownerFlag:false}},
    {setup:{smsEnabled:false,emailEnabled:false}},{setup:{transportReady:false}},
  ]) {
    const f=setup(t,row.setup);
    await f.open(row.ask);
    const status=await f.status();
    assert.ok(status.status===404||status.body.status==='none',JSON.stringify(status));
    assert.equal(f.requests.length,0);
    assert.ok(f.accepts.every(a=>!a.tools.some(x=>x.name.startsWith('send_owner_test'))));
  }
});
test('site consent opt-outs and bad provider receipts are fail-closed and never retried',async t=>{
  const stop=setup(t);
  stop.d.consent.record('bestdealon',OWNER,'stop');
  stop.d.newsletter.record({e:MAIL,t:'bestdealon'},'unsubscribed');
  await stop.open();
  assert.equal((await stop.allow(['sms','email'])).status,200);
  assert.equal((await stop.tool('sms')).sent,false);
  assert.equal((await stop.tool('email')).sent,false);
  assert.equal(stop.requests.length,0);
  const failed=setup(t,{smsReply:{sid:matchSid,status:'failed'}, emailReply:{ok:true}});
  await failed.open();
  assert.equal((await failed.allow(['sms','email'])).status,200);
  for(const c of ['sms','email','sms','email']) assert.equal((await failed.tool(c)).sent,false);
  assert.deepEqual(failed.requests.map(x=>x.channel),['sms','email']);
  assert.deepEqual((await failed.status()).body.delivery,{sms:'unconfirmed',email:'unconfirmed'});
});
test('spoken two-channel owner request has a consistent tools-derived contract and safe diagnostics',async t=>{
  const f=setup(t);
  await f.open();
  const config=f.accepts[0];
  const spoken='could you email me and maybe text me a link';
  assert.match(config.instructions,new RegExp(spoken));
  assert.match(config.instructions,/You cannot see the private Admin approval; the tool checks it/);
  assert.doesNotMatch(config.instructions,/set_email_address|set_text_number|send_link_sms|transfer_to_human|newsletter|inbound test|caller-ID match/);
  const definitions=config.tools.filter(x=>x.name.startsWith('send_owner_test'));
  assert.deepEqual(definitions.map(x=>x.name).sort(),['send_owner_test_email','send_owner_test_sms']);
  assert.ok(definitions.every(x=>x.parameters.additionalProperties===false && !Object.keys(x.parameters.properties).length));
  f.ws.emit({type:'session.created',session:{tools:config.tools,internal_only:'DO_NOT_LOG_PROVIDER_FIELDS'}});
  // Script the documented Realtime events after the natural-language turn, not an actual model response.
  // The assertions above verify the instructions given to a real provider; this fixture verifies resulting wiring.
  let turn=0;
  const roleTurn=async()=>{
    f.ws.emit({type:'conversation.item.input_audio_transcription.completed',transcript:spoken});
    const response_id='intent_response_'+ ++turn;
    const ids=['email','sms'].map(channel=>{
      const call_id='intent_'+channel+'_'+turn;
      f.ws.emit({type:'response.function_call_arguments.done',call_id,response_id,name:'send_owner_test_'+channel,arguments:'{}'});
      return call_id;
    });
    f.ws.emit({type:'response.done',response:{id:response_id,status:'completed'}});
    await new Promise(r=>setImmediate(r));
    return ids.map(id=>JSON.parse(f.ws.output.find(x=>x.item?.call_id===id).item.output));
  };
  const denied=await roleTurn();
  assert.ok(denied.every(x=>x.error==='owner_approval_required'&&x.sent===false));
  assert.equal(f.requests.length,0);
  assert.equal((await f.allow(['sms','email'])).status,200);
  const approved=await roleTurn();
  assert.ok(approved.every(x=>x.sent===true));
  assert.deepEqual(f.requests.map(x=>x.channel).sort(),['email','sms']);
  f.ws.close();
  assert.ok(f.diagnostics.some(x=>x.phase==='accept_tool_manifest'&&x.owner_scope&&x.sms&&x.email));
  assert.ok(f.diagnostics.some(x=>x.phase==='sideband_ready'));
  assert.ok(f.diagnostics.some(x=>x.phase==='session_tool_readback'&&x.sms&&x.email));
  assert.ok(f.diagnostics.some(x=>x.phase==='owner_gate'&&x.reason==='approval_required'));
  assert.ok(f.diagnostics.some(x=>x.phase==='owner_gate'&&x.reason==='approval_consumed'));
  assert.equal(f.diagnostics.filter(x=>x.phase==='owner_result'&&x.result==='provider_accepted').length,2);
  assert.ok(f.diagnostics.some(x=>x.phase==='finish'&&x.owner_invocations===4));
  const audit=JSON.stringify(f.diagnostics);
  for(const forbidden of [spoken,OWNER,MAIL,TARGET,TOKEN,'DO_NOT_LOG_PROVIDER_FIELDS','rtc_synthetic',matchSid,matchMail])
    assert.ok(!audit.includes(forbidden));
});

test('new instructions never advertise a channel missing from the exact model manifest',async t=>{
  const smsOff=setup(t,{smsEnabled:false});
  await smsOff.open();
  const cfg=smsOff.accepts[0];
  assert.match(cfg.instructions,/call send_owner_test_email with \{\}/);
  assert.doesNotMatch(cfg.instructions,/send_owner_test_sms/);
  const lookup=setup(t,{ownerFlag:false});
  await lookup.open();
  assert.match(lookup.accepts[0].instructions,/send_link_sms/);
  assert.doesNotMatch(lookup.accepts[0].instructions,/lookup-only|send_owner_test_/);
  assert.ok(lookup.accepts[0].tools.some(tool => tool.name === 'send_email'));
});
test('a customer GPT call gets Grok send tools, the same instructions, and the handlers actually deliver', async t => {
  const f = setup(t);
  const caller = '+15550100777';
  const delays = [];
  const orig = setTimeout;
  global.setTimeout = (fn, ms, ...rest) => { delays.push(ms); const timer = orig(fn, ms, ...rest); timer.unref?.(); return timer; };
  try {
    assert.deepEqual((await f.open({ phone: caller })).body, { accepted: true });
    const accepted = f.accepts[0];
    const names = accepted.tools.map(tool => tool.name);
    for (const name of ['set_text_number', 'send_link_sms', 'set_email_address', 'send_email', 'take_message', 'transfer_to_human']) {
      assert.ok(names.includes(name), name);
    }
    assert.doesNotMatch(accepted.instructions, /Lookup only|inbound test|do not offer or claim to send/);
    assert.match(accepted.instructions, /send_link_sms/);
    assert.match(accepted.instructions, /send_email/);
    assert.ok(delays.includes(120000));
    assert.ok(!delays.includes(900000));
    async function invoke(name, args) {
      const call_id = 'cust_' + name, response_id = 'resp_' + name;
      f.ws.emit({ type: 'response.function_call_arguments.done', call_id, response_id, name, arguments: JSON.stringify(args) });
      f.ws.emit({ type: 'response.done', response: { id: response_id, status: 'completed' } });
      await new Promise(resolve => setImmediate(resolve));
      return JSON.parse(f.ws.output.find(item => item.item?.call_id === call_id)?.item.output ?? 'null');
    }
    assert.equal((await invoke('set_text_number', { use_caller_id: true })).confirmed, true);
    assert.equal((await invoke('send_link_sms', { url: 'https://bestdealon.app/', news_optin: false })).sent, true);
    assert.equal((await invoke('set_email_address', { email: 'caller@example.invalid', caller_said_yes: true })).confirmed, true);
    assert.equal((await invoke('send_email', { urls: ['https://bestdealon.app/'], topic: 'A page', newsletter_optin: false })).sent, true);
    assert.deepEqual(f.requests.map(row => [row.channel, row.to]), [['sms', caller], ['email', ['caller@example.invalid']]]);
  } finally { global.setTimeout = orig; }
});

test('signed production-style OpenAI sideband routes categorized missed topics and unresolved actions to their native Admin and daily briefing records',async t=>{
  const f=setup(t,{ownerFlag:false,smsEnabled:false});
  f.d.kbFor=()=>({answer:()=>({found:false})});
  assert.deepEqual((await f.open()).body,{accepted:true});
  const tool=(name,args,status)=>f.tool(null,args,name,status);
  const manifest=f.accepts[0].tools.map(x=>x.name);
  assert.ok(manifest.includes('transfer_to_human') && manifest.includes('note_unanswered') && manifest.includes('note_voice_followup'));
  assert.ok(!manifest.includes('send_owner_test_sms'));
  const sensitive='example-secret@example.invalid';
  await tool('kb_answer',{question:'What are the business hours? '+sensitive});
  await tool('note_unanswered',{question:'business hours for helper '+sensitive});
  await tool('send_link_sms',{url:'https://bestdealon.app',note:sensitive});
  await tool('transfer_to_human',{reason:sensitive});
  assert.equal((await tool('note_voice_followup',{category:'feedback',note:sensitive})).ok,false);
  assert.equal((await tool('note_voice_followup',{category:'feedback'})).ok,true);
  await tool('note_voice_followup',{category:'email'},'cancelled');
  f.ws.close();
  assert.equal(f.requests.length,0);
  const read=file=>fs.readFileSync(file,'utf8');
  const raw=read(f.d.kbGapFile)+read(f.api.owner.files.events);
  for (const secret of [sensitive,OWNER,'rtc_synthetic']) assert.ok(!raw.includes(secret));
  const gaps=read(f.d.kbGapFile).trim().split('\n').map(JSON.parse);
  assert.deepEqual(gaps.map(x=>[x.tenant,x.question,x.reason]),[['bestdealon','Business hours or availability','model_unanswered']]);
  const events=read(f.api.owner.files.events).trim().split('\n').map(JSON.parse).filter(x=>x.kind==='voice_followup');
  assert.deepEqual(events.map(x=>x.category),['sms','transfer','feedback']);
  const tenant=f.d.tenants.get('bestdealon');
  const brief=f.api.owner.briefingPreview(tenant);
  for (const term of ['3 items need follow-up','text request unresolved','transfer request unresolved','One question','Business hours or availability']) assert.ok(brief.includes(term),brief);
  assert.ok(!brief.includes('email request unresolved'));
  assert.ok(!f.api.owner.briefingPreview({...tenant,id:'different'}).includes('request unresolved'));
});

test('a later successful tool result clears a transient failure before daily reporting',async t=>{
  const f=setup(t,{ownerFlag:false});
  await f.open();
  const call=(name,args)=>f.tool(null,args,name);
  assert.equal((await call('send_link_sms',{url:'https://bestdealon.app'})).ok,false);
  assert.equal((await call('note_voice_followup',{category:'sms'})).ok,true);
  f.d.consent.record('bestdealon',OWNER,'inbound');
  assert.equal((await call('set_text_number',{use_caller_id:true})).ok,true);
  assert.equal((await call('send_link_sms',{url:'https://bestdealon.app'})).sent,true);
  f.ws.close();
  assert.equal(f.requests.length,1);
  assert.ok(!f.api.owner.briefingPreview(f.d.tenants.get('bestdealon')).includes('text request unresolved'));
});

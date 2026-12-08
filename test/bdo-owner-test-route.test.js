'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { APPROVAL_PATH, createBdoOwnerTestRoute } = require('../src/bdo-owner-test-route');
const { createOpenAiInbound } = require('../src/bdo-openai-inbound');
const TOKEN = '01'.repeat(32);
const OWNER = '+15550100123';
const EMAIL = 'fixture@example.invalid';
const at = 1796815000000;
class FakeWs extends EventTarget {
  readyState=0;
  output=[];
  send(value) { this.output.push(JSON.parse(value)); }
  open() { this.readyState=1; this.dispatchEvent(new Event('open')); }
  close() { this.readyState=3; this.dispatchEvent(new Event('close')); }
  receive(data) { this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(data)})); }
}
async function fixture(t) {
  let time=at;
  const clock=()=>time;
  const route=createBdoOwnerTestRoute({enabled:true,ownerCaller:OWNER,emailRecipient:EMAIL,authToken:TOKEN,clock});
  const wire=[];
  const transport={ctxCall:()=>({run:async(name,args)=>{
    wire.push({name,args});
    return name.startsWith('set_') ? {ok:true,confirmed:true} : {ok:true,sent:true};
  }})};
  const tenant={id:'bestdealon',sms_enabled:true,email_enabled:true};
  const sockets=new Map();
  const provider=createOpenAiInbound({enabled:true,apiKey:'fixture-key',clock,
    verifyWebhook:(_raw,headers)=>headers['webhook-signature']==='synthetic-authorized',
    authorizeIncoming:data=>data.route==='signed' ? {caller:data.caller,tenant} : null,
    prepareCall:({caller,tenant},{callId})=>({
      voice:'marin',greeting:'Hello',instructions:'Pilot fixture',
      tools:{definitions:()=>[],ctxCall:()=>({run:()=>assert.fail('unexpected use')})},
      ...route.forCall({tenant,caller,callId,deliveryTools:transport,emailReady:true})
    }),
    fetchImpl:async()=>({ok:true}),
    openSocket:url=>{
      const ws=new FakeWs(); sockets.set(new URL(url).searchParams.get('call_id'),ws); return ws;
    }
  });
  const srv=http.createServer((req,res)=>route.route(req,res));
  await new Promise(r=>srv.listen(0,'127.0.0.1',r));
  t.after(()=>{for(const socket of sockets.values()) socket.close(); srv.closeAllConnections(); srv.close();});
  async function request({token=TOKEN, method='GET', path=APPROVAL_PATH, headers={}, data}={}) {
    return new Promise((resolve,reject)=>{
      const raw= typeof data==='string' ? data : data===undefined ? undefined : JSON.stringify(data);
      const req=http.request({hostname:'127.0.0.1',port:srv.address().port,path,method,
        headers:{...(token ? {authorization:'Bearer '+token} : {}),
          ...(raw!==undefined ? {'content-type':'application/json'} : {}), ...headers}},res=>{
        const parts=[]; res.on('data',c=>parts.push(c));res.on('end',()=>{
          const output=Buffer.concat(parts).toString();
          for (const secret of [OWNER,EMAIL,TOKEN,'rtc_first','rtc_second']) assert.ok(!output.includes(secret));
          resolve({code:res.statusCode, headers:res.headers, body:output ? JSON.parse(output) : null});
        });
      });req.on('error',reject);req.end(raw);
    });
  }
  function intake(id, caller=OWNER, route='signed', signature='synthetic-authorized') {
    return provider.handle({rawBody:Buffer.from(JSON.stringify({type:'realtime.call.incoming',data:{call_id:id,caller,route}})),headers:{
      'webhook-id':'wh_'+id,'webhook-signature':signature
    }});
  }
  let ordinal=0;
  async function invoke(id,name) {
    const ws=sockets.get(id);
    const call_id='fn_'+ ++ordinal,response_id='res_'+ordinal;
    ws.receive({type:'response.function_call_arguments.done',call_id,response_id,name,arguments:'{}'});
    ws.receive({type:'response.done',response:{id:response_id,status:'completed'}});
    await new Promise(resolve=>setImmediate(resolve));
    return JSON.parse(ws.output.find(event=>event.item?.call_id===call_id).item.output);
  }
  return {request,intake,sockets,invoke,wire,advance:ms=>{ time+=ms; }};
}
test('owner test route is off without flag or valid private settings',()=>{
  assert.equal(createBdoOwnerTestRoute({ownerCaller:OWNER,emailRecipient:EMAIL,authToken:TOKEN}),null);
  for(const changes of [{authToken:'no'}, {emailRecipient:'mixedCase@example.invalid'}, {ownerCaller:'anonymous'}]) {
    assert.equal(createBdoOwnerTestRoute({enabled:true,ownerCaller:OWNER,emailRecipient:EMAIL,authToken:TOKEN,...changes}),null);
  }
});
test('HTTP endpoint has no browser access, is exact path and requires dedicated bearer',async t=>{
  const f=await fixture(t);
  for(const options of [{token:null},{token:'20'.repeat(32)},{path:APPROVAL_PATH+'?private=1'}]) {
    assert.equal((await f.request(options)).code,404);
  }
  for(const headers of [{origin:''},{origin:'https://bestdealon.app'},{'sec-fetch-mode':'same-origin'}]) {
    assert.equal((await f.request({headers})).code,403);
  }
  assert.equal((await f.request({method:'HEAD'})).code,405);
  const r=await f.request();
  assert.equal(r.headers['cache-control'],'no-store');
  assert.deepEqual(r.body,{status:'none',callId:null,channels:[]});
});
test('only a signed owner session that actually opened is eligible; call close destroys approval',async t=>{
  const f=await fixture(t);
  assert.equal((await f.intake('rtc_unauth',OWNER,'signed','wrong')).status,401);
  await f.intake('rtc_bad_route',OWNER,'unsigned');
  await f.intake('rtc_nonowner','+15550100124');
  f.sockets.get('rtc_nonowner').open();
  assert.equal((await f.request()).body.status,'none');
  assert.equal(f.sockets.has('rtc_bad_route'),false);
  await f.intake('rtc_first');
  assert.equal((await f.request()).body.status,'none');
  f.sockets.get('rtc_first').open();
  const r=(await f.request()).body;
  assert.equal(r.status,'active'); assert.match(r.callId,/^[a-f0-9]{32}$/);
  assert.deepEqual(r.channels,['sms','email']);
  assert.equal(r.destinations.sms,'•••• 0123');
  await f.intake('rtc_second');
  f.sockets.get('rtc_second').open();
  assert.equal((await f.request()).body.callId,r.callId);
  assert.equal((await f.request({method:'POST',data:{callId:r.callId,channels:['email']}})).code,200);
  f.sockets.get('rtc_first').close();
  assert.equal((await f.request()).body.status,'none');
  assert.equal((await f.request({method:'POST',data:{callId:r.callId,channels:['sms']}})).code,409);
  assert.equal(f.wire.length,0);
});
test('authorized HTTP approval reaches only corresponding existing handler; tenant and recipients not exposed',async t=>{
  const f=await fixture(t);
  await f.intake('rtc_first'); f.sockets.get('rtc_first').open();
  const {callId}=(await f.request()).body;
  const approve=(id,channels,extra={})=>f.request({method:'POST',data:{callId:id,channels,...extra}});
  assert.equal((await f.invoke('rtc_first','send_owner_test_sms')).sent,false);
  assert.equal((await approve('11'.repeat(16),['sms'])).code,409);
  assert.equal((await approve(callId,['sms','sms'])).code,400);
  assert.equal((await approve(callId,['sms'],{recipient:OWNER})).code,400);
  assert.equal((await f.request({method:'POST',data:'X'.repeat(600)})).code,400);
  assert.deepEqual((await approve(callId,['sms'])).body,{ok:true});
  assert.equal((await f.invoke('rtc_first','send_owner_test_email')).sent,false);
  assert.deepEqual(await f.invoke('rtc_first','send_owner_test_sms'),{ok:true,sent:true});
  assert.equal((await approve(callId,['sms'])).code,409);
  assert.deepEqual(f.wire.map(x=>x.name),['set_text_number','send_link_sms']);
  assert.equal(f.wire[1].args.news_optin,false);
  await approve(callId,['email']); f.advance(120001);
  assert.equal((await f.invoke('rtc_first','send_owner_test_email')).sent,false);
  assert.equal((await f.request()).body.status,'none');
  assert.equal(f.wire.length,2);
});
test('email approval drives only one fixed recipient through the existing email path',async t=>{
  const f=await fixture(t);
  await f.intake('rtc_first'); f.sockets.get('rtc_first').open();
  const {callId}=(await f.request()).body;
  assert.equal((await f.request({method:'POST',data:{callId,channels:['email']}})).code,200);
  assert.deepEqual(await f.invoke('rtc_first','send_owner_test_email'),{ok:true,sent:true});
  assert.equal((await f.invoke('rtc_first','send_owner_test_email')).sent,false);
  assert.deepEqual(f.wire.map(x=>x.name),['set_email_address','send_email']);
  assert.deepEqual(f.wire[0].args,{email:EMAIL,caller_said_yes:true});
  assert.equal(f.wire[1].args.newsletter_optin,false);
});

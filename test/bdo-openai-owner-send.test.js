'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHmac, randomBytes} = require('node:crypto');
const {createOpenAiInbound, createOpenAiVerifier} = require('../src/bdo-openai-inbound');

const PHONE = '+15550100123';
const EMAIL = 'test-owner@example.invalid';
const CALL = 'rtc_owner_test';
const AT = 1796745660000;
const KEY = randomBytes(32);
class FakeSocket extends EventTarget {
  readyState = 1;
  emitted = [];
  send(data) { this.emitted.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  incoming(data) { this.dispatchEvent(new MessageEvent('message', {data: JSON.stringify(data)})); }
}
async function fixture(t, overrides = {}) {
  const effects = [], deliveries = [], consents = [], reads = [];
  const tenant = {id: 'bestdealon', sms_enabled: true, email_enabled: true, ...overrides.tenant};
  const clock = overrides.clock ?? (() => AT);
  const ws = new FakeSocket();
  t.after(() => ws.close());
  const ownerPolicy = {enabled: true, ownerCaller: PHONE, smsRecipient: PHONE, emailRecipient: EMAIL,
    consumeApproval: async scope => {
      consents.push(scope);
      return { ...scope, source: 'authenticated_owner_admin', approvedAt: AT-100, expiresAt: AT+1000,
        ...overrides.approval };
    },
    deliveryTools: {ctxCall: ctx => ({run: async (name,args) => {
      effects.push({name,args});
      assert.equal(ctx.caller, PHONE);
      if (name.startsWith('set_')) return overrides.confirmResult ?? {ok: true, confirmed: true};
      deliveries.push({name,args});
      if (overrides.failDelivery) throw Error('sensitive provider response must not leak');
      return overrides.result ?? {ok: true, sent: true, to_masked: 'raw details never surfaced'};
    }})},
    ...overrides.policy,
  };
  const accepted = [];
  const handler = createOpenAiInbound({
    enabled: true, apiKey: 'fixture', clock, verifyWebhook: createOpenAiVerifier('whsec_'+KEY.toString('base64'), {clock}),
    authorizeIncoming: () => ({ tenant, caller: Object.hasOwn(overrides, 'caller') ? overrides.caller : PHONE }),
    prepareCall: () => ({ instructions:'Fixture instructions', greeting:'Fixture hello', voice:'marin',
      tools: {definitions:()=>['kb_answer','product_search','order_status','send_email','set_text_number']
        .map(name=>({type:'function',name,parameters:{type:'object'}})),
      ctxCall: () => ({run:async (name) => {reads.push(name);return {ok:true};}})},
      ownerTestSend: ownerPolicy }),
    fetchImpl: async (url, opts) => {
      if (url.endsWith('/accept')) accepted.push(JSON.parse(opts.body));
      return {ok:true};
    }, openSocket: () => ws,
  });
  const rawBody=Buffer.from(JSON.stringify({type:'realtime.call.incoming',data:{call_id:CALL}}));
  const id='wh_fixture1', ts=String(AT/1000);
  const headers={'webhook-id':id,'webhook-timestamp':ts,'webhook-signature':'v1,'+
    createHmac('sha256',KEY).update(id+'.'+ts+'.').update(rawBody).digest('base64')};
  const res = await handler.handle({rawBody,headers});
  const definitions = accepted[0]?.tools.map(x=>x.name) ?? [];
  let seq=0;
  async function invoke(name, args = {}) {
    const n=++seq, call_id='fn_'+n, response_id='resp_'+n;
    ws.incoming({type:'response.function_call_arguments.done',response_id,call_id,name,arguments:JSON.stringify(args)});
    ws.incoming({type:'response.done',response:{id:response_id,status:'completed'}});
    await new Promise(resolve => setImmediate(resolve));
    return JSON.parse(ws.emitted.find(x=>x.item?.call_id===call_id)?.item.output ?? 'null');
  }
  return {res,definitions,invoke,effects,deliveries,consents,reads};
}

test('Each channel requires separate authenticated approval; fixed recipient and payload only; one attempt per channel', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.definitions, ['kb_answer','product_search','send_owner_test_sms','send_owner_test_email']);
  assert.deepEqual(await f.invoke('send_owner_test_sms'), {ok:true,sent:true});
  assert.deepEqual(await f.invoke('send_owner_test_email'), {ok:true,sent:true});
  assert.equal((await f.invoke('send_owner_test_email')).sent,false);
  assert.equal((await f.invoke('send_owner_test_sms')).sent,false);
  assert.deepEqual(f.consents, [
    {tenantId:'bestdealon',callId:CALL,caller:PHONE,channel:'sms',recipient:PHONE},
    {tenantId:'bestdealon',callId:CALL,caller:PHONE,channel:'email',recipient:EMAIL},
  ]);
  assert.deepEqual(f.effects, [
    {name:'set_text_number',args:{use_caller_id:true}},
    {name:'send_link_sms',args:{url:'https://bestdealon.app/',news_optin:false}},
    {name:'set_email_address',args:{email:EMAIL,caller_said_yes:true}},
    {name:'send_email',args:{urls:['https://bestdealon.app/'],topic:'Best Deal On owner test',newsletter_optin:false}},
  ]);
});
test('Default-off, missing approval seam, anonymous, nonowner, wrong recipient or queued SMS do not send', async t => {
  for (const options of [
    {policy:{enabled:undefined}}, {policy:{consumeApproval:undefined}}, {caller:null},
    {caller:'+15550100124'}, {policy:{smsRecipient:'+15550100124'}}, {policy:{emailRecipient:'not valid'}},
    {tenant:{approval_mode:true,instant_link_reply:false}},
  ]) {
    const f = await fixture(t,options);
    await f.invoke('send_owner_test_sms');
    assert.equal(f.effects.length,0);
    assert.equal(f.definitions.includes('send_owner_test_sms'),false);
  }
});
test('Unapproved, wrong-channel, wrong-recipient, wrong-session, expired or model-only consent never invokes existing send tools', async t => {
  for (const options of [
    {policy:{consumeApproval:() => false}}, {approval:{channel:'sms'}},
    {approval:{recipient:'other@example.invalid'}}, {approval:{callId:'rtc_other'}},
    {approval:{expiresAt:AT-1}}, {approval:{source:'model_confirmed'}},{approval:{caller:'+15550100124'}},
  ]) {
    const f = await fixture(t,options);
    assert.equal((await f.invoke('send_owner_test_email')).sent,false);
    assert.equal(f.effects.length,0);
  }
});
test('Rejects model destination or consent arguments, generic send, raw setter and order lookup', async t => {
  const f = await fixture(t);
  await f.invoke('send_owner_test_email',{email:EMAIL,caller_said_yes:true});
  for(const name of ['order_status','send_email','set_text_number']) {
    await f.invoke(name);
    assert.equal(f.definitions.includes(name),false);
  }
  assert.equal(f.effects.length + f.reads.length + f.consents.length,0);
});
test('Existing confirmation rejection never reaches provider handler', async t => {
  const f = await fixture(t,{confirmResult:{ok:false,confirmed:false,reason:'do not show'}});
  assert.equal((await f.invoke('send_owner_test_sms')).sent,false);
  assert.deepEqual(f.effects.map(x=>x.name),['set_text_number']);
  assert.equal(f.deliveries.length,0);
});
test('Provider failure or queue-like success never claimed sent, raw failure details hidden, no retry', async t => {
  for (const options of [{result:{ok:true,queued_for_approval:'secret-id'}},{failDelivery:true},{result:{ok:false,error:'private'}}]) {
    const f = await fixture(t,options);
    const output = await f.invoke('send_owner_test_email');
    assert.deepEqual(output,{ok:false,sent:false,error:'owner_test_delivery_unconfirmed'});
    await f.invoke('send_owner_test_email');
    assert.equal(f.deliveries.length,1);
  }
});

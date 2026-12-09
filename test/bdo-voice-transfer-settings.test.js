'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {PATH,createBdoVoiceTransferSettings,normalizeUsPhone}=require('../src/bdo-voice-transfer-settings');
const token='a'.repeat(64), current='+17275550188', replacement='+13125550199';
function fixture(t) {
  const tenant={id:'bestdealon',name:'Fixture',transfer_target:'tel:'+current,keep:'unchanged'};
  const saved=[];
  const tenants={get:id=>id==='bestdealon'?tenant:null,forNumber:n=>n==='+17275550002'?tenant:null,saveAtomic:t=>saved.push(t)};
  const handler=createBdoVoiceTransferSettings({enabled:true,tenants,authToken:token});
  const s=http.createServer((req,res)=>handler(req,res));
  t.after(()=>{s.closeAllConnections();s.close();});
  return { tenant,saved,tenants, enter:async()=>{
    await new Promise(r=>s.listen(0,'127.0.0.1',r));
    return ({body,headers={},path=PATH,bearer=token}={})=>new Promise((resolve,reject)=>{
      const data=body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body);
      const req=http.request({hostname:'127.0.0.1',port:s.address().port,path,method:data===undefined?'GET':'POST',
        headers:{...bearer&&{authorization:'Bearer '+bearer},'content-type':'application/json',...headers}},res=>{
        const chunks=[];res.on('data',b=>chunks.push(b));
        res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks)),headers:new Headers(res.headers)}));
      });
      req.on('error',reject);req.end(data);
    });
  }};
}
test('normalizes editable US numbers, rejects other NANP and international FX, SIP, extensions, services',()=>{
  for(const n of ['(727) 555-0188','1-727-555-0188','+1 727 555 0188','727.555.0188',current]) assert.equal(normalizeUsPhone(n),current);
  for(const n of ['+14165550199','+18765550199','+447700900000','+18005550100','+19005550100',
    'sip:+17275550188@example.org','tel:+17275550188','727 555 0188 ext 12','727 911 0188','911','+1 727 123 4567']) assert.equal(normalizeUsPhone(n),null,n);
});
test('private HTTP entry verifies auth, validates write, saves once, rejects stale update, and reads canonical number',async t=>{
  const f=fixture(t), ask=await f.enter();
  assert.equal((await ask({bearer:null})).status,404);
  assert.equal((await ask({bearer:'b'.repeat(64)})).status,404);
  assert.equal((await ask({headers:{origin:'https://bestdealon.app'}})).status,403);
  assert.equal((await ask({headers:{'sec-fetch-mode':'cors'}})).status,403);
  assert.equal((await ask({path:PATH+'?extra'})).status,404);
  let r=await ask();
  assert.equal(r.body.phone,current);
  assert.match(r.body.revision,/^[a-f0-9]{32}$/);
  assert.equal(r.headers.get('cache-control'),'no-store');
  const revision=r.body.revision;
  for(const phone of ['sip:outside.invalid','+17275550002','+14165550199']) assert.deepEqual((await ask({body:{phone,revision}})).body,{error:'invalid_number'});
  assert.equal((await ask({body:{phone:replacement,revision,tenant:'other'}})).status,400);
  assert.equal((await ask({body:'x'.repeat(600)})).status,413);
  assert.equal(f.saved.length,0);
  r=await ask({body:{phone:'(312) 555-0199',revision}});
  assert.equal(r.status,200);
  assert.equal(r.body.phone,replacement);
  assert.notEqual(r.body.revision,revision);
  assert.equal(f.tenant.transfer_target,'tel:'+replacement);
  assert.deepEqual(f.saved,[{id:'bestdealon',name:'Fixture',transfer_target:'tel:'+replacement,keep:'unchanged'}]);
  assert.equal((await ask({body:{phone:current,revision}})).status,409);
  assert.equal((await ask({body:{phone:replacement,revision:r.body.revision}})).status,200);
  assert.deepEqual((await ask()).body,r.body);
  assert.equal(f.saved.length,1);
});
test('unsafe existing SIP target never leaks; storage error leaves both in-service providers on previous setting',async t=>{
  const f=fixture(t);f.tenant.transfer_target='sip:private-string@example.test';
  const ask=await f.enter();const {body}=await ask();
  assert.equal(body.phone,null);
  assert.ok(!JSON.stringify(body).includes('private-string'));
  f.tenants.saveAtomic=()=>{throw new Error('contains-sensitive-content');};
  assert.deepEqual((await ask({body:{phone:replacement,revision:body.revision}})).body,{error:'storage_unavailable'});
  assert.equal(f.tenant.transfer_target,'sip:private-string@example.test');
});

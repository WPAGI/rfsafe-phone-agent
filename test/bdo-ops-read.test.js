'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildDeps } = require('../src/runtime');
const { createApp } = require('../src/app');
const { ENV } = require('./helpers');
const { P } = require('../src/bdo-ops-read');
const { CallRecords } = require('../src/admin');
const { SentMessages } = require('../src/messages');
const key = 'EXAMPLE_' + 'x'.repeat(48);
const domain = 'bestdealon.app';
const at = '2026-12-08T16:00:00.000Z';
const scoped = { at, tenant:'bestdealon' };
const other = { at, tenant:'rfsafe' };
const unowned = { at };
const recipients = { to: ['person@bestdealon.app'] };

async function fixture(t, opts = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bdo-ops-synthetic-'));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const callFile = path.join(dir, 'calls.jsonl');
  const sentFile = path.join(dir, 'messages.jsonl');
  const kbGapFile = path.join(dir, 'gaps.jsonl');
  const seed = (file, rows) => fs.writeFile(file, rows.map(row => JSON.stringify(row)+'\n').join('') + '{invalid fixture}\n');
  await seed(callFile,[
    {...scoped, seconds:19, direction:'outbound_owner', caller:'not projected', summary:'not projected'},
    {...other, seconds:33}, {...unowned, seconds:44}
  ]);
  await seed(sentFile,[
    {...scoped, channel:'email', status:'accepted', subject:'Reply to demo@example.invalid', text:'secret fixture'},
    {...scoped, channel:'sms', status:'sent', text:'secret fixture'},
    {...other, channel:'email', subject:'RF Safe'}, {...unowned, channel:'sms', status:'failed'}
  ]);
  await seed(kbGapFile,[
    {...scoped, channel:'voice', question:'Is demo@example.invalid reachable?'}, {...other, question:'unrelated'}, {...unowned, question:'unassigned'}
  ]);
  const deps = { env:{BDO_OPS_READ_ENABLED:'1',BDO_OPS_READ_KEY:key},
    tenants:{list:()=>[{id:'bestdealon',brand:{site:domain}},{id:'rfsafe',brand:{site:'rfsafe.app'}}]},
    callRecords:new CallRecords({file:callFile}),
    sentMessages:new SentMessages({file:sentFile}),
    kbGapFile,
    clock:Date.parse.bind(Date,at),
    listMail:async()=>({messages:[
      {...recipients,created_at:at,subject:'BDO example',text:'private fixture'},
      {to:['person@bestdealon.app.invalid'],subject:'near-match'},
      {to:['person@rfsafe.app'],subject:'separate tenant'},
      {from:'person@bestdealon.app',subject:'not inbound to target'},
    ],errors:[]}),
    ...opts
  };
  const d = buildDeps({mode:'demo', env:{...ENV,...deps.env}, tenantsDir:path.join(__dirname,'../demo/tenants'), dataDir:dir, log:()=>{}});
  const server = http.createServer(createApp({...d,...deps}).handler);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return async (view, { authorization='Bearer '+key, method='GET', headers={} }={}) => {
    const res = await fetch('http://127.0.0.1:'+server.address().port+P+view,{method,headers:{authorization,...headers}});
    return {status:res.status, headers:res.headers, body:await res.json()};
  };
}

test('serves only BDO and minimum fields from actual disk readers; sends nothing',async t=>{
  const request=await fixture(t);
  const cases = {calls:[{at,direction:'outbound_owner',seconds:19}],
    texts:[{at,status:'sent',subject:''}],
    'sent-email':[{at,status:'accepted',subject:'Reply to [email]'}],
    'incoming-mail':[{at,subject:'BDO example'}],
    missed:[{at,channel:'voice',question:'Is [email] reachable?'}]};
  for (const [view,items] of Object.entries(cases)) {
    const r=await request(view); assert.equal(r.status,200); assert.equal(r.headers.get('cache-control'),'no-store');
    assert.deepEqual(r.body,{site:domain,view,items,...(view==='incoming-mail'?{partial:false}:{})});
  }
});
test('rejects wrong key, browser traffic, unsupported methods, query and unknown view',async t=>{
  const req=await fixture(t);
  assert.equal((await req('calls',{authorization:'Bearer invalid'})).status,401);
  assert.equal((await req('calls',{method:'POST'})).status,404);
  assert.equal((await req('calls',{headers:{'sec-fetch-site':'same-origin'}})).status,404);
  assert.equal((await req('calls',{headers:{Origin:'https://bestdealon.app'}})).status,404);
  assert.equal((await req('calls?tenant=rfsafe')).status,404);
  assert.equal((await req('unknown')).status,404);
});
test('disabled and same BDO slug at different domain do not read any data',async t=>{
  const disabled=await fixture(t,{env:{},callRecords:{read(){throw new Error('must not read')}}});
  assert.equal((await disabled('calls')).status,404);
  const wrong=await fixture(t,{tenants:{list:()=>[{id:'bestdealon',brand:{site:'rfsafe.app'}}]}});
  assert.equal((await wrong('calls')).status,404);
});
test('mail fetch coalesces, cache expires, error details and unrelated mail never escape',async t=>{
  let calls=0, now=0;
  const req=await fixture(t,{clock:()=>now,listMail:async()=>({messages:++calls===1?
    [{...recipients,subject:'Only BDO'}]:[{to:['person@rfsafe.app'],subject:'Other'}],errors:['upstream private detail']})});
  const [a,b]=await Promise.all([req('incoming-mail'),req('incoming-mail')]);
  assert.equal(calls,1); assert.equal(a.body.partial,true); assert.deepEqual(a.body,b.body);
  now+=60001;
  assert.deepEqual(await req('incoming-mail').then(({status,body})=>({status,body})),{status:502,body:{error:'source_unavailable'}});
  assert.equal(calls,2);
});
test('actual Resend reader passes only minimal exact-domain projected data from injected GET',async t=>{
  const reads=[];
  const req=await fixture(t,{ listMail:undefined, env:{BDO_OPS_READ_ENABLED:'1',BDO_OPS_READ_KEY:key,RESEND_MAIL_READ_KEY:'re_synthetic'},
    mailFetch:async (url,options)=>{
      const uri=new URL(url);
      assert.equal(uri.origin,'https://api.resend.com');
      assert.equal(options?.method ?? 'GET','GET');
      assert.equal(options?.headers?.authorization,'Bearer re_synthetic');
      reads.push(uri.pathname);
      const data=uri.pathname==='/emails/receiving'?[
        {...recipients,id:'synthetic',created_at:at,subject:'Safe subject',text:'not projected'},
        {id:'other',to:['person@not.bestdealon.app'],subject:'not BDO'},
      ]:[];
      return {ok:true,json:async()=>({data,has_more:false})};
    },
  });
  assert.deepEqual((await req('incoming-mail')).body,
    {site:domain,view:'incoming-mail',items:[{at,subject:'Safe subject'}],partial:false});
  assert.deepEqual(reads.sort(),['/emails/receiving','/inboxes']);
});

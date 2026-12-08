'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const { buildDeps }=require('../src/runtime');
const { createApp }=require('../src/app');
const { EdgeStore }=require('../vendor/sitemail/src/edgetest/store');

const stamp='2026-12-08T00:00:00.000Z', key='Parity_fixture_test_key_only_do_not_reuse_012345678';
const hostile=' \u200b=HYPERLINK("https://fixture.invalid")';
const tenant='bestdealon';
const prefix='/internal/bdo-parity/v1/';
function line(file, entries) { fs.writeFileSync(file,entries.map(x=>JSON.stringify(x)).join('\n')+'\n'); }
async function setup(t,{enabled=true,records=true}={}) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'bdo-owner-parity-'));
  const app=createApp(buildDeps({mode:'demo',dataDir,tenantsDir:path.resolve(__dirname,'../deploy/bestdealon/tenants'),log:()=>{},
    env:{BDO_OPS_READ_ENABLED:enabled?'1':'0',BDO_OPS_READ_KEY:key}}));
  const files=['newsletter.jsonl','call-records.jsonl','sent-messages.jsonl','kb-gaps.jsonl','edge-testing/bestdealon.app.json'];
  if(records) {
    line(path.join(dataDir,files[0]),[
      {tenant,at:stamp,kind:'confirmed',name:hostile,email:'fixture-user@example.test',source:'phone',ip:'127.0.0.1',ua:'PRIVATE-UA'},
      {tenant,at:stamp,kind:'link',email:'fixture-user@example.test',phone:'+15555550100'},
      {tenant,at:stamp,kind:'sms_pending',phone:'+15555550100'}, {tenant,at:stamp,kind:'sms_confirmed',phone:'+15555550100'},
      {tenant:'rfsafe',at:stamp,kind:'confirmed',name:'FOREIGN_CSV',email:'foreign@example.test'},
      {at:stamp,kind:'confirmed',name:'UNSCOPED',email:'unscoped@example.test'},
    ]);
    line(path.join(dataDir,files[1]),[{tenant,at:stamp,caller:'+15555550100',summary:'voice fixture call'},{tenant:'other',at:stamp,summary:'FOREIGN_CSV'}]);
    line(path.join(dataDir,files[2]),[
      {tenant,at:stamp,channel:'email',subject:hostile,to:'fixture-user@example.test',text:'Line 1\nHe said "hi", there.',html:'UNEXPORTED HTML'},
      {tenant,at:stamp,channel:'sms',to:'+15555550100',text:'\t@SUM(1)'},
      {tenant,at:stamp,channel:'sms_in',from:'+15555550100',text:'UNEXPORTED INBOUND'},
      {tenant:'other',at:stamp,channel:'email',text:'FOREIGN_CSV'}, {at:stamp,channel:'sms',text:'UNSCOPED'},
    ]);
    line(path.join(dataDir,files[3]),[{tenant,at:stamp,channel:'voice',question:'How does the fixture work?'},{tenant:'other',at:stamp,channel:'voice',question:'FOREIGN_CSV'}]);
    const edge=new EdgeStore({file:path.join(dataDir,files[4])});
    edge.upsertTest({id:'fixture.1',site:'bestdealon.app',subject:'One saved test',question:'Can I find an article?',expected:'Find a published article.'});
    edge.upsertTest({id:'fixture.2',site:'bestdealon.app',from:'real-person@invalid-example.com',subject:'Invalid case',question:'Not usable'});
    edge.upsertTest({id:'other.1',site:'rfsafe.app',subject:'FOREIGN_CSV',question:'Invisible'});
    edge.putRun({id:'foreign-run',site:'rfsafe.app',product_version:'1.0.0',run_number:1,status:'done'});
    edge.setResult('foreign-run','fixture.1',{reply:'FOREIGN_CSV'});
    edge.save();
  }
  const server=http.createServer(app.handler);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>{server.close(()=>{fs.rmSync(dataDir,{recursive:true,force:true});r();});}));
  const get=(name,{auth=key,method='GET',headers={}}={})=>new Promise((resolve,reject)=>{
    const q=http.request({host:'127.0.0.1',port:server.address().port,path:prefix+name,method,headers:{
      ...(auth?{authorization:'Bearer '+auth}:{}),...headers
    }},res=>{let body='';res.setEncoding('utf8');res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body}));});
    q.on('error',reject);q.end();
  });
  const read=()=>files.map(f=>path.join(dataDir,f)).filter(f=>fs.existsSync(f)).map(f=>fs.readFileSync(f,'utf8'));
  return {get,read};
}
test('checks owner bearer/default-off and rejects browser or mutation',async t=>{
  const off=await setup(t,{enabled:false,records:false});
  assert.equal((await off.get('subscribers')).status,404);
  const {get}=await setup(t);
  assert.equal((await get('export/calls',{auth:''})).status,401);
  assert.equal((await get('newsletter',{headers:{origin:'https://bestdealon.app'}})).status,404);
  assert.equal((await get('subscribers',{method:'POST'})).status,404);
  assert.equal((await get('edge-testing/check/fixture.1',{method:'POST'})).status,404);
  assert.equal((await get('export/__proto__')).status,404);
});
test('native BDO subscriber state and consent event counts reflect only exact tenant',async t=>{
  const {get,read}=await setup(t); const before=read();
  const s=await get('subscribers'); const n=await get('newsletter');
  assert.equal(s.status,200); assert.equal(s.headers['cache-control'],'no-store');
  const rows=JSON.parse(s.body);
  assert.equal(rows.total,1);
  assert.equal(rows.items[0].email_optin,'subscribed');
  assert.equal(rows.items[0].sms_optin,'subscribed');
  assert.equal(JSON.parse(n.body).counts.sms_subscribed,1);
  assert.deepEqual(new Set(JSON.parse(n.body).items.map(x=>x.event)),new Set(['confirmed','sms_pending','sms_confirmed']));
  assert.doesNotMatch(s.body+n.body,/FOREIGN_CSV|UNSCOPED|PRIVATE-UA|127\.0\.0\.1/);
  assert.deepEqual(read(),before);
});
test('five CSVs are tenant-scoped read-only, attachment-only, escaped and formula-neutralized',async t=>{
  const {get,read}=await setup(t); const before=read();
  const seen={};
  for(const id of ['calls','newsletter','kb-gaps','sent-texts','sent-emails']) {
    const x=await get('export/'+id);
    assert.equal(x.status,200);
    assert.match(x.headers['content-type'],/^text\/csv/);
    assert.equal(x.headers['content-disposition'],'attachment; filename="'+id+'.csv"');
    assert.doesNotMatch(x.body,/FOREIGN_CSV|UNSCOPED|UNEXPORTED|PRIVATE-UA/);
    seen[id]=x.body;
  }
  assert.match(seen.newsletter,/"' \u200b=HYPERLINK/);
  assert.match(seen['sent-emails'],/"' \u200b=HYPERLINK/);
  assert.match(seen['sent-emails'],/Line 1\nHe said ""hi"", there\./);
  assert.match(seen['sent-texts'],/"'\t@SUM/);
  assert.match(seen.calls,/ending 0100/);
  assert.doesNotMatch(seen.calls,/15555550100/);
  assert.match(seen['kb-gaps'],/How does the fixture work/);
  assert.deepEqual(read(),before);
});
test('Edge Testing uses native Fixture preflight and does not consume other sites runs, send or write',async t=>{
  const {get,read}=await setup(t); const before=read();
  const edge=JSON.parse((await get('edge-testing')).body);
  assert.equal(edge.total,2); assert.equal(edge.saved_runs,0);
  assert.equal(edge.items.find(x=>x.id==='fixture.1').status,'saved');
  assert.equal(edge.items.find(x=>x.id==='fixture.2').status,'invalid_fixture');
  assert.equal(edge.capabilities.fixture_check,true);
  assert.equal(edge.capabilities.model_grade,false);
  assert.equal((await get('edge-testing/check/other.1')).status,404);
  assert.equal(JSON.parse((await get('edge-testing/check/fixture.1')).body).valid,true);
  assert.ok(JSON.parse((await get('edge-testing/check/fixture.2')).body).reasons.includes('sender_is_not_a_test_address'));
  assert.deepEqual(read(),before);
});
test('new native stores remain genuinely empty on read', async t=>{
  const {get,read}=await setup(t,{records:false});
  assert.equal(JSON.parse((await get('edge-testing')).body).total,0);
  assert.equal(JSON.parse((await get('newsletter')).body).total,0);
  assert.equal((await get('export/calls')).body.split('\r\n').length,2);
  assert.deepEqual(read(),[]);
});

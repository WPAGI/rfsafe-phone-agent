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
const writeKey='face'.repeat(16);
const prefix='/internal/bdo-parity/v1/';
function line(file, entries) { fs.writeFileSync(file,entries.map(x=>JSON.stringify(x)).join('\n')+'\n'); }
async function setup(t,{enabled=true,records=true,local=false,edgeWrites=false,metadata=false,edgeModel}={}) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'bdo-owner-parity-'));
  const deps=buildDeps({mode:'demo',dataDir,tenantsDir:path.resolve(__dirname,'../deploy/bestdealon/tenants'),log:()=>{},
    env:{BDO_OPS_READ_ENABLED:enabled?'1':'0',BDO_OPS_READ_KEY:key, ...(local?{BDO_PARITY_LOCAL_WRITES_ENABLED:'1',BDO_PARITY_WRITE_KEY:writeKey}:{}),
      ...(edgeModel?{BDO_PARITY_EDGE_REPLAY_ENABLED:'1'}:{}), ...(edgeWrites?{BDO_PARITY_EDGE_WRITES_ENABLED:'1'}:{}), ...(metadata?{BDO_SUBSCRIBER_METADATA_ENABLED:'1'}:{})}});
  deps.bdoEdgeModel=edgeModel;
  const app=createApp(deps);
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
    edge.putRun({id:'fixture-baseline',site:'bestdealon.app',product_version:'1.0.0',run_number:1,status:'done'});
    edge.setResult('fixture-baseline','fixture.1',{reply:'Earlier test reply',disposition:'held'});
    edge.putRun({id:'foreign-run',site:'rfsafe.app',product_version:'1.0.0',run_number:1,status:'done'});
    edge.setResult('foreign-run','fixture.1',{reply:'FOREIGN_CSV'});
    edge.save();
  }
  const server=http.createServer(app.handler);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>{server.close(()=>{fs.rmSync(dataDir,{recursive:true,force:true});r();});}));
  const get=(name,{auth=key,method='GET',headers={},body}={})=>new Promise((resolve,reject)=>{
    const q=http.request({host:'127.0.0.1',port:server.address().port,path:prefix+name,method,headers:{
      ...(auth?{authorization:'Bearer '+auth}:{}),...(body?{'content-type':'application/json'}:{}),...headers
    }},res=>{let body='';res.setEncoding('utf8');res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body}));});
    q.on('error',reject);q.end(body?JSON.stringify(body):undefined);
  });
  const read=()=>files.map(f=>path.join(dataDir,f)).filter(f=>fs.existsSync(f)).map(f=>fs.readFileSync(f,'utf8'));
  return {get,read,dataDir};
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
  assert.equal(edge.total,2); assert.equal(edge.saved_runs,1);
  assert.equal(edge.items.find(x=>x.id==='fixture.1').status,'has_saved_result');
  assert.equal(edge.items.find(x=>x.id==='fixture.2').status,'invalid_fixture');
  assert.equal(edge.capabilities.fixture_check,true);
  assert.equal(edge.capabilities.model_grade,false);
  assert.equal((await get('edge-testing/check/other.1')).status,404);
  const checked=JSON.parse((await get('edge-testing/check/fixture.1')).body);
  assert.equal(checked.valid,true);
  assert.deepEqual(checked.baselines.map(r=>r.id),['fixture-baseline']);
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

test('separate owner capability opts an existing subscriber out without enrollment or cross-tenant changes',async t=>{
  const {get,read,dataDir}=await setup(t,{local:true}); const post=(p,b,auth=writeKey)=>get(p,{body:b,auth,method:'POST'});
  const sub=JSON.parse((await get('subscribers')).body);
  assert.equal(sub.capabilities.opt_out,true);
  const id=sub.items[0].id;
  assert.match(id,/^[a-f0-9]{64}$/);
  assert.equal((await post('subscribers/opt-out',{id,channel:'email',confirm:'OPT_OUT'},key)).status,401);
  assert.equal((await post('subscribers/opt-out',{id,channel:'email',confirm:'OPT_OUT',enroll:true})).status,400);
  assert.equal((await post('subscribers/opt-out',{id:'b'.repeat(64),channel:'email',confirm:'OPT_OUT'})).status,404);
  const before=read();
  assert.equal((await post('subscribers/opt-out',{id,channel:'email',confirm:'OPT_OUT'})).status,200);
  assert.equal((await post('subscribers/opt-out',{id,channel:'email',confirm:'OPT_OUT'})).status,404);
  const after=read(); assert.notEqual(before[0],after[0]); assert.deepEqual(before.slice(1),after.slice(1));
  const latest=JSON.parse((await get('subscribers')).body).items[0];
  assert.equal(latest.email_optin,'unsubscribed');
  assert.equal(latest.sms_optin,'subscribed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir,'subscriber-audit.jsonl'),'utf8')).action,'unsubscribe_email');
});
test('newsletter creates, edits by revision, and archives private local drafts without touching consent or transport',async t=>{
  const {get,read}=await setup(t,{local:true}); const before=read();
  const post=(p,b)=>get(p,{body:b,auth:writeKey,method:'POST'});
  assert.equal(JSON.parse((await get('newsletter/drafts')).body).total,0);
  const created=JSON.parse((await post('newsletter/drafts',{title:'Owner fixture',body:'Draft body',confirm:'SAVE_DRAFT'})).body).draft;
  assert.equal(created.revision,1);
  const p='newsletter/drafts/'+created.id;
  const edited=JSON.parse((await post(p,{title:'New title',body:'Editing only',revision:1,confirm:'SAVE_DRAFT'})).body).draft;
  assert.equal(edited.revision,2);
  assert.equal((await post(p+'/archive',{revision:1,confirm:'ARCHIVE_DRAFT'})).status,409);
  assert.equal((await post(p+'/archive',{revision:2,confirm:'ARCHIVE_DRAFT'})).status,200);
  assert.equal(JSON.parse((await get('newsletter/drafts')).body).items[0].status,'archived');
  assert.equal((await post(p+'/send',{confirm:'SEND'})).status,404);
  assert.deepEqual(read(),before);
});
test('native Edge replays one case and baseline grade through an injected no-network transport only',async t=>{
  const {normalize,safetyRules}=require('../vendor/sitemail/src/botpkg');
  const defs=Object.fromEntries(['sorter','replier','checker'].map(kind=>[kind,{custom:normalize({
    id:kind,kind,name:kind,title:kind,description:'Fixture only BDO instructions',version:'1.0.0',prompt:'BDO-FIXTURE-'+kind,
    skills:[{name:'fixture-skill',title:'Fixture skill',description:'One private QA fixture',body:'Evaluate the test only.'}],rules:safetyRules(),tools:['kb'],limits:{model:'grok-4.7',max_tokens:800},
    schedule:{every_minutes:30,wake_on_mail:true},
  })}]));
  const seen=[];
  const model={tenant,model:'grok-4.7',definitions:id=>{assert.equal(id,tenant);return defs;},fetch:async(url,options)=>{
    assert.equal(new URL(url).hostname,'api.x.ai');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.authorization,undefined);
    if(!options.body) { seen.push('models'); return Response.json({models:[]}); }
    const sys=JSON.parse(options.body).messages[0].content;
    const which=['sorter','replier','checker'].find(kind=>sys.includes('BDO-FIXTURE-'+kind)) || 'grade';
    seen.push(which);
    const answers={sorter:{folder:'inbox'},replier:{needs_reply:true,body:'Here is the answer supplied by the fixture.',kb_gaps:[]},
      checker:{verdict:'fail',answers_main_question:false,notes:'Keep this one held.',unanswered:['the question']},
      grade:{grade:'same',reason:'Both held.'}};
    return Response.json({choices:[{message:{content:JSON.stringify(answers[which])}}],usage:{prompt_tokens:20,completion_tokens:10}});
  }};
  const {get,read}=await setup(t,{local:true,edgeWrites:true,edgeModel:model});
  const before=read();
  const post=b=>get('edge-testing/replay',{body:b,auth:writeKey,method:'POST'});
  assert.equal((await post({id:'fixture.1',baseline_run:'foreign-run',confirm:'DRY_RUN'})).status,404);
  assert.equal(seen.length,0);
  const x=await post({id:'fixture.1',baseline_run:'fixture-baseline',confirm:'DRY_RUN'});
  assert.equal(x.status,200,x.body);
  const r=JSON.parse(x.body);
  assert.equal(r.delivery,'none');
  assert.equal(r.result.would_send_count,0);
  assert.equal(r.grade.verdict,'same');
  assert.ok(['sorter','replier','checker','grade'].every(step=>seen.includes(step)),JSON.stringify({seen,r}));
  assert.deepEqual(read(),before);
  const checked=JSON.parse((await get('edge-testing/check/fixture.1')).body);
  assert.equal((await post({id:'fixture.1',baseline_run:'fixture-baseline',confirm:'DRY_RUN',persist:true,fixture_revision:checked.revision})).status,409);
  const create=(baseline_run)=>post({id:'fixture.1',baseline_run,confirm:'DRY_RUN',persist:true,fixture_revision:checked.revision});
  const first=JSON.parse((await create()).body).saved;
  const second=JSON.parse((await create(first.id)).body).saved;
  assert.equal(first.fixture_revision,checked.revision);
  assert.notEqual(first.id,second.id);
  let history=JSON.parse((await get('edge-testing/history/fixture.1')).body);
  const compared=history.items.find(x=>x.id===second.id);
  assert.equal(compared.grade.verdict,'same');
  assert.ok(history.items.every(x=>x.id!=='foreign-run'));
  const review={id:'fixture.1',run_id:second.id,result_hash:second.result_hash,verdict:'pass',
    note:'Reviewed the fixed synthetic scenario.',confirm:'MARK_REVIEWED'};
  const reviewPost=b=>get('edge-testing/fixtures/review',{body:b,auth:writeKey,method:'POST'});
  assert.equal((await reviewPost({...review,result_hash:'a'.repeat(16)})).status,409);
  assert.equal((await reviewPost(review)).status,200);
  assert.equal((await reviewPost(review)).status,409);
  history=JSON.parse((await get('edge-testing/history/fixture.1')).body);
  assert.equal(history.items.find(x=>x.id===second.id).review.verdict,'pass');
  assert.deepEqual(read().slice(0,-1),before.slice(0,-1));

});

test('Edge fixture lifecycle requires explicit synthetic ownership and binds optimistic revisions',async t=>{
  const off=await setup(t,{local:true});
  const fresh={subject:'Private synthetic fixture',question:'Can I find a directory?',expected:'Provide a grounded answer.',synthetic:true,confirm:'SAVE_FIXTURE'};
  const create=(get,extra={})=>get('edge-testing/fixtures/create',{method:'POST',body:{...fresh,...extra},auth:writeKey});
  assert.equal((await create(off.get)).status,404);
  const {get,read}=await setup(t,{local:true,edgeWrites:true});
  const before=read();
  assert.equal((await create(get,{synthetic:false})).status,400);
  assert.equal((await create(get,{site:'rfsafe.app'})).status,400);
  const created=JSON.parse((await create(get)).body).fixture;
  const post=(sub,body)=>get('edge-testing/fixtures/'+sub,{method:'POST',body,auth:writeKey});
  const edit={id:created.id,revision:created.revision,subject:'New title',question:fresh.question,expected:fresh.expected,
    synthetic:true,confirm:'UPDATE_FIXTURE'};
  const updated=JSON.parse((await post('update',edit)).body).fixture;
  assert.notEqual(updated.revision,created.revision);
  assert.equal((await post('update',edit)).status,409);
  const restored=JSON.parse((await post('update',{...edit,revision:updated.revision,subject:fresh.subject})).body).fixture;
  assert.notEqual(restored.revision,created.revision);
  assert.equal((await post('archive',{id:'other.1',revision:restored.revision,confirm:'ARCHIVE_FIXTURE'})).status,404);
  const archive={id:restored.id,revision:restored.revision,confirm:'ARCHIVE_FIXTURE'};
  assert.equal((await post('archive',archive)).status,200);
  assert.equal((await get('edge-testing/check/'+created.id)).status,404);
  const h=JSON.parse((await get('edge-testing/history/'+created.id)).body);
  assert.equal(h.fixture.archived,true);
  assert.deepEqual(h.items,[]);
  assert.deepEqual(read().slice(0,-1),before.slice(0,-1));
});

test('subscriber display-name is off by default even if existing opt-out is available',async t=>{
  const {get}=await setup(t,{local:true});
  const r=JSON.parse((await get('subscribers')).body);
  assert.equal(r.capabilities.opt_out,true);
  assert.equal(r.capabilities.edit_display_name,false);
  assert.equal(r.items[0].metadata_revision,undefined);
  assert.equal((await get('subscribers/display-name',{auth:writeKey,method:'POST',body:{}})).status,404);
});

test('subscriber metadata edit needs write auth, exact owner confirmation and a fresh revision; original archives never change',async t=>{
  const {get,read,dataDir}=await setup(t,{local:true,metadata:true});
  const original=read();
  const row=JSON.parse((await get('subscribers')).body).items[0];
  assert.match(row.metadata_revision,/^[a-f0-9]{64}$/);
  const values={id:row.id,revision:row.metadata_revision,name:'Smith O’Neil',confirm:'EDIT_DISPLAY_NAME'};
  const post=(body,auth=writeKey,headers={})=>get('subscribers/display-name',{auth,method:'POST',body,headers});
  assert.equal((await post(values,key)).status,401);
  assert.equal((await post({...values,phone:'+15555550199'})).status,400);
  assert.equal((await post({...values,email:'new@example.test'})).status,400);
  assert.equal((await post({...values,consent:true})).status,400);
  assert.equal((await post({...values,confirm:'WRONG'})).status,400);
  assert.equal((await post(values,writeKey,{origin:'https://bestdealon.app'})).status,404);
  assert.equal((await post({...values,id:'a'.repeat(64)})).status,404);
  const first=JSON.parse((await post(values)).body);
  assert.equal(first.status,'saved');
  assert.equal(first.display_name,'Smith O’Neil');
  assert.notEqual(first.revision,row.metadata_revision);
  assert.equal((await post(values)).status,409);
  const second=JSON.parse((await post({...values,revision:first.revision})).body);
  assert.equal(second.status,'unchanged');
  const after=JSON.parse((await get('subscribers')).body).items[0];
  assert.deepEqual(after,{...row,display_name:'Smith O’Neil',metadata_revision:first.revision});
  assert.deepEqual(read(),original);
  const ledger=fs.readFileSync(path.join(dataDir,'bdo-admin-local-v1','subscriber-names.jsonl'),'utf8');
  assert.equal(ledger.trim().split('\n').length,1);
  assert.doesNotMatch(ledger,/fixture-user@example.test|15555550100|PRIVATE-UA/);
});

test('subscriber display name confirmation is invalidated when consent changes; STOP stays honored',async t=>{
  const {get,read}=await setup(t,{local:true,metadata:true});
  const row=JSON.parse((await get('subscribers')).body).items[0];
  const post=(route,body)=>get('subscribers/'+route,{auth:writeKey,method:'POST',body});
  assert.equal((await post('opt-out',{id:row.id,channel:'sms',confirm:'OPT_OUT'})).status,200);
  const archive=read();
  assert.equal((await post('display-name',{id:row.id,revision:row.metadata_revision,name:'Stale',confirm:'EDIT_DISPLAY_NAME'})).status,404);
  const changed=JSON.parse((await get('subscribers')).body).items[0];
  assert.equal(changed.sms_optin,'unsubscribed');
  assert.notEqual(changed.metadata_revision,row.metadata_revision);
  assert.equal((await post('display-name',{id:changed.id,revision:changed.metadata_revision,name:'Updated',confirm:'EDIT_DISPLAY_NAME'})).status,200);
  assert.deepEqual(read(),archive);
});

test('Edge and subscriber opt-in gates remain independent when both local modules are enabled', async t=>{
  const {get,read}=await setup(t,{local:true,edgeWrites:true,metadata:true});
  const original=read();
  const entries=JSON.parse((await get('subscribers')).body);
  assert.equal(entries.capabilities.edit_display_name,true);
  assert.match(entries.items[0].metadata_revision,/^[a-f0-9]{64}$/);
  const created=await get('edge-testing/fixtures/create',{method:'POST',auth:writeKey,body:{
    subject:'Scope fixture',question:'What can the agent answer?',expected:'Only verified facts.',synthetic:true,confirm:'SAVE_FIXTURE'
  }});
  assert.equal(created.status,200);
  assert.deepEqual(read().slice(0,-1),original.slice(0,-1));
  assert.equal((await get('edge-testing/replay',{method:'POST',auth:writeKey,body:{}})).status,404);
});

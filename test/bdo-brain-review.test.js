'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Readable}=require('node:stream');
const {newKey}=require('../vendor/sitemail/src/mailbox/crypto');
const {mountBestDealOnPrivate}=require('../vendor/sitemail/bestdealon-private');
const read='a1'.repeat(32), write='c3'.repeat(32);
const long=s=>s+' This private answer records the fixture facts only. '.repeat(3);
function mount(t,{enabled=true,wrong=false}={}) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'bdo-brain-review-'));
  const source={slug:'fixture',title:'Source title',text:long('Host original answer.'),enabled:true};
  const port=mountBestDealOnPrivate({dataDir,tenant:{id:'bestdealon'},env:{
    BDO_SITEMAIL_PRIVATE_ENABLED:'1', BDO_SITEMAIL_OWNER_TOKEN:read, BDO_SITEMAIL_MAILBOX_ENC_KEY:newKey(),
    BDO_SITEMAIL_INBOX_ID:'fixture-inbox', BDO_SITEMAIL_INBOX_ADDRESS:'fixture@bestdealon.app',
    BDO_SITEMAIL_RESEND_READ_KEY:'no-network-fixture', BDO_SITEMAIL_BRAIN_REVIEW_WRITES_ENABLED:enabled?'1':'0',
    BDO_SITEMAIL_BRAIN_REVIEW_WRITE_TOKEN:write,
  },bestDealOnCatalog:()=>({tenant:wrong?'rfsafe':'bestdealon',entries:[source]}),
  fetchImpl:()=>{throw new Error('anything external is forbidden');}});
  t.after(()=>{port.close();fs.rmSync(dataDir,{recursive:true,force:true});});
  async function call(s,{body,token=body?write:read,origin}={}) {
    const req=Object.assign(Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]),{
      method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json',...(origin?{origin}:{})},
      url:'/internal/bdo/sitemail/brain-box/'+s,
    });
    const o={}; const res={setHeader(){},writeHead(status,headers){o.status=status;o.headers=headers;this.headersSent=true;},end(v){o.payload=JSON.parse(v);}};
    assert.equal(await port.route(req,res),true);
    return o;
  }
  return {call,source};
}
const draft=(text=long('Proposed answer updated'))=>({slug:'fixture',title:'Proposed title',text,reason:'New wording for review',confirm:'CREATE_PROPOSAL'});
const act=(call,p,s,body)=>call('proposal/'+p.id+'/'+s,{body:{rev:p.rev,reason:'Owner recorded check',...body}});
const pass=(call,p,check)=>act(call,p,'review',{confirm:'RECORD_REVIEW',check,pass:true});
test('default off, separate auth gates, and wrong tenant source fails closed',async t=>{
  const off=mount(t,{enabled:false});
  assert.equal((await off.call('review-controls')).payload.review_writes,false);
  assert.equal((await off.call('proposals',{body:draft()})).status,404);
  const on=mount(t);
  assert.equal((await on.call('proposals',{body:draft(),token:read})).status,401);
  assert.equal((await on.call('activity',{token:write})).status,401);
  assert.equal((await on.call('proposals',{body:draft(),origin:'https://bestdealon.app'})).status,403);
  assert.equal((await on.call('proposals',{body:{...draft(),is_public:true}})).status,400);
  const wrong=mount(t,{wrong:true});
  assert.notEqual((await wrong.call('proposals',{body:draft()})).status,201);
});
test('native two-current-revision reviews, private apply, native audit and private version revert',async t=>{
  const {call,source}=mount(t);
  const before={...source};
  let result=await call('proposals',{body:draft()});
  assert.equal(result.status,201,JSON.stringify(result.payload));
  let p=result.payload.proposal;
  assert.equal(p.status,'in_review');
  assert.equal((await act(call,p,'apply-private',{confirm:'APPLY_PRIVATE'})).status,409);
  assert.equal((await pass(call,p,'improvement')).status,200);
  assert.equal((await pass(call,p,'improvement')).status,409);
  let updated=await act(call,p,'update',{confirm:'UPDATE_PROPOSAL',title:'Updated title',text:long('Revised answer.')});
  const stale=p; p=updated.payload.proposal;
  assert.equal(p.rev,2);
  assert.equal(p.reviews.improvement,null);
  assert.equal((await pass(call,stale,'accuracy')).status,409);
  assert.equal((await pass(call,p,'improvement')).status,200);
  const ready=await pass(call,p,'accuracy');
  assert.equal(ready.payload.proposal.status,'ready');
  result=await act(call,p,'apply-private',{confirm:'APPLY_PRIVATE'});
  assert.equal(result.status,200,JSON.stringify(result.payload));
  assert.equal(result.payload.knowledge_scope,'private_overlay_only');
  assert.equal(result.payload.live_published,false);
  assert.equal(result.payload.entry.title,'Updated title');
  assert.deepEqual(source,before);
  const entry=(await call('entry/fixture')).payload;
  assert.equal(entry.live.title,'Updated title');
  assert.ok(entry.versions.length>=2);
  const version=entry.versions.find(v=>v.title==='Source title').v;
  const current_version=Math.max(...entry.versions.map(v=>v.v));
  const revert={version,current_version,reason:'Revert private changes',confirm:'REVERT_PRIVATE'};
  assert.equal((await call('entry/fixture/revert-private',{body:{...revert,current_version:0}})).status,409);
  assert.equal((await call('entry/fixture/revert-private',{body:revert})).payload.entry.title,'Source title');
  assert.match(JSON.stringify((await call('activity')).payload),/review_improvement.*|review_accuracy/);
  assert.match(JSON.stringify((await call('activity')).payload),/revert/);
  assert.deepEqual(source,before);
});
test('a failed review rejects, and changed base prevents private apply',async t=>{
  const {call,source}=mount(t);
  const a=(await call('proposals',{body:draft()})).payload.proposal;
  assert.equal((await act(call,a,'review',{confirm:'RECORD_REVIEW',check:'accuracy',pass:false})).payload.proposal.status,'rejected');
  assert.equal((await act(call,a,'apply-private',{confirm:'APPLY_PRIVATE'})).status,409);
  const b=(await call('proposals',{body:draft(long('Independent proposal.'))})).payload.proposal;
  await pass(call,b,'accuracy'); await pass(call,b,'improvement');
  source.title='Fresh host title';
  assert.equal((await act(call,b,'apply-private',{confirm:'APPLY_PRIVATE'})).payload.error,'base_changed');
  assert.equal((await act(call,b,'reject',{confirm:'REJECT_PROPOSAL'})).payload.proposal.status,'rejected');
  assert.equal((await act(call,b,'publish',{confirm:'PUBLISH'})).status,401);
  assert.equal((await call('entry/fixture')).payload.live.title,'Fresh host title');
});

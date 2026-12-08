'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { newKey, Sealer } = require('../vendor/sitemail/src/mailbox/crypto');
const { MailboxStore } = require('../vendor/sitemail/src/mailbox/store');
const { mountBestDealOnPrivate } = require('../vendor/sitemail/bestdealon-private');
const token = 'abcd'.repeat(16);
const reviewToken='dcba'.repeat(16);
const inbox = 'bestdealon-test-id';
const thread = 'thread-test-id';
const email = 'email-test-id';
const id = `i.${inbox}.${thread}.${email}`;
const address = 'fixture@bestdealon.app';
const incoming = { id: email, direction:'inbound', from: 'person@example.test', to:[address], subject:'Visible test', text:'Private message', created_at:'2026-12-08T01:00:00Z' };

async function setup(t, { writes = true, providerAddress = address, catalogTenant = 'bestdealon', seed, review = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdo-private-review-'));
  const calls = [];
  const source = { tenant:catalogTenant, entries:[{slug:'existing',title:'Existing Best Deal On article',text:'Visible in current Best Deal On catalog.',topic:'General'}] };
  const enc = newKey();
  const seeded = seed?.(new MailboxStore({
    file:path.join(dataDir,'bdo-sitemail-private-v1','mailbox.json'), sealer:new Sealer(enc),
  }));
  const port = mountBestDealOnPrivate({
    dataDir, tenant: { id: 'bestdealon' },
    env: {
      BDO_SITEMAIL_PRIVATE_ENABLED:'1', BDO_SITEMAIL_PRIVATE_WRITES_ENABLED:writes?'1':'0',
      ...(review?{BDO_SITEMAIL_AGENT_REVIEW_WRITES_ENABLED:'1',BDO_SITEMAIL_REVIEW_WRITE_TOKEN:reviewToken}:{}),
      BDO_SITEMAIL_OWNER_TOKEN:token, BDO_SITEMAIL_MAILBOX_ENC_KEY:enc,
      BDO_SITEMAIL_RESEND_READ_KEY:'fixture-read-only', BDO_SITEMAIL_INBOX_ID:inbox, BDO_SITEMAIL_INBOX_ADDRESS:address,
    },
    bestDealOnCatalog: (id) => { assert.equal(id,'bestdealon'); return source; },
    fetchImpl: async (url, opts) => {
      assert.equal(opts.method, 'GET'); assert.equal(opts.redirect, 'error');
      const u = new URL(url); assert.equal(u.origin,'https://api.resend.com');
      const p = u.pathname; calls.push(p);
      const root = '/inboxes/' + inbox;
      if (p === root) return Response.json({ id:inbox,email_address:providerAddress });
      if (p === root+'/threads') return Response.json({ data:[{id:thread}] });
      if (p === root+'/threads/'+thread+'/emails') return Response.json({data:[incoming,
        {...incoming,id:'foreign-test-id',to:['owner@rfsafe.app'],subject:'Wrong tenant'},
        {...incoming,id:'wrong-address-id',to:['other@bestdealon.app'],subject:'Wrong BDO recipient'},
        {...incoming,id:'outbound-test-id',direction:'outbound',subject:'Not inbound'}]});
      if (p === root+'/threads/'+thread+'/emails/'+email) return Response.json(incoming);
      throw new Error('unexpected provider request');
    },
  });
  const server = http.createServer(async(req,res) => {
    if (!(await port.route(req,res))) { res.writeHead(404); res.end(JSON.stringify({error:'not_mounted'})); }
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(async() => { port.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); fs.rmSync(dataDir,{recursive:true,force:true}); });
  async function route(p, { auth = token, headers = {}, body, method } = {}) {
    return new Promise((resolve,reject) => {
      const q = http.request('http://127.0.0.1:'+server.address().port+'/internal/bdo/sitemail'+p, {
        method: method || (body === undefined ? 'GET':'POST'),
        headers: { ...(auth ? {authorization:'Bearer '+auth}:{}), ...headers, ...(body === undefined ? {} : {'content-type':'application/json'}) },
      }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', c => data += c);
        res.on('end', () => { try { resolve({ status:res.statusCode,cache:res.headers['cache-control'],payload:JSON.parse(data) }); } catch(e) { reject(e); } });
      });
      q.on('error',reject);
      q.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  return { calls,route,dataDir,source,seeded };
}
test('disabled by default; a different tenant cannot mount',async()=>{
  const off=mountBestDealOnPrivate({env:{}});
  assert.equal(off.enabled,false);
  assert.equal(await off.route(),false);
  assert.throws(()=>mountBestDealOnPrivate({env:{BDO_SITEMAIL_PRIVATE_ENABLED:'1'},tenant:{id:'rfsafe'}}),/bdo_sitemail_config/);
});
test('server auth, scoped Resend reads, protected local mailbox and no send', async t => {
  const {route,calls,dataDir}=await setup(t);
  assert.equal((await route('/mailbox/folder',{auth:''})).status,401);
  assert.equal((await route('/mailbox/folder',{headers:{origin:'https://bestdealon.app'}})).status,403);
  assert.equal((await route('/mailbox/message/r.foreign-test-id')).status,404);
  assert.equal((await route('/mailbox/message/i.other-inbox-id.thread-test-id.email-test-id')).status,404);
  assert.equal(calls.length,0);
  const list=await route('/mailbox/folder');
  assert.equal(list.status,200);
  assert.match(list.cache,/no-store/);
  assert.deepEqual(list.payload.items.map(m=>m.subject),['Visible test']);
  const open=await route('/mailbox/message/'+id);
  assert.equal(open.payload.text,'Private message');
  assert.equal(open.payload.read,true);
  assert.equal((await route('/mailbox/drafts/new',{ body:{reply_to_id:id,to:'not-allowed@example.test'}})).status,400);
  const created=await route('/mailbox/drafts/new',{ body:{ reply_to_id:id,body:'Draft only' } });
  assert.equal(created.status,201);
  assert.equal(created.payload.draft.to,'person@example.test');
  const d=created.payload.draft.id;
  assert.equal((await route('/mailbox/drafts/'+d+'/send',{body:{confirm:'SEND'}})).status,404);
  assert.equal((await route('/mailbox/drafts/'+d+'/save',{body:{body:'Revised only'}})).status,200);
  assert.equal((await route('/mailbox/move',{body:{id,folder:'archive'}})).status,200);
  assert.equal((await route('/mailbox/folder?f=archive')).payload.items[0].id,id);
  assert.equal((await route('/mailbox/drafts/'+d+'/discard',{body:{}})).status,200);
  const disk=fs.readFileSync(path.join(dataDir,'bdo-sitemail-private-v1','mailbox.json'),'utf8');
  assert.doesNotMatch(disk,/Private message|Revised only|person@example.test/);
  assert.ok(calls.every(p=>p.startsWith('/inboxes/'+inbox)));
});
test('rejects provider address mismatch and leaves writes off by default',async t=>{
  const {route,calls}=await setup(t,{providerAddress:'support@rfsafe.app',writes:false});
  assert.notEqual((await route('/mailbox/folder')).status,200);
  assert.equal((await route('/mailbox/drafts/new',{body:{reply_to_id:id}})).status,403);
  assert.deepEqual(calls,['/inboxes/'+inbox]);
});
test('Brain Box browses supplied BDO source and applies versioned edits only to private overlay',async t=>{
  const {route,calls,source}=await setup(t);
  assert.equal((await route('/brain-box/state')).payload.tenant,'bestdealon');
  assert.match(JSON.stringify((await route('/brain-box/entries')).payload),/Existing Best Deal On article/);
  assert.equal((await route('/brain-box/entry/existing')).payload.live.title,'Existing Best Deal On article');
  const text='A long enough review entry. '+ 'This is an offline test that must not edit live answers. '.repeat(4);
  const edited=await route('/brain-box/entry/existing/edit',{body:{title:'Private edited title',text}});
  assert.equal(edited.status,200,JSON.stringify(edited.payload));
  assert.equal(source.entries[0].title,'Existing Best Deal On article');
  const detail=await route('/brain-box/entry/existing');
  assert.equal(detail.payload.live.text,text.trim());
  assert.ok(detail.payload.versions.length);
  assert.equal((await route('/brain-box/runner',{body:{action:'start'}})).status,404);
  assert.equal((await route('/brain-box/keys/new',{body:{name:'forbidden'}})).status,404);
  assert.equal(calls.length,0);
});
test('Brain Box refuses data returned under a different tenant',async t=>{
  const {route}=await setup(t,{catalogTenant:'rfsafe'});
  const result=await route('/brain-box/entry/existing');
  assert.notEqual(result.status,200);
  assert.doesNotMatch(JSON.stringify(result.payload),/Existing Best Deal On article/);
});

test('agent Inbox reports true empty with no provider, access denied without owner auth, and no writes', async t=>{
  const {route,calls}=await setup(t);
  assert.equal((await route('/agent-inbox/queue',{auth:''})).status,401);
  assert.equal((await route('/agent-inbox/queue',{headers:{origin:'https://bestdealon.app'}})).status,403);
  const result=await route('/agent-inbox/queue');
  assert.equal(result.status,200);
  assert.deepEqual(result.payload,{items:[],total:0,capabilities:{automatic_review:false,send:false,local_review:false}});
  assert.match(result.cache,/no-store/);
  assert.equal((await route('/agent-inbox/queue',{body:{run:true}})).status,404);
  assert.equal(calls.length,0);
});
test('native agent holds/checker notes and owner drafts are listed without leaking contact metadata or other drafts',async t=>{
  const {route,calls,seeded}=await setup(t,{ seed(store) {
    const make=(fields={})=>store.createDraft({author:'bot:checker-fixture', reply_to_id:id,
      to:'private-recipient@example.test',subject:'Review subject',body:'Review only body', ...fields});
    const good=make();
    store.updateDraft(good.id,{notes:[{draft:good.id,bot:'checker-fixture',verdict:'fail',notes:'Suggest checking the evidence.', at:'2026-12-08T00:00:00Z',lookup_facts:['Private tool details']}]},'held');
    const second=make({author:'owner',subject:'Owner draft without checker'}),
      foreign=make({reply_to_id:'i.other-inbox-id.thread-test-id.email-test-id',subject:'Other site'}),
      sent=make({subject:'Already sent'});
    store.updateDraft(sent.id,{},'sent');
    const trashed=make({reply_to_id:`i.${inbox}.${thread}.trashed-test-id`,subject:'Trashed parent'});
    store.move(trashed.reply_to_id,'trash',{who:'owner'});
    store.db.bots={ installed:{},runs:[],usage:[],events:[],done:{},notes:{[id]:[
      {draft:second.id,bot:'secondary-checker',verdict:'pass',notes:'Native checker fallback.'},
      {draft:'d_crosscheck',bot:'bad',verdict:'pass',notes:'Wrong draft note.'},
    ]}};
    store.save();
    return {good,second,foreign,sent,trashed};
  }});
  const list=(await route('/agent-inbox/queue')).payload;
  assert.equal(list.total,2);
  assert.deepEqual(new Set(list.items.map(x=>x.id)),new Set([seeded.good.id,seeded.second.id]));
  assert.doesNotMatch(JSON.stringify(list),/private-recipient|Review only body|Other site|Trashed parent|sent/);
  const row=(await route('/agent-inbox/draft/'+seeded.good.id)).payload;
  assert.equal(row.draft.status,'held');
  assert.equal(row.draft.body,'Review only body');
  assert.deepEqual(row.reviews,[{at:'2026-12-08T00:00:00Z',decision:'fail',note:'Suggest checking the evidence.',agent:'checker-fixture'}]);
  assert.doesNotMatch(JSON.stringify(row),/private-recipient|tool details|Wrong draft note/);
  const second=(await route('/agent-inbox/draft/'+seeded.second.id)).payload;
  assert.deepEqual(second.reviews,[{at:null,decision:'pass',note:'Native checker fallback.',agent:'secondary-checker'}]);
  for (const d of [seeded.foreign,seeded.sent,seeded.trashed]) {
    assert.equal((await route('/agent-inbox/draft/'+d.id)).status,404);
  }
  assert.equal(calls.length,0);
});

test('a real owner-created draft appears in both workspaces until discarded, with no invented review',async t=>{
  const {route}=await setup(t);
  const created=await route('/mailbox/drafts/new',{body:{reply_to_id:id,body:'Owner draft'}});
  const d=created.payload.draft.id;
  assert.equal((await route('/mailbox/folder?f=drafts')).payload.items[0].id,d);
  assert.equal((await route('/agent-inbox/queue')).payload.items[0].id,d);
  assert.deepEqual((await route('/agent-inbox/draft/'+d)).payload.reviews,[]);
  await route('/mailbox/drafts/'+d+'/discard',{body:{}});
  assert.equal((await route('/agent-inbox/queue')).payload.total,0);
});

test('agent review write token, explicit state transitions and owner approval never trigger a provider', async t=>{
  const {route,calls,seeded}=await setup(t,{writes:false,review:true,seed(store){
    const d=store.createDraft({author:'owner',reply_to_id:id,to:'review-only@example.test',subject:'Review this',body:'Content to review'});
    const bad=store.createDraft({author:'owner',reply_to_id:'i.other-inbox-id.thread-test-id.email-test-id',to:'outside@example.test',subject:'Do not expose',body:'Other inbox'});
    return {d,bad};
  }});
  const p='/agent-inbox/draft/'+seeded.d.id;
  const act=(action,revision,extra={},auth=reviewToken)=>route(p+'/'+action,{auth,body:{revision,confirm:action.toUpperCase(),...extra}});
  let data=(await route(p)).payload;
  assert.equal(data.capabilities.local_review,true);
  assert.equal((await route(p,{auth:reviewToken})).status,401);
  assert.equal((await act('hold',data.draft.revision,{},token)).status,401);
  assert.equal((await act('approve',data.draft.revision)).status,409);
  assert.equal((await act('review',data.draft.revision,{decision:'pass',confirm:'WRONG'})).status,400);
  assert.equal((await route('/agent-inbox/draft/'+seeded.bad.id+'/review',{auth:reviewToken,body:{revision:data.draft.revision,confirm:'REVIEW',decision:'pass'}})).status,404);
  const original=data.draft.revision;
  data=(await act('review',original,{decision:'fail',note:'Internal reason only'})).payload;
  assert.equal(data.draft.status,'held');
  assert.equal(data.draft.review_state,'held');
  assert.equal((await act('requeue',original)).status,409);
  data=(await act('requeue',data.draft.revision)).payload;
  assert.equal(data.draft.review_state,'pending_review');
  data=(await act('review',data.draft.revision,{decision:'pass'})).payload;
  assert.equal(data.draft.review_state,'awaiting_owner');
  data=(await act('approve',data.draft.revision)).payload;
  assert.equal(data.draft.review_state,'approved');
  assert.equal(data.draft.status,'draft');
  assert.equal(data.delivery,'none');
  assert.deepEqual(data.decisions.map(x=>x.action),['review','requeue','review','approve']);
  assert.equal(data.decisions[0].source,'owner-recorded');
  assert.equal((await act('approve',data.draft.revision)).status,409);
  assert.equal((await route('/mailbox/drafts/'+seeded.d.id+'/send',{body:{confirm:'SEND'}})).status,404);
  assert.equal((await route('/agent-inbox/queue')).payload.items[0].review_state,'approved');
  assert.equal(calls.length,0);
});

test('review actions default off, and  A to B to A edits invalidate pass and approval', async t=>{
  const {route,calls,seeded,dataDir}=await setup(t,{review:true,seed(store){
    return store.createDraft({author:'owner',reply_to_id:id,to:'owner-review@example.test',subject:'Test subject',body:'Original'});
  }});
  const p='/agent-inbox/draft/'+seeded.id;
  const action=(action,revision,extra)=>route(p+'/'+action,{auth:reviewToken,body:{revision,confirm:action.toUpperCase(),...extra}});
  let d=(await route(p)).payload.draft;
  d=(await action('review',d.revision,{decision:'pass',note:'Encrypted owner note'})).payload.draft;
  const stale=d.revision;
  d=(await action('approve',d.revision)).payload.draft;
  assert.equal(d.review_state,'approved');
  const mp='/mailbox/drafts/'+seeded.id+'/save';
  assert.equal((await route(mp,{body:{body:'Changed'}})).status,200);
  assert.equal((await route(mp,{body:{body:'Original'}})).status,200);
  const x=(await route(p)).payload;
  assert.equal(x.draft.review_state,'pending_review');
  assert.deepEqual(x.versions.map(v=>v.body),['Changed','Original']);
  assert.equal(x.decisions.length,2);
  assert.notEqual(x.draft.revision,stale);
  assert.equal((await action('approve',stale)).status,409);
  assert.equal((await action('approve',x.draft.revision)).status,409);
  assert.equal(calls.length,0);
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir,'bdo-sitemail-private-v1','mailbox.json'),'utf8'),/Encrypted owner note|Original|owner-review@example/);
  const off = await setup(t);
  assert.equal((await off.route(p+'/approve',{auth:reviewToken,body:{revision:stale,confirm:'APPROVE'}})).status,404);
});

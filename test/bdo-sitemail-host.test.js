'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {buildDeps}=require('../src/runtime');
const {createApp}=require('../src/app');
const {newKey}=require('../vendor/sitemail/src/mailbox/crypto');

const token='a'.repeat(64);
const flag={
  BDO_SITEMAIL_PRIVATE_ENABLED:'1',
  BDO_SITEMAIL_MAILBOX_ENC_KEY:newKey(),
  BDO_SITEMAIL_OWNER_TOKEN:token,
  BDO_SITEMAIL_RESEND_READ_KEY:'fixture-only',
  BDO_SITEMAIL_INBOX_ID:'bdo-inbox-fixture',
  BDO_SITEMAIL_INBOX_ADDRESS:'fixture@bestdealon.app',
};
function fixture(t,{env={},shared=false,broken=false,expectedKey='fixture-only'}={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bdo-sitemail-host-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const tenantsDir=path.join(dir,'tenants');
  const dataDir=path.join(dir,'data');
  const bdoDir=path.join(dir,'bdo-docs');
  const otherDir=path.join(dir,'other-docs');
  for(const p of [tenantsDir,bdoDir,otherDir])fs.mkdirSync(p);
  const base=require('../demo/tenants/acme-bakery.json');
  const bdo={...base,id:'bestdealon',name:'Best Deal On',brand:{site:'bestdealon.app',team_name:'Best Deal On',email_from:'Best Deal On <fixture@bestdealon.app>'},numbers:['+15550102001'],kb:{dirs:['../bdo-docs']}};
  const other={...base,id:'other',numbers:['+15550102002'],kb:{dirs:[shared?'../bdo-docs':'../other-docs']}};
  fs.writeFileSync(path.join(tenantsDir,'bdo.json'),JSON.stringify(bdo));
  fs.writeFileSync(path.join(tenantsDir,'other.json'),JSON.stringify(other));
  fs.writeFileSync(path.join(bdoDir,'bdo-description.md'),'---\ntitle: Best Deal On real runtime fixture\n---\nDirectory businesses manage their own public profiles.');
  fs.writeFileSync(path.join(otherDir,'non-bdo.md'),'Other tenant private fixture.');
  fs.symlinkSync(path.join(otherDir,'non-bdo.md'),path.join(bdoDir,'linked-other.md'));
  const logs=[];
  const d=buildDeps({mode:'demo',env,tenantsDir,dataDir,log:e=>logs.push(e)});
  let fetches=0;
  if(!broken)d.bdoSiteMailFetch=async(url,opts)=>{
    fetches++;
    assert.equal(opts.method,'GET');
    assert.equal(opts.headers.authorization,'Bearer '+expectedKey);
    const p=new URL(url).pathname;
    const base='/inboxes/bdo-inbox-fixture';
    if(p===base)return Response.json({id:'bdo-inbox-fixture',email_address:'fixture@bestdealon.app'});
    if(p===base+'/threads')return Response.json({data:[]});
    throw new Error('bad test request');
  };
  return {d,logs,fetches:()=>fetches};
}
async function listen(t, app) {
  const server=http.createServer(app.handler);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>{app.closePrivateSiteMail();server.close(r);}));
  return (url,{auth=true,body}={})=>new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:server.address().port,path:url,method:body?'POST':'GET',headers:{
      ...(auth?{authorization:'Bearer '+token}:{}), ...(body?{'content-type':'application/json'}:{}),
    }},res=>{
      let b='';res.setEncoding('utf8');res.on('data',c=>b+=c);res.on('end',()=>resolve({status:res.statusCode,body:b}));
    });req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
  });
}
const api='/internal/bdo/sitemail';
test('actual app path stays default-off and broken optional config cannot take down health',async t=>{
  const f=fixture(t);
  const call=await listen(t,createApp(f.d));
  assert.equal((await call(api+'/brain-box/entries')).status,404);
  assert.equal((await call('/health')).status,200);
  const bad=fixture(t,{env:flag,broken:true});
  const callBad=await listen(t,createApp(bad.d));
  assert.equal((await callBad(api+'/brain-box/entries')).status,404);
  assert.equal((await callBad('/health')).status,200);
  assert.ok(bad.logs.includes('bdo_sitemail.disabled'));
  assert.equal(f.fetches()+bad.fetches(),0);
});
test('real app mounts typed routes onto runtime BDO corpus and the scoped inbox, with writes off',async t=>{
  const f=fixture(t,{env:flag});
  const call=await listen(t,createApp(f.d));
  assert.equal(f.fetches(),0);
  assert.equal((await call(api+'/brain-box/entries',{auth:false})).status,401);
  const result=await call(api+'/brain-box/entries');
  assert.equal(result.status,200,result.body);
  assert.match(result.body,/Best Deal On real runtime fixture/);
  assert.doesNotMatch(result.body,/other|Other tenant/i);
  const article=await call(api+'/brain-box/entry/bdo-description');
  assert.match(article.body,/Directory businesses manage their own public profiles/);
  assert.equal((await call(api+'/brain-box/entry/linked-other')).status,404);
  assert.equal((await call(api+'/brain-box/entry/bdo-description/edit',{body:{title:'no',text:'No.'}})).status,403);
  assert.equal((await call(api+'/mailbox/folder')).status,200);
  assert.equal(f.fetches(),2);
  assert.equal((await call(api+'/mailbox/drafts/test/send',{body:{confirm:'SEND'}})).status,404);
});
test('shared KB roots are rejected instead of showing another tenant corpus',async t=>{
  const f=fixture(t,{env:flag,shared:true});
  const call=await listen(t,createApp(f.d));
  const result=await call(api+'/brain-box/entries');
  assert.notEqual(result.status,200);
  assert.doesNotMatch(result.body,/Best Deal On real runtime fixture/);
  assert.equal(f.fetches(),0);
});

test('the shipped Best Deal On tenant uses the checked-in phone KB directory, browsable with writes off',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'bdo-shipped-catalog-'));
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  const tenantsDir=path.resolve(__dirname,'../deploy/bestdealon/tenants');
  const d=buildDeps({mode:'demo',env:flag,tenantsDir,dataDir,log:()=>{}});
  d.bdoSiteMailFetch=async()=>{ throw new Error('provider must not be called'); };
  const actual=d.tenants.get('bestdealon');
  assert.ok(d.kbFor(actual).docs.length);
  const catalog=d.bestDealOnCatalog('bestdealon');
  assert.equal(catalog.tenant,'bestdealon');
  assert.ok(catalog.entries.some(x=>x.slug==='business'));
  assert.ok(catalog.entries.some(x=>x.slug==='05-faq'));
  assert.ok(!catalog.entries.some(x=>x.slug==='lifi'));
  const call=await listen(t,createApp(d));
  const got=await call(api+'/brain-box/entry/business');
  assert.equal(got.status,200,got.body);
  assert.equal(JSON.parse(got.body).slug,'business');
});

test('dedicated read key wins and legacy read credential requires an explicit separate flag', async t=>{
  const legacy={...flag,BDO_SITEMAIL_RESEND_READ_KEY:'',RESEND_MAIL_READ_KEY:'legacy-fixture'};
  const off=fixture(t,{env:legacy});
  assert.equal((await (await listen(t,createApp(off.d)))(api+'/mailbox/folder')).status,404);
  assert.equal(off.fetches(),0);
  const enabled=fixture(t,{env:{...legacy,BDO_SITEMAIL_ALLOW_LEGACY_READ_KEY:'1'},expectedKey:'legacy-fixture'});
  assert.equal((await (await listen(t,createApp(enabled.d)))(api+'/mailbox/folder')).status,200);
  assert.equal(enabled.fetches(),2);
  const dedicated=fixture(t,{env:{...flag,RESEND_MAIL_READ_KEY:'unused-legacy',BDO_SITEMAIL_ALLOW_LEGACY_READ_KEY:'1'}});
  assert.equal((await (await listen(t,createApp(dedicated.d)))(api+'/mailbox/folder')).status,200);
  assert.equal(dedicated.fetches(),2);
});

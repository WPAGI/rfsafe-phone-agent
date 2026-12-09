'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { ADMIN_PATH, createBdoVoiceAdmin, createProviderKeyCheck, vaultFor } = require('../src/bdo-voice-admin');

const authToken = 'bc'.repeat(32), encryptionSecret = 'de'.repeat(32);
const grok = 'xai-fixture' + 'G'.repeat(24), otherGrok = 'xai-fixture' + 'Q'.repeat(24);
const openai = 'sk-proj-fixture' + 'O'.repeat(24), deniedKey = 'xai-fixture' + 'X'.repeat(24);
const tenant = { id:'bestdealon' };
function dirFor(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bdo-voice-test-'));
  t.after(() => fs.rmSync(d, { recursive:true, force:true }));
  return d;
}
async function listen(t, config = {}) {
  const dataDir = config.dataDir || dirFor(t);
  const options = { enabled:true, tenant, dataDir, authToken, encryptionSecret,
    validateKey:async (_provider,key) => key === deniedKey ? 'invalid' : 'valid', readyFor:() => true, ...config };
  const admin = createBdoVoiceAdmin(options);
  const server = http.createServer((req,res) => admin ? admin.route(req,res) : (res.writeHead(404), res.end('{}')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  function request({ method='GET', body, url=ADMIN_PATH, token=authToken, extra={} } = {}) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
      const req = http.request({ hostname:'127.0.0.1', port:server.address().port, path:url, method, headers:{
        ...(token ? { Authorization:'Bearer '+token } : {}), ...(data === null ? {} : {
          'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(data),
        }), ...extra,
      } }, res => {
        const chunks = [];
        res.on('data', b => chunks.push(b));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          for (const secret of [authToken, encryptionSecret, grok, otherGrok, openai, deniedKey, ...(config.secrets || [])]) assert.ok(!raw.includes(secret));
          resolve({ status:res.statusCode, body:JSON.parse(raw), headers:res.headers });
        });
      });
      req.on('error', reject);
      req.end(data);
    });
  }
  return { dataDir, request, admin, post: (action,provider,key) => request({ method:'POST', body:{ action,provider,...(key !== undefined ? { key } : {}) } }) };
}
function card(connected, enabled, ready=connected) {
  return { connected, enabled, ready, can_activate:ready, server_available:false, source:connected ? 'entered' : null };
}
function expected(active, grokConnected=false, openAiConnected=false, selected='grok', {grokEnabled=true, openEnabled=false, openReady=openAiConnected}={}) {
  return {active, selected, answering:active, providers:{grok:card(grokConnected,grokEnabled),openai:card(openAiConnected,openEnabled,openReady)}};
}

test('managed status empty; authorization, same-site browser signals, strict path, and feature/tenant/key gates', async t => {
  const f = await listen(t);
  assert.deepEqual((await f.request()).body, expected(null));
  assert.equal((await f.request()).headers['cache-control'], 'no-store');
  assert.equal((await f.request({ token:null })).status, 404);
  assert.equal((await f.request({ token:'00'.repeat(32) })).status, 404);
  assert.equal((await f.request({ url:ADMIN_PATH+'?voice=x' })).status, 404);
  assert.equal((await f.request({ extra:{ Origin:'https://bestdealon.app' } })).status, 403);
  assert.equal((await f.request({ method:'OPTIONS' })).status, 405);
  assert.equal((await listen(t,{ enabled:false })).admin, null);
  assert.equal((await listen(t,{ tenant:{id:'other'} })).admin, null);
  assert.equal((await listen(t,{ encryptionSecret:authToken })).admin, null);
});

test('complete owner lifecycle with persisted disconnect tombstones and audit metadata only', async t => {
  const f = await listen(t);
  assert.equal((await f.post('save','grok',deniedKey)).status, 422);
  assert.deepEqual((await f.request()).body, expected(null));
  assert.deepEqual((await f.post('save','grok',grok)).body, expected('grok',true));
  assert.deepEqual((await f.post('save','openai',openai)).body, expected('grok',true,true));
  assert.deepEqual((await f.post('activate','openai')).body, expected('openai',true,true,'openai',{openEnabled:true}));
  let result = (await f.post('deactivate','openai')).body;
  assert.equal(result.active,'grok');
  assert.equal(result.providers.openai.connected,true);
  assert.equal(result.providers.openai.enabled,false);
  result = (await f.post('remove','grok')).body;
  assert.equal(result.active,null);
  assert.equal(result.providers.grok.connected,false);
  assert.equal((await (await listen(t, {dataDir:f.dataDir})).request()).body.active,null);
  result = (await f.post('save','grok',grok)).body;
  assert.equal(result.active,null);
  assert.equal(result.providers.grok.connected,true);
  assert.equal((await f.post('activate','grok')).body.active,'grok');
  assert.equal((await f.post('activate','openai')).body.active,'openai');
  assert.equal((await f.post('remove','openai')).body.active,'grok');
  const file = path.join(f.dataDir,'bdo-voice-providers.enc.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const body = fs.readFileSync(file, 'utf8');
  assert.match(body, /"iv"/);
  for (const secret of [grok,openai,encryptionSecret,authToken]) assert.ok(!body.includes(secret));
  const vault = vaultFor({ dataDir:f.dataDir, encryptionSecret });
  assert.equal(vault.load().audit.length, 9);
  for (const e of vault.load().audit) assert.deepEqual(Object.keys(e), ['at','action','provider','active']);
});

test('readiness, provider rejection, parse failure and bounded body do not change state', async t => {
  const f = await listen(t,{ readyFor:p => p === 'grok' });
  assert.equal((await f.post('save','openai',openai)).status,200);
  assert.deepEqual((await f.request()).body,expected(null,false,true,'grok',{openReady:false}));
  await f.post('save','grok',grok);
  assert.deepEqual((await f.post('save','openai',openai)).body,expected('grok',true,true,'grok',{openReady:false}));
  assert.equal((await f.post('activate','openai')).status,409);
  assert.equal((await f.post('save','grok','spaces denied')).status,422);
  for (const body of ['{','x'.repeat(4000),{action:'remove',provider:'grok',key:grok},{action:'save',provider:'other',key:grok}]) {
    assert.equal((await f.request({method:'POST',body})).status,400);
  }
  assert.deepEqual((await f.request()).body,expected('grok',true,true,'grok',{openReady:false}));
});

test('restart under wrong encryption key, corrupt ciphertext, and concurrent lock fail closed', async t => {
  const f = await listen(t);
  await f.post('save','grok',grok);
  const bad = await listen(t,{dataDir:f.dataDir,encryptionSecret:'01'.repeat(32)});
  assert.equal((await bad.request()).status,503);
  assert.equal((await bad.post('remove','grok')).status,503);
  const file=path.join(f.dataDir,'bdo-voice-providers.enc.json');
  fs.writeFileSync(file+'.lock','', { mode:0o600 });
  assert.equal((await f.post('remove','grok')).status,409);
  fs.unlinkSync(file+'.lock');
  assert.deepEqual((await f.request()).body,expected('grok',true));
  fs.writeFileSync(file,'{"v":1}');
  assert.equal((await f.request()).status,503);
  assert.equal((await f.post('save','openai',openai)).status,503);
});

test('simultaneous validated saves preserve both keys and select only the first commit', async t => {
  const f = await listen(t);
  const outcomes = await Promise.all([f.post('save','grok',grok),f.post('save','openai',openai)]);
  assert.deepEqual(outcomes.map(x=>x.status),[200,200]);
  const state = (await f.request()).body;
  assert.equal(state.selected, 'grok');
  assert.equal(state.active, 'grok');
  assert.equal(state.providers.grok.connected && state.providers.openai.connected, true);
  assert.ok(outcomes.some(x => x.body.providers.grok.connected !== x.body.providers.openai.connected));
});

test('activation cannot commit a credential replaced during its validation', async t => {
  let noticed, release, block = false;
  const entered=new Promise(r=>{noticed=r;});
  const wait=new Promise(r=>{release=r;});
  const f=await listen(t,{ validateKey:async (_p,k) => { if(block && k===grok){noticed(); await wait;} return 'valid'; } });
  await f.post('save','openai',openai);
  await f.post('save','grok',grok);
  block=true;
  const activate=f.post('activate','grok');
  await entered;
  await f.post('save','grok',otherGrok);
  release();
  assert.deepEqual((await activate).body,{ error:'settings_changed' });
  assert.deepEqual((await f.request()).body,expected('grok',true,true));
  assert.equal((await f.post('activate','grok')).status,200);
});

test('fixed authentication GET probes use only known hosts, no redirect, no response payload read', async () => {
  const calls=[];
  const check=createProviderKeyCheck({projectId:'proj_Fixture12345',fetchImpl:async (url,init)=>{
    calls.push({url,init});
    return {ok:true,body:{cancel:async()=>{}}};
  }});
  assert.equal(await check('grok', grok),'valid');
  assert.equal(await check('openai', openai),'valid');
  assert.equal(await check('unknown', openai),'invalid');
  assert.equal(await check('grok', 'bad'),'invalid');
  assert.equal(calls.length,2);
  assert.equal(calls[0].url,'https://api.x.ai/v1/api-key');
  assert.equal(calls[1].url,'https://api.openai.com/v1/models/gpt-realtime-2.1');
  assert.equal(calls[1].init.headers['OpenAI-Project'],'proj_Fixture12345');
  assert.ok(calls.every(x=>x.init.method==='GET' && x.init.redirect==='error'));
  for (const status of [401,403,429,500]) {
    const testCheck=createProviderKeyCheck({fetchImpl:async()=>({status})});
    assert.equal(await testCheck('grok',grok),[401,403].includes(status)?'invalid':'unavailable');
  }
});

test('autodetect verifies exact configured keys; deactivate, explicit reactivation and X survive restart and rotation', async t => {
  const bad = 'sk-bad'+'L'.repeat(24), rotated = 'sk-rotated'+'K'.repeat(24);
  const keys={grok,openai:bad};
  const probed=[];
  const validateKey=async(p,k)=>{probed.push([p,k]);return k === bad ? 'invalid' : 'valid';};
  const f=await listen(t,{envKeys:keys,validateKey,routingMode:'managed_router_enabled',secrets:[bad,rotated]});
  let result=(await f.request()).body;
  assert.equal(result.providers.grok.source,'server');
  assert.equal(result.providers.openai.connected,false);
  assert.equal(result.active,'grok');
  keys.openai=openai;
  result=(await f.request()).body;
  assert.equal(result.providers.openai.connected,true);
  assert.equal(result.providers.openai.enabled,false);
  assert.equal(result.active,'grok');
  assert.equal((await f.post('activate','openai')).body.active,'openai');
  assert.equal((await f.post('deactivate','openai')).body.active,'grok');
  const again=await listen(t,{dataDir:f.dataDir,envKeys:{grok,openai:rotated},validateKey,secrets:[rotated]});
  assert.equal((await again.request()).body.providers.openai.enabled,false);
  assert.equal((await again.post('activate','openai')).body.active,'openai');
  assert.equal((await again.post('remove','openai')).body.providers.openai.connected,false);
  const after=await listen(t,{dataDir:f.dataDir,envKeys:{grok,openai},validateKey,routingMode:'legacy_router'});
  const count=probed.length;
  assert.equal((await after.request()).body.providers.openai.connected,false);
  assert.equal((await after.post('activate','openai')).status,409);
  assert.ok(!probed.slice(count).some(([p])=>p==='openai'));
  assert.equal((await after.post('deactivate','grok')).body.answering,'grok');
  assert.equal(await after.admin.snapshotForRouting(),null);
  assert.equal((await after.post('bind_server','openai')).status,400);
});

test('failed readiness uses only other enabled ready provider and never rewrites preference', async t=>{
  let time=1000, failed=false;
  const f=await listen(t,{envKeys:{grok,openai},routingMode:'managed_router_enabled',clock:()=>time,
    validateKey:async p=>p === 'openai' && failed ? 'unavailable' : 'valid'});
  assert.equal((await f.post('activate','openai')).body.selected,'openai');
  failed=true; time+=60100;
  assert.deepEqual(await f.admin.snapshotForRouting(),{provider:'grok',key:grok,direct:true});
  assert.equal((await f.request()).body.selected,'openai');
  assert.equal((await f.post('deactivate','grok')).body.active,null);
  assert.equal(await f.admin.snapshotForRouting(),null);
  failed=false; time+=5100;
  assert.deepEqual(await f.admin.snapshotForRouting(),{provider:'openai',key:openai,direct:false});
  assert.equal((await f.request()).body.selected,'openai');
});

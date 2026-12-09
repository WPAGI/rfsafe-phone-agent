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
function card(connected) {
  return { connected, server_available:false, source:connected ? 'entered' : null };
}
function expected(active, grokConnected = false, openAiConnected = false, selected) {
  const sel = arguments.length >= 4 ? selected : (active == null ? 'grok' : active);
  return { active, selected:sel, answering:'grok', providers:{ grok:card(grokConnected), openai:card(openAiConnected) } };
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
  assert.deepEqual((await f.post('activate','openai')).body, expected('openai',true,true));
  assert.deepEqual((await f.post('remove','grok')).body, expected('openai',false,true));
  assert.deepEqual((await f.post('save','grok',grok)).body, expected('openai',true,true));
  assert.deepEqual((await f.post('remove','openai')).body, expected('grok',true,false));
  assert.deepEqual((await (await listen(t, { dataDir:f.dataDir })).request()).body, expected('grok',true,false));
  assert.deepEqual((await f.post('activate','grok')).body, expected('grok',true));
  assert.deepEqual((await f.post('remove','grok')).body, expected(null,false,false,null));
  assert.deepEqual((await (await listen(t, { dataDir:f.dataDir })).request()).body, expected(null,false,false,null));
  assert.deepEqual((await f.post('save','openai',openai)).body, expected('openai',false,true));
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
  assert.equal((await f.post('save','openai',openai)).status,409);
  assert.deepEqual((await f.request()).body,expected(null));
  await f.post('save','grok',grok);
  assert.deepEqual((await f.post('save','openai',openai)).body,expected('grok',true,true));
  assert.equal((await f.post('activate','openai')).status,409);
  assert.equal((await f.post('save','grok','spaces denied')).status,422);
  for (const body of ['{','x'.repeat(4000),{action:'remove',provider:'grok',key:grok},{action:'save',provider:'other',key:grok}]) {
    assert.equal((await f.request({method:'POST',body})).status,400);
  }
  assert.deepEqual((await f.request()).body,expected('grok',true,true));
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

test('server env keys link only when asked, grok starts selected, and an unlink stays disconnected', async t => {
  const envGrok = 'xai-envonly' + 'E'.repeat(24), envOpen = 'sk-envonly' + 'E'.repeat(24);
  let sawEnvOpen = false;
  const f = await listen(t, { secrets:[envGrok, envOpen], envKeys:{ grok:envGrok, openai:envOpen },
    validateKey: async (provider, key) => { if (provider === 'openai' && key === envOpen) sawEnvOpen = true; return 'valid'; } });
  const idle = { connected:false, server_available:true, source:null };
  const linked = { connected:true, server_available:true, source:'server' };
  assert.deepEqual((await f.request()).body, { active:null, selected:'grok', answering:'grok', providers:{ grok:idle, openai:idle } });
  assert.equal(f.admin.snapshotForRouting(), null);
  const bound = await f.request({ method:'POST', body:{ action:'bind_server', provider:'grok', confirm:'USE_SERVER_CREDENTIAL' } });
  assert.equal(bound.status, 200);
  assert.deepEqual(bound.body.providers.grok, linked);
  assert.equal(bound.body.selected, 'grok');
  assert.equal(bound.body.active, 'grok');
  assert.equal(bound.body.answering, 'grok');
  assert.deepEqual(f.admin.snapshotForRouting(), { provider:'grok', key:envGrok, direct:true });
  assert.equal((await f.request({ method:'POST', body:{ action:'bind_server', provider:'openai', confirm:'USE_SERVER_CREDENTIAL' } })).body.selected, 'grok');
  const activated = await f.post('activate', 'openai');
  assert.equal(activated.status, 200);
  assert.equal(activated.body.active, 'openai');
  assert.equal(activated.body.selected, 'openai');
  assert.equal(sawEnvOpen, true);
  assert.deepEqual(f.admin.snapshotForRouting(), { provider:'openai', key:envOpen, direct:false });
  const removed = await f.post('remove', 'openai');
  assert.deepEqual(removed.body.providers.openai, idle);
  assert.equal(removed.body.selected, 'grok');
  const stored = fs.readFileSync(path.join(f.dataDir, 'bdo-voice-providers.enc.json'), 'utf8');
  assert.ok(!stored.includes(envGrok) && !stored.includes(envOpen));
  const again = await listen(t, { dataDir:f.dataDir, secrets:[envGrok, envOpen], envKeys:{ grok:envGrok, openai:envOpen } });
  assert.equal((await again.request()).body.providers.openai.connected, false);
  assert.equal((await f.post('remove', 'grok')).body.providers.grok.connected, false);
  assert.equal((await f.request()).body.providers.grok.connected, false);
  assert.equal((await f.request()).body.selected, null);
});

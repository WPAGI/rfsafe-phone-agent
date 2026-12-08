const fs=require('node:fs'),test=require('node:test'),assert=require('node:assert/strict');
const key='A'.repeat(44);const moduleBox={exports:{}};
new Function('require','module',fs.readFileSync(require.resolve('../src/bdo-ops-read.js'),'utf8'))(k=>k==='./owner/summary'?{readJsonl:()=>[{tenant:'bestdealon',question:'Contact me at sample@example.com',channel:'phone'},{tenant:'rfsafe',question:'Do not expose'}]}:k==='./mail/client'?{ReceivedMail:class{},addrDomain:v=>v.split('@')[1]}:require(k),moduleBox);
const {createOps}=moduleBox.exports;
const base={env:{BDO_OPS_READ_KEY:key,BDO_OPS_READ_ENABLED:'1'},tenants:{list:()=>[{id:'bestdealon',brand:{site:'bestdealon.app'}}]},callRecords:{read:()=>[{tenant:'bestdealon',seconds:9,caller:'private'},{tenant:'rfsafe',seconds:10}]},sentMessages:{list:()=>[{tenant:'bestdealon',subject:'Status'},{tenant:'other',subject:'Do not expose'}]},listMail:async()=>({messages:[{to:['sample@bestdealon.app'],subject:'Best Deal On'},{to:['sample@rfsafe.app'],subject:'Do not expose'},{to:['sample@bestdealon.app.invalid'],subject:'Do not expose'}],errors:[]})};
async function request(ops,view,{method='GET',auth='Bearer '+key,query=''}={}){
 const res={writeHead(status,headers){this.status=status;this.headers=headers},end(body){this.data=JSON.parse(body)}};
 await ops.route({method,headers:{authorization:auth}},res,new URL('https://example.test/internal/bdo-ops/v1/'+view+query));return res;
}
test('disabled, wrong key, write, and unknown routes fail closed',async()=>{
 assert.equal((await request(createOps({...base,env:{}}),'calls')).status,404);
 const ops=createOps(base);
 assert.equal((await request(ops,'calls',{auth:'wrong'})).status,401);
 assert.equal((await request(ops,'calls',{method:'POST'})).status,404);
 assert.equal((await request(ops,'calls',{query:'?tenant=rfsafe'})).status,404);
 assert.equal((await request(ops,'anything')).status,404);
});
test('rows are scoped, minimized, no-store and missed questions have contacts masked',async()=>{
 const ops=createOps(base);const r=await request(ops,'calls');
 assert.equal(r.status,200);assert.equal(r.headers['Cache-Control'],'no-store');
 assert.equal(r.data.items.length,1);assert.equal(r.data.items[0].seconds,9);assert.equal(r.data.items[0].caller,undefined);
 assert.equal((await request(ops,'sent-email')).data.items.length,1);
 const m=await request(ops,'missed');assert.equal(m.data.items.length,1);assert.match(m.data.items[0].question,/\[email\]/);
});
test('mail exact domain is enforced and cached for the authenticated owner proxy',async()=>{
 let n=0;const ops=createOps({...base,listMail:async()=>{n++;return base.listMail()}});
 const r=await request(ops,'incoming-mail');assert.equal(r.data.items.length,1);assert.equal(r.data.items[0].subject,'Best Deal On');
 await request(ops,'incoming-mail');assert.equal(n,1);
});
test('upstream mail error does not echo detail',async()=>{
 const r=await request(createOps({...base,listMail:async()=>{throw Error('private detail');}}),'incoming-mail');
 assert.equal(r.status,502);assert.deepEqual(r.data,{error:'source_unavailable'});
});

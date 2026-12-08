'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createHash,createHmac,randomBytes,timingSafeEqual}=require('node:crypto');

const HEX=/^[a-f0-9]{64}$/;
const REV=/^[a-f0-9]{32}$/;
const SITE='bestdealon';
const MAX=2*1024*1024;
const err=(status,code)=>Object.assign(new Error(code),{status,code});
// Stable private disk key. Never exported; the HTTP row ID remains the existing
// keyed, consent-aware, change-sensitive subscriberId.
const identity=r=>createHash('sha256').update(JSON.stringify([r.tenant,r.email||'',r.phone||''])).digest('hex');
const same=(a,b)=>HEX.test(a||'')&&HEX.test(b||'')&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const allowedName=v=>typeof v==='string' && v.length<=60 && /^[\p{L}\p{M} .’'\-]*$/u.test(v);
const canonical=v=>v.normalize('NFC').replace(/ +/g,' ').trim();

function createSubscriberMetadata(d,{enabled,writeKey,subscriberId,list}) {
  const active=enabled && d.env?.BDO_SUBSCRIBER_METADATA_ENABLED==='1';
  const paths=()=>{
    const root=fs.realpathSync(d.dataDir);
    const dir=path.join(root,'bdo-admin-local-v1');
    return {dir,file:path.join(dir,'subscriber-names.jsonl'),lock:path.join(dir,'subscriber-names.lock')};
  };
  function readLedger(p) {
    const latest=new Map();
    try {
      if(fs.realpathSync(p.dir)!==p.dir) throw err(503,'source_unavailable');
      const fd=fs.openSync(p.file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      try {
        const stats=fs.fstatSync(fd);
        if(!stats.isFile()||stats.size>MAX)throw err(503,'source_unavailable');
        for(const line of fs.readFileSync(fd,'utf8').split('\n')) if(line) {
          const r=JSON.parse(line);
          if(r?.tenant!==SITE||!HEX.test(r.identity||'')||!REV.test(r.version||'')||!allowedName(r.name))throw err(503,'source_unavailable');
          latest.set(r.identity,r);
        }
        return {latest,size:stats.size};
      } finally {fs.closeSync(fd);}
    } catch(e) {if(e.code==='ENOENT')return {latest,size:0};throw e;}
  }
  const revision=(r,v)=>createHmac('sha256',writeKey)
    .update(JSON.stringify(['subscriber-display-name-v1',subscriberId(r),r.name||'',v?.version||null]))
    .digest('hex');
  function project(rows) {
    if(!active)return rows;
    const {latest}=readLedger(paths());
    return rows.map(r=>{
      const saved=latest.get(identity(r));
      return {...r,display_name:saved?.name??r.name??'',metadata_revision:revision(r,saved)};
    });
  }
  function rename(b) {
    if(!active)throw err(404,'not_found');
    if(Object.keys(b).sort().join(',')!=='confirm,id,name,revision'|| b.confirm!=='EDIT_DISPLAY_NAME' ||
      typeof b.id!=='string'||!HEX.test(b.id)||typeof b.revision!=='string'||!HEX.test(b.revision)||!allowedName(b.name))throw err(400,'invalid_action');
    if(!d.newsletterFile)throw err(503,'source_unavailable');
    const p=paths();
    fs.mkdirSync(p.dir,{mode:0o700,recursive:true});
    if(fs.realpathSync(p.dir)!==p.dir)throw err(503,'source_unavailable');
    let lock;
    try {lock=fs.openSync(p.lock,'wx',0o600);} catch(e) {if(e.code==='EEXIST')throw err(409,'metadata_busy');throw e;}
    try {
      const row=list().find(r=>r.tenant===SITE&&same(subscriberId(r),b.id));
      if(!row)throw err(404,'not_found');
      const {latest,size}=readLedger(p);
      const id=identity(row), old=latest.get(id);
      if(!same(revision(row,old),b.revision))throw err(409,'metadata_changed');
      const name=canonical(b.name);
      if(name===(old?.name??row.name??''))return {ok:true,status:'unchanged',display_name:name,revision:revision(row,old)};
      const next={tenant:SITE,identity:id,name,version:randomBytes(16).toString('hex'),at:new Date().toISOString(),action:'bdo_owner_display_name'};
      const entry=JSON.stringify(next)+'\n';
      if(size+Buffer.byteLength(entry)>MAX)throw err(409,'metadata_capacity');
      const fd=fs.openSync(p.file,fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK,0o600);
      try {if(!fs.fstatSync(fd).isFile())throw err(503,'source_unavailable');fs.appendFileSync(fd,entry);fs.fsyncSync(fd);}
      finally {fs.closeSync(fd);}
      return {ok:true,status:'saved',display_name:name,revision:revision(row,next)};
    } finally {fs.closeSync(lock);fs.unlinkSync(p.lock);}
  }
  return {active,project,rename};
}
module.exports={createSubscriberMetadata};

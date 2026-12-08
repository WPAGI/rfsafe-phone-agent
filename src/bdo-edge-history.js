'use strict';

const {randomBytes} = require('node:crypto');
const {redact} = require('../vendor/sitemail/src/edgetest/pii');

const SITE='bestdealon.app';
const TEST=/^[A-Za-z0-9._:-]{1,160}$/;
const REV=/^[a-f0-9]{16}$/;
const is=(regex,x)=>typeof x==='string' && regex.test(x);
const fail=(status,code)=>{throw Object.assign(new Error(code),{status,code});};
const text=(x,n)=>typeof x==='string'?redact(x.slice(0,n)).text:'';
const exact=(b,fields)=>Object.keys(b).every(k=>fields.includes(k));
const same=(store,id,includeArchived=false)=>{
  const t=is(TEST,id) && store.test(id);
  if(!t || t.site!==SITE || (!includeArchived && t.archived))fail(404,'not_found');
  return t;
};
const fixtureRevision=t=>t.bdo_revision||t.hash;
const version=t=>({id:t.id,revision:fixtureRevision(t),archived:!!t.archived,updated:t.updated,subject:text(t.subject,400),
  question:text(t.question,12000),expected:text(t.expected,4000)});
const check=(p,key)=>is(REV,p[key]);
const commands=new Set(['edge-testing/fixtures/create','edge-testing/fixtures/update','edge-testing/fixtures/archive','edge-testing/fixtures/review']);

function edit(kind,b,cases) {
  const {store,normalize}=cases();
  const action=kind.split('/').pop();
  if(action==='create' || action==='update') {
    const add=action==='create';
    if(!exact(b,['confirm','subject','question','expected','synthetic',...(add?[]:['id','revision'])]) ||
       b.synthetic!==true || b.confirm!==(add?'SAVE_FIXTURE':'UPDATE_FIXTURE') || typeof b.subject!=='string' || !b.subject.trim() || b.subject.length>400 ||
       typeof b.question!=='string' || !b.question.trim() || b.question.length>12000 ||
       typeof b.expected!=='string' || !b.expected.trim() || b.expected.length>4000)fail(400,'invalid_fixture');
    const prev=add?null:same(store,b.id);
    if(prev && (!check(b,'revision') || fixtureRevision(prev)!==b.revision))fail(409,'stale_fixture');
    const id=prev?.id || 'edge.bdo.'+randomBytes(12).toString('hex');
    if(add && store.tests(SITE).length>=300)fail(409,'fixture_limit');
    const n=normalize({id,site:SITE,subject:b.subject,question:b.question,expected:b.expected});
    if(!n.ok)fail(400,'invalid_fixture');
    if(add && store.test(id))fail(409,'fixture_exists');
    const changed=store.upsertTest({...n.test,source:'owner_fixture'});
    if(changed!=='unchanged')store.test(id).bdo_revision=randomBytes(8).toString('hex');
    store.save();
    return {ok:true,fixture:version(store.test(id)),delivery:'none'};
  }
  if(action==='archive') {
    if(!exact(b,['id','revision','confirm'])||b.confirm!=='ARCHIVE_FIXTURE')fail(400,'invalid_action');
    const t=same(store,b.id);
    if(!check(b,'revision')||fixtureRevision(t)!==b.revision)fail(409,'stale_fixture');
    store.archiveTest(t.id); store.save();
    return {ok:true,fixture:version(store.test(t.id)),delivery:'none'};
  }
  if(!exact(b,['id','run_id','result_hash','verdict','note','confirm'])||b.confirm!=='MARK_REVIEWED'||
     !is(TEST,b.run_id)||!['pass','fail'].includes(b.verdict)||!check(b,'result_hash')||
     typeof b.note!=='string'||!b.note.trim()||b.note.length>1000)fail(400,'invalid_review');
  const t=same(store,b.id,true);
  const run=store.run(b.run_id);
  const result=run?.site===SITE&&store.result(run.id,t.id);
  if(!result)fail(404,'not_found');
  if(result.hash!==b.result_hash)fail(409,'stale_result');
  if(store.review(t.id,run.id))fail(409,'already_reviewed');
  const review=store.setReview(t.id,run.id,{verdict:b.verdict,note:text(b.note,1000),who:'verified-owner'});
  store.save();
  return {ok:true,fixture_id:t.id,run_id:run.id,review,delivery:'none'};
}

function history(cases,id) {
  const {store}=cases();
  const t=same(store,id,true);
  const items=store.history(t.id).slice(0,30).map(({run,result})=>{
    const review=store.review(t.id,run.id);
    const baseline=is(TEST,result.baseline_run)&&store.run(result.baseline_run);
    const grade=baseline?.site===SITE?store.grade(t.id,baseline.id,run.id):null;
    return {id:run.id,started_at:run.started_at||null,kind:run.kind,fixture_revision:result.fixture_revision||null,
      result_hash:result.hash,disposition:result.disposition,reply:text(result.reply,20000),checker_verdict:result.checker_verdict||null,
      grade:grade?{verdict:grade.grade,reason:text(grade.reason,240)}:null,
      review:review?{verdict:review.verdict,note:text(review.note,1000),at:review.at}:null};
  });
  return {site:SITE,view:'edge-history',fixture:version(t),items,delivery:'none'};
}

function persistReplay(cases,t,replay,grade,baseline,startedAt) {
  // Read again after the asynchronous replay. Never overwrite a fixture edit or another newly saved result.
  const {store}=cases();
  const fresh=same(store,t.id);
  if(fixtureRevision(fresh)!==fixtureRevision(t))fail(409,'stale_fixture');
  if(store.runs(SITE).filter(r=>r.kind==='dry_run').length>=500)fail(409,'run_history_limit');
  if(baseline) {
    const old=store.run(baseline.run.id);
    if(old?.site!==SITE || store.result(old.id,t.id)?.hash!==baseline.result.hash)fail(409,'stale_baseline');
  }
  const pv='1.0.0';
  const run={id:'run.bdo.'+randomBytes(12).toString('hex'),site:SITE,kind:'dry_run',product_version:pv,
    run_number:store.nextRunNumber(SITE,pv),status:'done',started_at:startedAt,finished_at:store.iso(),total:1,done:1};
  store.putRun(run);
  store.setResult(run.id,t.id,{
    source:'private_dry_run',fixture_revision:fixtureRevision(t),disposition:replay.disposition,
    checker_verdict:replay.checker_verdict,reply:text(replay.reply,20000),would_send_count:replay.would_send_count,
    timed_out:!!replay.timed_out,steps:replay.steps||[],baseline_run:baseline?.run.id||null,
  });
  if(grade&&baseline)store.setGrade(t.id,baseline.run.id,run.id,{grade:grade.grade,reason:text(grade.reason,240),model:grade.model});
  store.save();
  return {id:run.id,result_hash:store.result(run.id,t.id).hash,fixture_revision:fixtureRevision(t)};
}

module.exports={commands,edit,history,persistReplay,check,fixtureRevision};

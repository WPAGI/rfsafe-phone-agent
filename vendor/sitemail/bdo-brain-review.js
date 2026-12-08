'use strict';
const { OWNER } = require('./src/kbadmin/store');
const { validateSlug } = require('./src/kbapi');

const SITE='bestdealon';
const deny=(status,error)=>({ok:false,status,error});
const path=/^\/brain-box\/(?:proposals|proposal\/(p_[a-f0-9]{12})\/(update|review|reject|apply-private)|entry\/([a-z0-9-]{2,80})\/revert-private)$/;
const commands=Object.freeze({
  propose:{confirm:'CREATE_PROPOSAL',fields:['slug','title','text','reason']},
  update:{confirm:'UPDATE_PROPOSAL',fields:['title','text','reason','rev']},
  review:{confirm:'RECORD_REVIEW',fields:['check','pass','reason','rev']},
  reject:{confirm:'REJECT_PROPOSAL',fields:['reason','rev']},
  'apply-private':{confirm:'APPLY_PRIVATE',fields:['reason','rev']},
  'revert-private':{confirm:'REVERT_PRIVATE',fields:['reason','version','current_version']},
});
const text=(value,min,max)=>typeof value==='string' && value.trim().length>=min && value.length<=max;
const editable = b => text(b.title,1,240) && text(b.text,1,24000);
const basis = snapshot => snapshot ? ['title','text','aliases','source','owner_approved','enabled'].map(k=>snapshot[k]) : null;
const outcome = (r, action) => r.ok ? { ...r, action, knowledge_scope:'private_overlay_only', live_published:false } : r;

function createBrainReview(kb) {
  const store=kb.store;
  return function run(match,b) {
    const [,id,selected,slug]=match;
    const action=selected || (slug?'revert-private':'propose');
    const c=commands[action];
    if (b.confirm!==c.confirm || Object.keys(b).some(k=>k!=='confirm'&&!c.fields.includes(k)) || !text(b.reason,3,1000)) return deny(400,'invalid_action');
    if (['propose','update'].includes(action) && !editable(b)) return deny(400,'invalid_content');
    kb.invalidateCatalog(SITE);
    if (action==='propose') {
      if (typeof b.slug!=='string'||!validateSlug(b.slug))return deny(400,'invalid_slug');
      return outcome(store.propose(SITE,OWNER,{slug:b.slug,title:b.title,text:b.text,rationale:b.reason}),action);
    }
    if (action==='revert-private') {
      if(!validateSlug(slug)||!Number.isSafeInteger(b.version)||!Number.isSafeInteger(b.current_version))return deny(400,'invalid_version');
      const versions=store.versions(SITE,slug);
      if(!versions.some(v=>v.v===b.version))return deny(404,'version_not_found');
      if(Math.max(...versions.map(v=>v.v))!==b.current_version)return deny(409,'stale_version');
      const r=store.revert(SITE,OWNER,slug,b.version,b.reason);
      if(r.ok) kb.invalidateCatalog(SITE);
      return outcome(r,action);
    }
    const p=store.getProposal(SITE,id);
    if(!p)return deny(404,'not_found');
    if(!Number.isSafeInteger(b.rev)||b.rev!==p.rev)return deny(409,'stale_rev');
    if(action==='update')return outcome(store.update(SITE,OWNER,id,{title:b.title,text:b.text,rationale:b.reason,note:b.reason}),action);
    if(action==='reject')return outcome(store.reject(SITE,OWNER,id,{reason:b.reason}),action);
    if(action==='review') {
      if(!['improvement','accuracy'].includes(b.check)||typeof b.pass!=='boolean')return deny(400,'invalid_review');
      // One verified site owner records both checklist dimensions. Never invent separate agent reviewers.
      const reviewer={...OWNER,role:'review_'+b.check};
      return outcome(store.review(SITE,reviewer,id,{rev:b.rev,pass:b.pass,reason:b.reason}),action);
    }
    if(p.status!=='ready' || !['improvement','accuracy'].every(k=>p.reviews[k]?.pass && p.reviews[k].rev===p.rev))
      return deny(409,'reviews_incomplete');
    const current=kb.liveLookup(SITE,p.slug);
    if(JSON.stringify(basis(p.base))!==JSON.stringify(basis(current?store.snapshotOf(current):null)))return deny(409,'base_changed');
    if(store.lockState(SITE,p.slug).locked)return deny(403,'entry_locked');
    // This native store was constructed only on the isolated BDO directory; no external publishing is mounted.
    const r=store.ownerPublish(SITE,id,{note:b.reason});
    if(r.ok)kb.invalidateCatalog(SITE);
    return outcome(r,action);
  };
}
module.exports={createBrainReview,path};

'use strict';
const {readFileSync}=require('node:fs');const {join}=require('node:path');
const vm=require('node:vm');const assert=require('node:assert/strict');const test=require('node:test');
const doc=readFileSync(join(__dirname,'index.html'),'utf8');
const scripts=[...doc.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
function page() {
 const nodes=new Map();
 function make(tag='div'){
  return {tag,className:'',textContent:'',children:[],dataset:{},hidden:false,disabled:false,attributes:{},append(...list){this.children.push(...list);},replaceChildren(...list){this.children=list;},focus(){this.focused=true;},setAttribute(k,v){this.attributes[k]=v;}};
 }
 for(const id of ['add','setup','provider','save','agents','feedback','current','simulate','reset']) nodes.set(id,make());
 nodes.get('setup').hidden=true; nodes.get('provider').value='openai';
 const ctx=vm.createContext({document:{getElementById:(id)=>nodes.get(id),createElement:make}});
 for(const script of scripts)vm.runInContext(script,ctx);
 const get=id=>nodes.get(id);
 function action(id){const visit=(v)=>v.dataset.action===id?v:v.children.map(visit).find(Boolean);return visit(get('agents'));}
 function click(id){const b=get(id)||action(id);assert.ok(b,id);assert.equal(b.disabled,false);b.onclick();}
 return {get,action,click,run:(s)=>vm.runInContext(s,ctx)};
}
test('starts with only Grok, Add Agent exposes sample-only setup',()=>{
 const p=page();assert.equal(p.get('current').textContent,'Grok Voice');assert.equal(p.get('agents').children.length,1);p.click('add');assert.equal(p.get('setup').hidden,false);assert.equal(p.get('add').attributes['aria-expanded'],'true');assert.doesNotMatch(doc,/<input[^>]+password/i);
});
test('saving and testing do not select OpenAI; one click switches and can switch back',()=>{
 const p=page();p.click('add');p.click('save');assert.equal(p.get('current').textContent,'Grok Voice');assert.equal(p.action('activate-openai').disabled,true);p.click('test-openai');assert.equal(p.get('current').textContent,'Grok Voice');p.click('activate-openai');assert.equal(p.get('current').textContent,'OpenAI GPT-Live');assert.equal(p.run('state.active'),'openai');p.click('activate-grok');assert.equal(p.get('current').textContent,'Grok Voice');
});
test('failed switch leaves Grok active',()=>{
 const p=page();p.click('add');p.click('save');p.click('test-openai');p.click('simulate');p.click('activate-openai');assert.equal(p.get('current').textContent,'Grok Voice');assert.match(p.get('feedback').textContent,/remains active/);
});
test('existing call keeps provider; only new call uses new provider',()=>{
 const p=page();p.run('const firstCall = startCall(state)');p.click('add');p.click('save');p.click('test-openai');p.click('activate-openai');assert.equal(p.run('firstCall.provider'),'grok');assert.equal(p.run('startCall(state).provider'),'openai');
});
test('unknown provider, duplicate setup and reset cannot change active to unready',()=>{
 const p=page();assert.equal(p.run("apply(state,{type:'activate',id:'constructor'}).state.active"),'grok');p.click('add');p.click('save');p.click('save');assert.equal(p.get('agents').children.length,2);p.click('reset');assert.equal(p.get('agents').children.length,1);assert.equal(p.get('current').textContent,'Grok Voice');
});

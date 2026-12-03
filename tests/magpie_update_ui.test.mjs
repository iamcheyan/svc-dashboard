import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const app=readFileSync(new URL('../static/app.js',import.meta.url),'utf8');
const source=app.slice(app.indexOf('const magpieUpdateUI ='),app.indexOf('function sharedSnapshotUrl'));
function setup(isStatic){
 const nodes=new Map();const node=id=>{if(!nodes.has(id))nodes.set(id,{hidden:true,open:false,textContent:'',listeners:{},addEventListener(t,f){this.listeners[t]=f},removeAttribute(){},showModal(){this.open=true},close(){this.open=false}});return nodes.get(id)};
 const calls=[];const ctx=vm.createContext({BOOT:{static:isStatic},$:node,t:k=>k,clearTimeout(){},setTimeout(){return 1},AbortSignal,withSessionOptions:x=>x,fetch:async u=>{calls.push(u);return {ok:true,json:async()=>({available:true,current:'0.1.1',latest:'0.1.2',state:'ready'})}},apiPost:async()=>{calls.push('POST');return {ok:true,json:async()=>({available:true,current:'0.1.1',latest:'0.1.2',state:'installing'})}}});
 vm.runInContext(source,ctx);return {ctx,node,calls,run:s=>vm.runInContext(s,ctx)};
}
test('public offer is conditional and never calls private API',async()=>{
 const x=setup(true);x.run('initMagpieUpdate()');
 x.run("renderMagpieUpdateOffer({available:false,state:'latest'})");assert.equal(x.node('magpie-update-button').hidden,true);
 x.run("BOOT.magpieUpdate={available:true,current:'0.1.1',latest:'0.1.2',state:'ready'};renderMagpieUpdateOffer(BOOT.magpieUpdate)");
 assert.equal(x.node('magpie-update-button').hidden,false);
 await x.node('magpie-update-button').listeners.click();assert.equal(x.node('magpie-update-status').textContent,'mp_update_private');assert.equal(x.node('magpie-update-start').hidden,true);assert.deepEqual(x.calls,[]);
});
test('private explicit click starts update and exposes native download progress',async()=>{
 const x=setup(false);x.run('initMagpieUpdate()');await new Promise(r=>setImmediate(r));
 await x.node('magpie-update-button').listeners.click();await x.node('magpie-update-start').listeners.click();assert.equal(x.calls.filter(c=>c==='POST').length,1);
 x.run("renderMagpieUpdateOffer({available:true,state:'downloading',progress:{done:3,total:10}})");assert.equal(x.node('magpie-update-progress').value,3);assert.equal(x.node('magpie-update-progress').max,10);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const app=readFileSync(new URL('../static/app.js',import.meta.url),'utf8');
const source=app.slice(app.indexOf('const magpieUpdateUI ='),app.indexOf('function sharedSnapshotUrl'));
function setup(isStatic,authenticated=true){
 const nodes=new Map();const node=id=>{if(!nodes.has(id))nodes.set(id,{hidden:true,open:false,textContent:'',listeners:{},addEventListener(t,f){this.listeners[t]=f},removeAttribute(){},showModal(){this.open=true},close(){this.open=false}});return nodes.get(id)};
 const calls=[];const ctx=vm.createContext({BOOT:{static:isStatic},authState:{authenticated},$:node,t:k=>k,clearTimeout(){},setTimeout(){return 1},AbortSignal,withSessionOptions:x=>x,requestAuth:async action=>{calls.push(action);if(action==='login')ctx.authState.authenticated=true},showLoginRequired:async()=>{calls.push('prompt')},fetch:async u=>{calls.push(u);return {ok:true,json:async()=>({available:true,current:'0.1.1',latest:'0.1.2',state:'ready'})}},apiPost:async()=>{calls.push('POST');return {ok:true,json:async()=>({available:true,current:'0.1.1',latest:'0.1.2',state:'installing'})}}});
 vm.runInContext(source,ctx);return {ctx,node,calls};
}
test('public offer is conditional and never calls private API',async()=>{
 const x=setup(true);x.ctx.initMagpieUpdate();
 x.ctx.renderMagpieUpdateOffer({available:false,state:'latest'});assert.equal(x.node('magpie-update-button').hidden,true);
 x.ctx.renderMagpieUpdateOffer({available:true,current:'0.1.1',latest:'0.1.2',state:'ready'});
 assert.equal(x.node('magpie-update-button').hidden,false);
 await x.node('magpie-update-button').listeners.click();assert.equal(x.node('magpie-update-status').textContent,'mp_update_private');assert.equal(x.node('magpie-update-start').hidden,true);assert.equal(x.calls.length,0);
});
test('private status reads publicly within dashboard; explicit update reports progress',async()=>{
 const x=setup(false);x.ctx.initMagpieUpdate();await new Promise(r=>setImmediate(r));
 await x.node('magpie-update-button').listeners.click();
 assert.ok(x.calls.some(c=>typeof c==='string'&&c.includes('/api/magpie/update')));
 assert.equal(x.calls.includes('POST'),false);
 await x.node('magpie-update-start').listeners.click();assert.equal(x.calls.filter(c=>c==='POST').length,1);
 x.ctx.renderMagpieUpdateOffer({available:true,state:'downloading',progress:{done:3,total:10}});assert.equal(x.node('magpie-update-progress').value,3);assert.equal(x.node('magpie-update-progress').max,10);
});
test('unauthenticated private dashboard can explicitly start its update',async()=>{
 const x=setup(false,false);x.ctx.initMagpieUpdate();await new Promise(r=>setImmediate(r));
 await x.node('magpie-update-button').listeners.click();
 assert.ok(x.calls.some(c=>typeof c==='string'&&c.includes('/api/magpie/update')));
 assert.notEqual(x.node('magpie-update-start').disabled,true);
 assert.equal(x.calls.includes('prompt'),false);
 await x.node('magpie-update-start').listeners.click();
 assert.equal(x.calls.filter(c=>c==='POST').length,1);
 assert.equal(x.calls.includes('login'),false);
});

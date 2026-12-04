import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
const app=readFileSync(new URL('../static/app.js',import.meta.url),'utf8');
const code=app.slice(app.indexOf('function activityCommitTarget('),app.indexOf('function renderActivityFeed('));
class Element {
  constructor(tag='div') {this.tag=tag;this.children=[];this.dataset={};this.attrs={};this.hidden=false;this.open=false;this.textContent='';this.listeners={};}
  setAttribute(k,v){this.attrs[k]=v}getAttribute(k){return this.attrs[k]}
  addEventListener(k,f){this.listeners[k]=f}append(...items){this.children.push(...items)}
  replaceChildren(...items){this.children=[...items]}removeAttribute(k){delete this[k]}
  scrollIntoView(){}showModal(){this.open=true}
}
const sha='a'.repeat(40),ref='b'.repeat(40),commit=`https://github.com/example/demo/commit/${sha}`;
function setup(){const nodes=new Map(), node=id=>{if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id)};
 const context=vm.createContext({$:node,document:{createElement:t=>new Element(t)},t:k=>k,IMG_EXT_RE:/\.(png|svg)$/i,activityImageFiles:e=>e.image_files || []});vm.runInContext(code,context);
 const button=files=>({dataset:{imgCommit:commit,imgFiles:JSON.stringify(files)}});
 return {node,context,button,run:expr=>vm.runInContext(expr,context)};
}
test('image URLs retain commit and removed-file parent',()=>{
 const x=setup();x.run(`var target=activityCommitTarget(${JSON.stringify(commit)})`);
 assert.equal(x.run(`activityImageUrls(target,{path:'docs/one #1.png'}).href`),`https://github.com/example/demo/blob/${sha}/docs/one%20%231.png`);
 assert.equal(x.run(`activityImageUrls(target,{path:'old.png',ref:${JSON.stringify(ref)}}).href`),`https://github.com/example/demo/blob/${ref}/old.png`);
});
test('single image opens the large preview without thumbnails',()=>{
 const x=setup();x.run(`openActImageDialog(${JSON.stringify(x.button([{path:'one.png'}]))})`);
 assert.equal(x.node('act-img-dialog').open,true);
 assert.equal(x.node('act-img-grid').hidden,true);
 assert.equal(x.node('act-img-grid').children.length,0);
 assert.equal(x.node('act-img-main-link').href,`https://github.com/example/demo/blob/${sha}/one.png`);
});
test('gallery selects a thumbnail and updates both large-image and icon links',()=>{
 const x=setup();x.run(`openActImageDialog(${JSON.stringify(x.button([{path:'one.png'},{path:'old.png',ref}]))})`);
 assert.equal(x.node('act-img-dialog').open,true);
 assert.equal(x.node('act-img-grid').children.length,2);
 assert.equal(x.node('act-img-position').textContent,'1 / 2');
 x.node('act-img-grid').children[1].listeners.click();
 assert.equal(x.node('act-img-position').textContent,'2 / 2');
 assert.equal(x.node('act-img-file').href,`https://github.com/example/demo/blob/${ref}/old.png`);
 assert.equal(x.node('act-img-main-link').href,x.node('act-img-file').href);
 assert.equal(x.node('act-img-grid').children[1].getAttribute('aria-pressed'),'true');
});

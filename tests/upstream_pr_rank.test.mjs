import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
const app=readFileSync(new URL('../static/app.js',import.meta.url),'utf8');
const start=app.indexOf('function homePrItems()');
const end=app.indexOf('function homePrLink(',start);
const code=app.slice(start,end);
test('upstream rank excludes own repos without changing My PR items',()=>{
  const context=vm.createContext({homePrData:{login:'Example-Owner',items:[
    {repo:'example-owner/own',private:false},{repo:'Other/Upstream',private:false},
    {repo:'other/secret',private:true}]},PUBLIC_GITHUB_OWNER:'example-owner'});
  vm.runInContext(code,context);
  assert.equal(vm.runInContext('homePrItems().length',context),2);
  assert.deepEqual([...vm.runInContext('upstreamPrItems().map(p=>p.repo)',context)],['Other/Upstream']);
});

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
const text=name=>readFileSync(new URL('../static/'+name,import.meta.url),'utf8');
test('dashboard and console expose no search fields',()=>{
  for(const file of ['index.html','app.js','console.js']) {
    const source=text(file);
    assert.doesNotMatch(source,/type=["']search["']|\.type\s*=\s*["']search["']/);
  }
  assert.match(text('magpie-view.js'),/\.mp-native-body input\[type="search"\] \{ display:none !important; \}/);
});

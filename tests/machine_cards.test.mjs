import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../static/app.js', import.meta.url), 'utf8');
const section = source.slice(source.indexOf('function machineFlag('), source.indexOf('let vmsCache ='));
function setup() {
  let rendered = '';
  const grid = { children: [], querySelectorAll: () => [], replaceChildren() { this.children = [1]; }, addEventListener() {} };
  const document = {
    createElement() { return { set innerHTML(v) { rendered = v; }, querySelectorAll: () => [], childNodes: [], setAttribute() {}, style: {} }; },
    body: { append() {} },
  };
  const context = vm.createContext({ document, $: () => grid, t: x => x, icon: () => '', fmtBytes: String, BOOT: {static:true},
    fmtUptimeLang: String, escHtml: String, escAttr: String, LOCALE_TAG: 'en-US', innerWidth: 1000, innerHeight: 800 });
  vm.runInContext(section, context);
  return { context, render(data) { context.input = data; vm.runInContext('renderMachines(input)', context); return rendered; } };
}

test('flags require an explicit recognizable country code', () => {
  const { context } = setup();
  for (const [input, expected] of [['JP', '🇯🇵'], [' us ', '🇺🇸'], ['', ''], ['XX', ''], ['ZZ', ''], ['JPN', ''], [null, '']]) {
    context.input = input;
    assert.equal(vm.runInContext('machineFlag(input)', context), expected);
  }
});

test('machine cards do not guess flags and tolerate invalid timestamps', () => {
  const { render } = setup();
  const html = render({ machines: [{ id: 'pve', country_code: 'JP', region: 'Japan', sampled_at: 1e100 }, { id: 'grok-bot', region: 'unknown' }] });
  assert.match(html, /🇯🇵/);
  assert.equal((html.match(/hp-machine-flag/g) || []).length, 1);
  assert.match(html, /machine_sampled: —/);
  assert.match(html, /machine_egress_region_hint/);
});

"""Regression tests for single-host chart switcher and consistent replay animation."""
import shutil
import subprocess
import unittest
from pathlib import Path


class ChartHistoryTests(unittest.TestCase):
    def test_chart_markup_has_top_right_host_switch_and_minimal_shell(self):
        html = Path('static/index.html').read_text(encoding='utf-8')
        start = html.index('id="chart-wrap"')
        end = html.index('id="hp-vms-grid"')
        section = html[start:end]
        self.assertIn('id="chart-win"', section)
        self.assertIn('id="chart-host-switch"', section)
        self.assertIn('data-chart-host="pve" aria-pressed="true"', section)
        self.assertIn('data-chart-host="grok-bot" aria-pressed="false"', section)
        self.assertIn('<canvas id="chart"', section)
        self.assertNotIn('data-chart-view', section)
        self.assertNotIn('data-chart-range', section)
        self.assertNotIn('chart_scales', section)

    @unittest.skipUnless(shutil.which('node'), 'Node.js is required to execute chart logic')
    def test_chart_host_switch_and_short_or_long_replay(self):
        source = Path('static/app.js').read_text(encoding='utf-8')
        block = source[source.index('let chartHost = "pve";'):source.index('document.querySelectorAll("#chart-host-switch')]
        script = r'''
const assert = require('assert');
const BOOT = {static: false};
const machinesCache = {data: null};
const publicSnapshotState = {machine: {
  chartData: Array.from({length: 32}, (_, i) => ({t: 1000 + i * 1000, cpu: 10 + i, mem: 30, swap: 5, load: 1.5})),
  grokChartData: Array.from({length: 8}, (_, i) => ({t: 5000 + i * 1800000, cpu: 20 + i, load: 4.5, mem: i < 2 ? undefined : 40, swap: i < 2 ? undefined : 0}))
}};
const LOCALE_TAG = 'en-US';
const t = (k, p) => p ? `${k}:${JSON.stringify(p)}` : k;
const escHtml = s => String(s);
const escAttr = s => String(s);
const btns = [
  {dataset: {chartHost: 'pve'}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }},
  {dataset: {chartHost: 'grok-bot'}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }},
];
const elements = {
  'chart-empty': {style: {}},
  'chart-win': {textContent: ''},
  'chart-host-switch': {hidden: true, querySelectorAll: () => btns},
};
const $ = id => elements[id] || null;
const chartTip = {hidden: true, innerHTML: '', style: {}, getBoundingClientRect: () => ({width: 180, height: 100})};
const ctx = {
  setTransform() {}, clearRect() {}, save() {}, restore() {}, rect() {}, clip() {},
  beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, fill() {}, fillText() {},
  setLineDash() {}, stroke() {},
};
const chart = {
  width: 0, height: 0, clientWidth: 600, clientHeight: 150,
  getBoundingClientRect: () => ({width: 600, height: 150, left: 0, top: 0, right: 600}),
  getContext: () => ctx,
};
globalThis.window = {
  devicePixelRatio: 1,
  matchMedia: () => ({matches: false, addEventListener() {}}),
};
globalThis.document = {hidden: false, documentElement: {}};
globalThis.getComputedStyle = () => ({getPropertyValue: () => ''});
globalThis.innerWidth = 1200;
globalThis.innerHeight = 900;
globalThis.performance = {now: () => 0};
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
''' + block + r'''
drawChart();
assert.equal(chartHost, 'pve');
assert.equal(elements['chart-host-switch'].hidden, false);
assert.equal(btns[0].attrs['aria-pressed'], 'true');
assert.equal(btns[1].attrs['aria-pressed'], 'false');
assert.equal(chartDrawState.data.length, 24);

chartHost = 'grok-bot';
staticChartOffset = 2;
drawChart();
assert.equal(btns[1].attrs['aria-pressed'], 'true');
assert.equal(chartDrawState.host, 'grok-bot');
assert.equal(chartDrawState.data.length, 8);
assert.equal(chartDrawState.data[0].t, 5000 + 2 * 1800000);

publicSnapshotState.machine.grokChartData = [];
drawChart();
assert.equal(chartHost, 'pve');
assert.equal(elements['chart-host-switch'].hidden, true);
'''
        subprocess.run(['node', '-e', script], check=True)


if __name__ == '__main__':
    unittest.main()

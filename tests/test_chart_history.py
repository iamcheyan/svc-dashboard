"""Regression tests for shared host history windows and live point de-duplication."""
import subprocess
import unittest
from pathlib import Path


class ChartHistoryTests(unittest.TestCase):
    def test_history_sources_range_and_live_override(self):
        source = Path('static/app.js').read_text()
        functions = source[source.index('function chartSources()'):source.index('function drawChart()')]
        script = r'''
const assert = require('assert');
const BOOT = {static: false, grokChartData: [{t: 1000, cpu: 20}, {t: 1801000, cpu: 30}]};
const machinesCache = {data: null};
const publicSnapshotState = {machine: {pveChartData: [{t: 1000, cpu: 10}, {t: 1801000, cpu: 12}], chartData: [{t: 2, cpu: 99}]}};
const liveChartPoints = [{t: 1800000, cpu: 5}, {t: 1801000, cpu: 6}];
let chartHost = 'all', chartRangeHours = 12;
''' + functions + r'''
let data = chartData();
assert.deepStrictEqual(data.pve.map(p => p.t), [1000, 1800000, 1801000]);
assert.equal(data.pve[2].cpu, 6);
assert.deepStrictEqual(data.remote.map(p => p.t), [1000, 1801000]);
assert.equal(data.remote[1].cpu, 30);
chartHost = 'grok-bot';
assert.deepStrictEqual(Object.keys(chartData()), ['remote']);
assert.deepStrictEqual(chartData().remote.map(p => p.t), [1000, 1801000]);
chartHost = 'pve';
assert.deepStrictEqual(chartData().pve.map(p => p.t), [1000, 1800000, 1801000]);
publicSnapshotState.machine.grokChartData = [{t: 42, load: 2}];
chartHost = 'grok-bot';
assert.equal(chartData().remote[0].load, 2);
machinesCache.data = {grokChartData: Array.from({length: 1440}, (_, i) => ({t: 1000 + i * 1800000, cpu: i}))};
chartHost = 'grok-bot';
assert.equal(chartData().remote.length, 25);
chartRangeHours = 168;
assert.equal(chartData().remote.length, 337);
chartRangeHours = 720;
assert.equal(chartData().remote.length, 1440);
BOOT.static = true;
chartHost = 'pve';
assert.equal(chartData().pve.length, 2);
assert.equal(chartData().pve[0].cpu, 10);
'''
        subprocess.run(['node', '-e', script], check=True)

    def test_live_sampling_frequency_and_visibility(self):
        source = Path('static/app.js').read_text()
        sampler = source[source.index('const liveChartPoints = []'):source.index('function chartSources()')]
        script = r'''
const assert = require('assert');
const http = require('http');
const times = [];
const server = http.createServer((req, res) => {
  assert.equal(req.url, '/api/sys/chart');
  times.push(performance.now());
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({cpu_usage: times.length === 1 ? null : 12.5,
    loadavg: [0.4, 0.3, 0.2], mem: {percent: 50, swap_percent: 4}}));
});
const nativeFetch = globalThis.fetch;
let BOOT = {static: false}, chartVisible = true, document = {hidden: false};
let base, draws = 0;
const fetch = (url, opts) => nativeFetch(base + url, opts);
function drawChart() { draws++; }
''' + sampler + r'''
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
server.listen(0, '127.0.0.1', async () => {
  try {
    base = `http://127.0.0.1:${server.address().port}`;
    syncStaticChartReplay();
    await wait(3250);
    assert(times.length >= 3 && times.length <= 4, times.length);
    for (let i = 1; i < times.length; i++) assert(times[i] - times[i - 1] >= 900);
    assert(liveChartPoints.length >= 2 && liveChartPoints.length === times.length - 1);
    assert.equal(liveChartPoints[0].cpu, 12.5);
    assert.equal(liveChartPoints[0].load, 0.4);
    assert.equal(liveChartPoints[0].mem, 50);
    assert.equal(liveChartPoints[0].swap, 4);
    document.hidden = true; syncStaticChartReplay();
    let n = times.length; await wait(1200); assert.equal(times.length, n);
    document.hidden = false; chartVisible = false; syncStaticChartReplay();
    n = times.length; await wait(1200); assert.equal(times.length, n);
    chartVisible = true; BOOT.static = true; syncStaticChartReplay();
    n = times.length; await wait(1200); assert.equal(times.length, n);
    liveChartPoints.splice(0, liveChartPoints.length, ...Array.from({length: 120}, (_, i) => ({t: i, cpu: 1})));
    BOOT.static = false; syncStaticChartReplay(); await wait(600);
    assert(times.length > n);
    assert.equal(liveChartPoints.length, 120);
    assert.equal(liveChartPoints[0].t, 1);
    assert.equal(liveChartPoints[119].cpu, 12.5);
    assert(draws > 0);
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { document.hidden = true; syncStaticChartReplay(); server.close(); }
});
'''
        subprocess.run(['node', '-e', script], check=True, timeout=20)


if __name__ == '__main__':
    unittest.main()

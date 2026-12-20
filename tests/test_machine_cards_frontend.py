"""Browser regression for the two host cards, without starting a server."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class MachineCardsTest(unittest.TestCase):
    def test_translations(self):
        from svcdash.i18n import L10N
        keys = ('local', 'online', 'offline', 'unknown', 'cpu', 'memory', 'disk', 'uptime', 'cores', 'sampled')
        for lang in ('zh', 'en', 'ja'):
            for key in keys:
                self.assertTrue(L10N[lang].get('machine_' + key), (lang, key))

    @unittest.skipUnless(shutil.which('chromium'), 'chromium unavailable')
    def test_render_and_narrow_layout(self):
        js = (ROOT / 'static/app.js').read_text()
        render = js[js.index('function machineFlag(value) {'):js.index('let vmsCache', js.index('function machineFlag(value) {'))]
        css = (ROOT / 'static/app.css').read_text()
        html = '''<!doctype html><style>''' + css + '''</style><div id="hp-workbench"><div id="hp-vms-grid" class="hp-vms-grid"></div></div><pre id="result">pending</pre><script>
const $ = id => document.getElementById(id);
const t = k => ({machine_cpu:'CPU', machine_memory:'Memory', machine_disk:'Disk', machine_uptime:'Uptime', machine_sampled:'Sampled'})[k] || k;
const LOCALE_TAG = 'en-US';
const BOOT = {static: false};
const linkHost = h => h;
const icon = () => '';
const escHtml = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const escAttr = escHtml;
const fmtBytes = n => n + ' B';
const fmtUptimeLang = n => String(n);
''' + render + '''
const grid = $('hp-vms-grid');
const input = {machines:[{id:'pve', status:'online', cpu_percent:0, memory_percent:38, memory_used:389, memory_total:1024, disk_percent:null, swap_percent:0, uptime_seconds:0, cpu_model:'<script>', cpu_cores:8, sampled_at:1}], serviceLinks:{pve:[{id:'magpie',url:'https://pve.tailtest.ts.net:8446/'}], 'grok-bot':[{id:'tailremote',url:'https://grok-bot.tailtest.ts.net:7443/'}]}};
renderMachines(input);
const cards = grid.querySelectorAll('.hp-machine-card');
const metrics = [...cards[0].querySelectorAll('.hp-machine-metric')];
const memBar = metrics[1].querySelector('.hp-machine-bar');
const tipTarget = metrics[1];
tipTarget.dispatchEvent(new PointerEvent('pointerover', {bubbles:true}));
const tip = $('hp-machine-tooltip');
const ok = cards.length === 2 && cards[0].textContent.includes('0.0%') && cards[0].textContent.includes('00:00:00') && cards[0].textContent.includes('<script>') && !grid.querySelector('script') && cards[1].textContent.includes('machine_unknown') && !cards[1].textContent.includes('0.0%') && grid.scrollWidth <= grid.clientWidth
  && metrics.map(m => m.dataset.resource).join(',') === 'cpu,mem,disk,swap'
  && memBar.clientWidth > 0 && memBar.clientHeight > 0 && memBar.firstElementChild.style.width === '38%'
  && metrics[2].querySelector('[data-unavailable]') && !metrics[2].querySelector('.hp-machine-bar i')
  && metrics.every(m => m.scrollWidth <= m.clientWidth)
  && !!cards[0].querySelector('.hp-machine-timing time[datetime]')
  && !tip.hidden && tip.textContent.includes('389 B / 1024 B');
const button = $('machine-toggle-pve');
const link = $('machine-link-pve-magpie');
const before = cards[0].clientHeight;
const initiallyHidden = getComputedStyle(link).visibility === 'hidden';
button.click();
const independent = cards[0].dataset.view === 'services' && cards[1].dataset.view === 'status';
const visible = getComputedStyle(link).visibility === 'visible' && button.getAttribute('aria-expanded') === 'true';
const stable = cards[0].clientHeight === before && cards[0].scrollWidth <= cards[0].clientWidth;
input.machines[0].cpu_percent = 5;
renderMachines(input);
const persisted = $('machine-toggle-pve').getAttribute('aria-expanded') === 'true';
$('machine-toggle-pve').click();
const closed = getComputedStyle($('machine-link-pve-magpie')).visibility === 'hidden';
BOOT.static = true;
renderMachines(input);
const privateOnly = !$('machine-toggle-pve') && !grid.querySelector('a');
$('result').textContent = ok && initiallyHidden && independent && visible && stable && persisted && closed && privateOnly ? 'PASS' : 'FAIL';
</script>'''
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'test.html'
            path.write_text(html)
            for width in (390, 1440):
                result = subprocess.run(['chromium', '--headless', '--no-sandbox', '--disable-gpu', f'--window-size={width},900', '--dump-dom', path.as_uri()], capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('<pre id="result">PASS</pre>', result.stdout)


if __name__ == '__main__':
    unittest.main()

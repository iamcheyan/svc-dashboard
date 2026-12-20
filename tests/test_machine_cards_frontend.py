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
const t = k => k;
const LANG = 'en';
const icon = () => '';
const escHtml = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const escAttr = escHtml;
const fmtBytes = n => n + ' B';
const fmtUptimeLang = n => String(n);
''' + render + '''
const grid = $('hp-vms-grid');
renderMachines({machines:[{id:'pve', status:'online', cpu_percent:0, memory_percent:101, disk_percent:null, uptime_seconds:0, cpu_model:'<script>', cpu_cores:8, memory_total:1024, sampled_at:1}]});
const cards = grid.querySelectorAll('.hp-machine-card');
const ok = cards.length === 2 && cards[0].textContent.includes('0.0%') && cards[0].textContent.includes('00:00:00') && cards[0].textContent.includes('<script>') && !grid.querySelector('script') && cards[1].textContent.includes('machine_unknown') && !cards[1].textContent.includes('0.0%') && grid.scrollWidth <= grid.clientWidth;
$('result').textContent = ok ? 'PASS' : 'FAIL';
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

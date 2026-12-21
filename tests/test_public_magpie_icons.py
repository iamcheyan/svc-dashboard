"""Ensure the public shell ships the Magpie icons used by recent snapshots."""
import re
import tempfile
import unittest
from pathlib import Path
from xml.etree import ElementTree

from scripts.build_public_shell import build

# Names observed in the public machine and Magpie snapshots. Keep PNG names in
# sync with Magpie's pngIcons set; otherwise the renderer asks for an SVG.
SVG_ICONS = '''aiand amp-color bob-color bub cc-haha dim-color feynman
flowdown-color infinitary-color juggler kettu-color kigi llamacpp lobehub-color
memory nebius nextai-translator oi open-code-review paseo proval-color stepfun
synthetic teleai-color tinycast wox wenxin-color'''.split()
PNG_ICONS = '''aigocode catpaw copilot-app hindsight nowledge-mem orca
pi-desktop popagent'''.split()


class PublicMagpieIconsTest(unittest.TestCase):
    def test_public_shell_contains_renderable_snapshot_icons(self):
        with tempfile.TemporaryDirectory() as directory:
            build(directory)
            root = Path(directory) / 'static' / 'magpie-native'
            source = (root / 'app.js').read_text(encoding='utf-8')
            match = re.search(r'const pngIcons = new Set\(\[(.*?)\]\)', source, re.S)
            self.assertIsNotNone(match)
            png_names = set(re.findall(r'["\']([^"\']+)["\']', match.group(1)))
            for name in SVG_ICONS:
                with self.subTest(icon=name):
                    self.assertNotIn(name, png_names)
                    self.assertEqual(ElementTree.parse(root / 'icons' / (name + '.svg')).getroot().tag,
                                     '{http://www.w3.org/2000/svg}svg')
            for name in PNG_ICONS:
                with self.subTest(icon=name):
                    self.assertIn(name, png_names)
                    self.assertTrue((root / 'icons' / (name + '.png')).read_bytes().startswith(b'\x89PNG\r\n\x1a\n'))


if __name__ == '__main__':
    unittest.main()

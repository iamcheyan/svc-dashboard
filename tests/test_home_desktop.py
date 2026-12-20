import subprocess
import unittest
from unittest.mock import patch

from svcdash import console_desktop, handler


class HomeDesktopTests(unittest.TestCase):
    def test_home_route_requires_existing_session(self):
        self.assertIn('/api/console/home-desktop', handler._PROTECTED_GET)

    def test_pve_preview_captures_fixed_tailremote_display(self):
        jpeg = b'\xff\xd8test'
        with patch.object(console_desktop.socket, 'gethostname', return_value='pve'), \
             patch.object(console_desktop, '_cached', (0, None)), \
             patch.object(console_desktop.os, 'geteuid', return_value=1000), \
             patch.object(console_desktop.subprocess, 'run') as run:
            run.return_value.stdout = jpeg
            self.assertEqual(console_desktop.preview(), jpeg)
            argv = run.call_args.args[0]
            self.assertIn('DISPLAY=:10', argv)
            self.assertIn('/usr/bin/scrot', argv)
            self.assertIn('/dev/stdout', argv)

    def test_preview_is_downsampled_and_stripped(self):
        source = subprocess.run([console_desktop.image_tool('convert'), '-size', '640x360', 'pattern:checkerboard',
                                 '-set', 'comment', 'private metadata', 'jpeg:-'],
                                capture_output=True, check=True).stdout
        with patch.object(console_desktop, 'preview', return_value=source):
            result = console_desktop.blurred_preview()
        self.assertTrue(result.startswith(b'\xff\xd8'))
        self.assertNotEqual(result, source)
        self.assertNotIn(b'private metadata', result)
        info = subprocess.run([console_desktop.image_tool('identify'), '-format', '%wx%h', 'jpeg:-'],
                              input=result, capture_output=True, check=True).stdout
        self.assertEqual(info, b'640x360')

    def test_preview_failure_is_closed(self):
        with patch.object(console_desktop, 'preview', return_value=None):
            self.assertIsNone(console_desktop.blurred_preview())
        with patch.object(console_desktop, 'preview', return_value=b'bad image'):
            self.assertIsNone(console_desktop.blurred_preview())


if __name__ == '__main__':
    unittest.main()

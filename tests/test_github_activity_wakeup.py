import tempfile
import unittest
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch
from scripts.request_stale_github_activity import request_if_stale


class GithubActivityWakeupTest(unittest.TestCase):
    def test_absolute_script_can_load_project_package(self):
        script = Path(__file__).resolve().parents[1] / 'scripts/request_stale_github_activity.py'
        result = subprocess.run([sys.executable, '-B', str(script)], cwd='/',
                                capture_output=True, text=True, timeout=3)
        self.assertIn('usage: request_stale_github_activity.py', result.stderr)
        self.assertNotIn('ModuleNotFoundError', result.stderr)

    def test_fresh_activity_does_not_request_action(self):
        with tempfile.TemporaryDirectory() as path:
            requested = []
            result = request_if_stale(path, now=10000,
                fetch=lambda: {'activity': {'ok': True, 'updated_at': 9900}},
                dispatch=lambda: requested.append(True) or True)
            self.assertEqual(result, 'fresh')
            self.assertFalse(requested)

    def test_twenty_minute_old_sample_requests_once_until_cooldown(self):
        with tempfile.TemporaryDirectory() as path:
            requested = []
            fetch = lambda: {'activity': {'ok': True, 'updated_at': 10000 - 21 * 60}}
            dispatch = lambda: requested.append(True) or True
            self.assertEqual(request_if_stale(path, now=10000, fetch=fetch, dispatch=dispatch), 'requested')
            self.assertEqual(request_if_stale(path, now=11000, fetch=fetch, dispatch=dispatch), 'cooldown')
            self.assertEqual(len(requested), 1)

    def test_unreadable_snapshot_does_not_send_and_does_not_block(self):
        with tempfile.TemporaryDirectory() as path:
            requested = []
            self.assertEqual(request_if_stale(path, now=10000, fetch=lambda: (_ for _ in ()).throw(OSError()),
                dispatch=lambda: requested.append(True) or True), 'unknown')
            self.assertFalse(requested)


if __name__ == '__main__':
    unittest.main()

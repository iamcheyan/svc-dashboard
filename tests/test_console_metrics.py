import unittest
from collections import namedtuple
from unittest.mock import patch

from svcdash import console_metrics, console_remote


class ConsoleMetricsTest(unittest.TestCase):
    def test_snapshot_has_real_usage_and_distinguishes_available_from_used(self):
        usage = namedtuple('Usage', 'total used free')
        with (patch.object(console_metrics.Path, 'read_text', side_effect=[
            'cpu 20 0 10 20 0 0 0 0 500 0\n',
            'cpu 30 0 10 50 0 0 0 0 700 0\n',
            'MemTotal: 1024 kB\nMemAvailable: 128 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n',
        ]), patch.object(console_metrics.time, 'sleep'),
              patch.object(console_metrics.shutil, 'disk_usage', return_value=usage(100, 60, 35))):
            result = console_metrics.snapshot()
        self.assertEqual(result['cpu']['percent'], 25)
        self.assertEqual(result['memory'], {'total': 1024 * 1024, 'available': 128 * 1024})
        self.assertEqual(result['disk'], {'total': 100, 'used': 60, 'available': 35})
        self.assertEqual(result['swap'], {'total': 0, 'available': 0})

    def test_remote_failure_does_not_fall_back_to_local(self):
        with patch.object(console_remote, '_read_script', side_effect=OSError):
            self.assertEqual(console_remote.metrics(), (503, {'ok': False, 'code': 'device_unreachable'}))

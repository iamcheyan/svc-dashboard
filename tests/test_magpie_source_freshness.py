import os
import tempfile
import unittest
from unittest.mock import patch

from svcdash import export


class MagpieSourceFreshnessTest(unittest.TestCase):
    def test_reports_cache_write_time_only_for_matching_publishable_snapshot(self):
        snapshot = {'usage': {'today': {'calls': 3}}, 'trace': {'routes': []}}
        saved_at = 1_796_173_532
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, 'magpie-native.json')
            with open(path, 'w', encoding='utf-8') as output:
                output.write('{}')
            os.utime(path, (saved_at, saved_at))
            with patch('svcdash.magpie._PUBLIC_CACHE_DIR', directory), \
                    patch('svcdash.magpie.read_public_cache', return_value=snapshot), \
                    patch('svcdash.magpie_native.snapshot_is_publishable', side_effect=lambda value: value == snapshot):
                self.assertEqual(export._native_magpie_cache_saved_at({**snapshot, 'maskingRecent': []}), saved_at)
                self.assertEqual(export._native_magpie_cache_saved_at({**snapshot, 'stale': True}), saved_at)
                self.assertIsNone(export._native_magpie_cache_saved_at({'usage': {'today': {'calls': 4}}}))

    def test_missing_cache_or_unpublishable_snapshot_has_no_source_time(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch('svcdash.magpie._PUBLIC_CACHE_DIR', directory), \
                    patch('svcdash.magpie.read_public_cache', return_value=None), \
                    patch('svcdash.magpie_native.snapshot_is_publishable', return_value=False):
                self.assertIsNone(export._native_magpie_cache_saved_at({'usage': {}}))


if __name__ == '__main__':
    unittest.main()

import datetime as dt
import unittest
from unittest.mock import patch

from svcdash import home_magpie as usage


class HomeMagpieTest(unittest.TestCase):
    def test_projection_has_only_numbers_and_rejects_bad_input(self):
        raw = dict.fromkeys(usage.FIELDS, 0)
        raw.update(period='today', since='2026-12-20T00:00:00+09:00', accounts=['secret'])
        self.assertEqual(set(usage.project(raw)), {'since', *usage.FIELDS})
        for invalid in ({'calls': True}, {'cost': float('nan')}, {'since': '2026-12-20'}, {'period': '7d'}):
            self.assertIsNone(usage.project(dict(raw, **invalid)))

    def test_sum_weights_and_partial_coverage(self):
        midnight = int(dt.datetime.now().astimezone().replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
        local = dict.fromkeys(usage.FIELDS, 0) | {'since': midnight, 'calls': 2, 'timed': 2, 'ttft_ms': 100}
        remote = local | {'calls': 3, 'timed': 1, 'ttft_ms': 50}
        with patch('svcdash.magpie._discover_magpie_key', return_value=''), patch.object(usage, 'read_local', return_value=local), patch.object(usage, '_read_remote', return_value=remote) as fetch:
            result = usage.collect()
            self.assertEqual((result['calls'], result['timed'], result['ttft_ms']), (5, 3, 150))
            self.assertEqual(result['sources'], ['pve', 'grok-bot'])
            fetch.return_value = remote | {'since': midnight - 86400}
            self.assertEqual(usage.collect()['sources'], ['pve'])
            fetch.side_effect = TimeoutError()
            self.assertEqual(usage.collect()['calls'], 2)

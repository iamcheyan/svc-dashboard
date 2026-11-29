from types import SimpleNamespace
import unittest
from unittest.mock import patch

from svcdash import console_maintenance as maintenance
from svcdash.console_maintenance import SERVICE_USER


class MaintenanceTests(unittest.TestCase):
    def test_rejects_arbitrary_actions_and_unconfirmed_cleanup(self):
        with patch.object(maintenance.subprocess, 'run') as run:
            self.assertEqual(maintenance.run({'action': 'shell'}, 'zh')[0], 400)
            self.assertEqual(maintenance.run({'action': 'apt_clean', 'confirm': 1}, 'zh')[0], 400)
            run.assert_not_called()

    def test_pi_receives_only_aggregate_memory_facts_and_no_tools(self):
        metrics = {'memory': {'total': 16}, 'swap': {'total': 0}, 'kernel': 'not-in-prompt'}
        with (patch.object(maintenance, '_last_advice', 0),
              patch.object(maintenance.console_metrics, 'snapshot', return_value=metrics),
              patch.object(maintenance.os, 'geteuid', return_value=0),
              patch.object(maintenance.subprocess, 'run', return_value=SimpleNamespace(stdout='Advice')) as run):
            status, result = maintenance.run({'action': 'memory', 'prompt': 'not-in-prompt'}, 'zh')
        argv = run.call_args.args[0]
        self.assertEqual(argv[:4], ['/usr/sbin/runuser', '-u', SERVICE_USER, '--'])
        self.assertIn('--no-tools', argv)
        self.assertIn('--no-mcp', argv)
        self.assertNotIn('not-in-prompt', argv[-1])
        self.assertEqual((status, result['advice']), (200, 'Advice'))

    def test_cleanup_only_uses_fixed_apt_command(self):
        with (patch.object(maintenance, '_cache_size', side_effect=[100, 25]),
              patch.object(maintenance.subprocess, 'run') as run):
            status, result = maintenance.run({'action': 'apt_clean', 'confirm': True, 'path': '/'}, 'zh')
        self.assertEqual(run.call_args.args[0], ['/usr/bin/apt-get', '-o', 'Dir::Cache::archives=/var/cache/apt/archives/', 'clean'])
        self.assertEqual((status, result['removedBytes']), (200, 75))

import json
import subprocess
import sys
import tempfile
import os
import unittest
from unittest.mock import patch

from svcdash import machines


DATA = {'cpu_model': 'AMD Ryzen 9 5950X 16-Core Processor', 'cpu_count': 16,
        'cpu_usage': 12.5, 'mem': {'total': 100, 'percent': 50},
        'disk': {'total': 200, 'percent': 40}, 'uptime': 123,
        'sampled_at': 1700000123, 'hostname': 'secret.internal', 'path': '/home/private'}


class MachinesTest(unittest.TestCase):
    def test_allowlist_and_unknown_remote(self):
        with patch.object(machines, '_local_model', return_value=DATA['cpu_model']), \
             patch.object(machines, '_local_addresses', return_value={'lan_ip': None, 'tailscale_ip': None}):
            local, remote = machines.from_system(DATA)['machines']
        self.assertEqual(local, {'id': 'pve', 'status': 'online',
            'cpu_model': DATA['cpu_model'], 'cpu_cores': 16, 'cpu_percent': 12.5, 'loadavg': None,
            'region': 'Japan · Tokyo', 'country_code': 'JP', 'lan_ip': None, 'tailscale_ip': None,
            'memory_total': 100, 'memory_used': None, 'memory_available': None, 'memory_percent': 50,
            'swap_total': None, 'swap_used': None, 'swap_percent': None,
            'disk_total': 200, 'disk_used': None, 'disk_free': None, 'disk_percent': 40, 'uptime_seconds': 123, 'sampled_at': 1700000100})
        self.assertEqual(remote['status'], 'unknown')
        self.assertTrue(all(v is None for k, v in remote.items() if k not in ('id', 'status', 'region', 'country_code')))
        self.assertEqual(remote['region'], 'US · Ohio (AWS)')
        self.assertEqual(remote['country_code'], 'US')
        self.assertNotIn('secret', repr(local))
        self.assertNotIn('/home', repr(local))

    def test_invalid_fields_and_model(self):
        data = dict(DATA, cpu_usage=float('nan'), cpu_count=True, uptime=True,
                    mem={'total': 0, 'percent': 0}, disk={'total': 10, 'percent': 101})
        with patch.object(machines, '_local_model', return_value='Intel(R) Core(TM) secret.internal'):
            result = machines.from_system(data)['machines'][0]
        for key in ('cpu_model', 'cpu_cores', 'cpu_percent', 'memory_total',
                    'memory_percent', 'disk_percent', 'uptime_seconds'):
            self.assertIsNone(result[key])
        self.assertIsNone(machines._model('AMD Ryzen 9 5950X /home/private'))
        self.assertIsNone(machines._model('AMD Ryzen 9 5950X 100.64.1.1'))

    def test_collect_failures_and_supplied_sysinfo(self):
        with patch.object(machines.sysinfo, 'sys_info', side_effect=OSError), patch.object(machines, '_remote', return_value=None):
            self.assertEqual(machines.collect()['machines'][0]['status'], 'unknown')
        with patch.object(machines.sysinfo, 'sys_info', side_effect=AssertionError), patch.object(machines, '_read_cached_remote', return_value=DATA), patch.object(machines, '_remote', side_effect=AssertionError):
            result = machines.collect(DATA, system_supplied=True)
        self.assertEqual(result['machines'][1]['status'], 'online')
        self.assertNotIn('secret', repr(result))

    def test_expired_remote_cache_keeps_last_metrics_without_claiming_live_status(self):
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(machines, '_REMOTE_CACHE_PATH', os.path.join(tmp, 'cache.json')), \
             patch.object(machines.os.path, 'getmtime', return_value=machines.time.time() - machines._REMOTE_CACHE_TTL - 60):
            with open(machines._REMOTE_CACHE_PATH, 'w', encoding='utf-8') as cached:
                json.dump(DATA, cached)
            result = machines.collect(None, system_supplied=True)
        remote = result['machines'][1]
        self.assertEqual(remote['status'], 'unknown')
        self.assertEqual(remote['cpu_percent'], DATA['cpu_usage'])
        self.assertEqual(remote['memory_percent'], DATA['mem']['percent'])

    def test_refresh_failure_keeps_expired_remote_metrics_and_marks_offline(self):
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(machines, '_REMOTE_CACHE_PATH', os.path.join(tmp, 'cache.json')), \
             patch.object(machines.os.path, 'getmtime', return_value=machines.time.time() - machines._REMOTE_CACHE_TTL - 60), \
             patch.object(machines, '_remote', return_value=None):
            with open(machines._REMOTE_CACHE_PATH, 'w', encoding='utf-8') as cached:
                json.dump(DATA, cached)
            result = machines.collect(None, system_supplied=True, refresh_remote=True)
        remote = result['machines'][1]
        self.assertEqual(remote['status'], 'offline')
        self.assertEqual(remote['cpu_percent'], DATA['cpu_usage'])
        self.assertEqual(remote['memory_percent'], DATA['mem']['percent'])
        self.assertEqual(remote['sampled_at'], 1700000100)

    def test_history_persistence_privacy_dedup_and_bounds(self):
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(machines, '_REMOTE_HISTORY_PATH', os.path.join(tmp, 'history.json')), \
             patch.object(machines, '_REMOTE_HISTORY_LIMIT', 2), \
             patch.object(machines.time, 'time', return_value=1700000000):
            data = dict(DATA, sampled_at=1700000000, loadavg=[1.25, 2, 3], lan_ip='192.168.1.1')
            machines._record_history(data)
            machines._record_history(dict(data, cpu_usage=23))
            self.assertEqual(machines._read_history(), [{'t': 1700000000000, 'load': 1.25, 'cpu': 23, 'mem': 50}])
            with open(machines._REMOTE_HISTORY_PATH, encoding='utf-8') as f:
                raw = f.read()
            self.assertNotIn('192.168', raw)
            self.assertNotIn('secret', raw)
            self.assertEqual(os.stat(machines._REMOTE_HISTORY_PATH).st_mode & 0o777, 0o600)
            with patch.object(machines.time, 'time', return_value=1700001800):
                machines._record_history(dict(data, sampled_at=1700001800))
            with patch.object(machines.time, 'time', return_value=1700003600):
                machines._record_history(dict(data, sampled_at=1700003600))
                self.assertEqual(len(machines._read_history()), 2)
            with open(machines._REMOTE_HISTORY_PATH, 'w', encoding='utf-8') as f:
                json.dump([{'t': 1700000000000, 'load': 1, 'cpu': 2, 'ip': 'secret'},
                           {'t': 9999999999999, 'load': 1, 'cpu': 2},
                           {'t': 1700000000001, 'load': 'secret', 'cpu': 2}], f)
            self.assertEqual(machines._read_history(), [{'t': 1700000000000, 'load': 1, 'cpu': 2}])

    def test_local_history_persists_allowlisted_metrics_at_sample_time(self):
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(machines, '_LOCAL_HISTORY_PATH', os.path.join(tmp, 'pve.json')), \
             patch.object(machines.time, 'time', return_value=1700000000):
            data = dict(DATA, sampled_at=1700000000, loadavg=[1.5, 2, 3],
                        mem={'total': 100, 'percent': 40, 'swap_percent': 10})
            machines._record_local_history(data)
            self.assertEqual(machines._read_local_history(), [{'t': 1700000000000, 'cpu': 12.5, 'load': 1.5, 'mem': 40, 'swap': 10}])
            self.assertEqual(os.stat(machines._LOCAL_HISTORY_PATH).st_mode & 0o777, 0o600)
            self.assertIsNone(machines._local_history_points([{'t': 1700000000000, 'cpu': 12, 'load': 1, 'mem': 4, 'swap': 2, 'ip': 'secret'}])[0].get('ip'))

    def test_only_forced_collection_fetches_and_records(self):
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(machines, '_REMOTE_HISTORY_PATH', os.path.join(tmp, 'history.json')), \
             patch.object(machines, '_LOCAL_HISTORY_PATH', os.path.join(tmp, 'pve.json')), \
             patch.object(machines, '_REMOTE_CACHE_PATH', os.path.join(tmp, 'cache.json')), \
             patch.object(machines, '_remote', return_value=dict(DATA, loadavg=[1, 2, 3])) as remote:
            self.assertEqual(machines.collect(None, system_supplied=True)['grokChartData'], [])
            remote.assert_not_called()
            self.assertEqual(len(machines.collect(None, system_supplied=True, refresh_remote=True)['grokChartData']), 1)
            remote.assert_called_once()
            self.assertEqual(len(machines.collect(None, system_supplied=True)['grokChartData']), 1)

    def run_remote(self, output, exitcode=0):
        real_popen = subprocess.Popen
        commands = []
        def spawn(args, **kwargs):
            commands.append(args)
            return real_popen([sys.executable, '-c', 'import sys; sys.stdout.buffer.write(%r); sys.exit(%d)' % (output, exitcode)], **kwargs)
        with patch.object(machines.subprocess, 'Popen', side_effect=spawn):
            result = machines._remote()
        self.assertEqual(commands[0][:3], ['tailscale', 'ssh', 'box@grok-bot'])
        self.assertNotIn('StrictHostKeyChecking=no', repr(commands))
        return result

    def test_timeout_terminates_child(self):
        real_popen = subprocess.Popen
        children = []
        def spawn(args, **kwargs):
            child = real_popen([sys.executable, '-c', 'import time; time.sleep(10)'], **kwargs)
            children.append(child)
            return child
        with patch.object(machines, '_REMOTE_TIMEOUT', 0.1), patch.object(machines.subprocess, 'Popen', side_effect=spawn):
            self.assertIsNone(machines._remote())
        self.assertIsNotNone(children[0].poll())

    def test_remote_fixed_command_and_validation(self):
        self.assertEqual(self.run_remote(json.dumps(DATA).encode()), DATA)
        for output in (b'{}', b'not json', b'x' * 16385,
                       json.dumps(dict(DATA, cpu_usage=101)).encode(),
                       json.dumps(dict(DATA, disk={'total': 0, 'percent': 0})).encode()):
            self.assertIsNone(self.run_remote(output))
        self.assertIsNone(self.run_remote(json.dumps(DATA).encode(), 1))

    def test_remote_chart_burst_persists_and_is_preferred_by_collect(self):
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(machines, '_REMOTE_HISTORY_PATH', os.path.join(tmp, 'history.json')), \
             patch.object(machines, '_LOCAL_HISTORY_PATH', os.path.join(tmp, 'pve.json')), \
             patch.object(machines, '_REMOTE_CACHE_PATH', os.path.join(tmp, 'cache.json')):
            now_ms = int(machines.time.time() * 1000) - 60000
            burst = [{'t': now_ms + i * 1000, 'load': 1.5, 'cpu': 10.0 + i, 'mem': 35.0, 'swap': 0.0, 'secret': 'drop'}
                     for i in range(32)]
            real_popen = subprocess.Popen
            def spawn(args, **kwargs):
                return real_popen([sys.executable, '-c',
                    'import sys; sys.stdout.buffer.write(%r)' % json.dumps(burst).encode()], **kwargs)
            with patch.object(machines.subprocess, 'Popen', side_effect=spawn):
                recorded = machines.collect_remote_chart(limit=32)
            self.assertEqual(len(recorded), 32)
            self.assertNotIn('secret', recorded[0])
            collected = machines.collect(None, system_supplied=True)
            self.assertEqual(len(collected['grokChartData']), 32)
            self.assertEqual(collected['grokChartData'][1]['t'] - collected['grokChartData'][0]['t'], 1000)


if __name__ == '__main__':
    unittest.main()

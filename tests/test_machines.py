import json
import subprocess
import sys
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
        self.assertEqual(remote['region'], 'Japan · Tokyo')
        self.assertEqual(remote['country_code'], 'JP')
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
        with patch.object(machines.sysinfo, 'sys_info', side_effect=AssertionError), patch.object(machines, '_remote', return_value=DATA):
            result = machines.collect(DATA, system_supplied=True)
        self.assertEqual(result['machines'][1]['status'], 'online')
        self.assertNotIn('secret', repr(result))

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


if __name__ == '__main__':
    unittest.main()

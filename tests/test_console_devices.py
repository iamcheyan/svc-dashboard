import json
import unittest
from unittest.mock import patch
from svcdash import console_devices as devices


class ConsoleDevicesTest(unittest.TestCase):
    def test_distinct_devices_and_target_guards(self):
        source = {'Self': {'ID': 'local-id', 'HostName': 'host', 'Online': True},
                  'Peer': {'a': {'ID': 'peer-id', 'HostName': 'host', 'Online': True},
                           'b': {'ID': 'offline-id', 'HostName': 'offline', 'Online': False}}}
        with patch.object(devices, '_cache', (0, None)), patch.object(devices, '_tailscale_cmd', return_value=(0, json.dumps(source), '')):
            status, inventory = devices.inventory()
            self.assertEqual(status, 200)
            self.assertEqual({d['id'] for d in inventory['devices']}, {'local-id', 'peer-id', 'offline-id'})
            self.assertIsNone(devices.require_local('local-id'))
            self.assertEqual(devices.require_local('peer-id')[1]['code'], 'device_not_connected')
            self.assertEqual(devices.require_local('offline-id')[1]['code'], 'device_offline')
            self.assertEqual(devices.require_local(None)[0], 400)
            self.assertEqual(devices.require_local('unknown')[0], 404)

    def test_failed_inventory_never_authorizes_local(self):
        with patch.object(devices, '_cache', (0, None)), patch.object(devices, '_tailscale_cmd', return_value=(1, '', '')):
            self.assertEqual(devices.require_local('local-id')[0], 503)

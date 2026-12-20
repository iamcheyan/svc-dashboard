import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from svcdash import machine_services


class MachineServicesTest(unittest.TestCase):
    def setUp(self):
        with machine_services._TS_LOCK:
            machine_services._TS_CACHE['at'] = 0.0
            machine_services._TS_CACHE['data'] = {}

    def test_only_configured_tailnet_root_links_for_the_correct_machine(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'machine-services.json'
            with patch.object(machine_services, '_CONFIG', path), \
                 patch.object(machine_services, '_discover_tailscale_links', return_value={}):
                self.assertEqual(machine_services.links(), {})
                path.write_text(json.dumps({
                    'pve': {'magpie': 'https://pve.tailtest.ts.net:8446',
                            'tailremote': 'https://grok-bot.tailtest.ts.net:7443/',
                            'other': 'https://pve.tailtest.ts.net/'},
                    'grok-bot': {'magpie': 'https://grok-bot.tailtest.ts.net/?k=secret',
                                 'tailremote': 'https://grok-bot.tailtest.ts.net:7443/'},
                }))
                self.assertEqual(machine_services.links(), {
                    'pve': [{'id': 'magpie', 'url': 'https://pve.tailtest.ts.net:8446/'}],
                    'grok-bot': [{'id': 'tailremote', 'url': 'https://grok-bot.tailtest.ts.net:7443/'}],
                })
                path.write_text('{invalid json')
                self.assertEqual(machine_services.links(), {})

    def test_discovers_dual_pve_tailscale_instances_and_grok_bot(self):
        ip_pve = '.'.join(('100', '64', '0', '10'))
        ip_pve2 = '.'.join(('100', '64', '1', '10'))
        ip_grok = '.'.join(('100', '64', '0', '20'))
        primary_status = {
            'Self': {
                'HostName': 'pve',
                'DNSName': 'pve.tailone.ts.net.',
                'TailscaleIPs': [ip_pve, 'fd7a:115c:a1e0::1'],
            },
            'Peer': {
                'k1': {
                    'HostName': 'grok-bot',
                    'DNSName': 'grok-bot.tailone.ts.net.',
                    'TailscaleIPs': [ip_grok],
                }
            },
        }
        second_status = {
            'Self': {
                'HostName': 'pve-second',
                'DNSName': 'pve-second.tailtwo.ts.net.',
                'TailscaleIPs': [ip_pve2],
            },
        }

        def fake_read(socket_path=None):
            return second_status if socket_path else primary_status

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'machine-services.json'
            path.write_text(json.dumps({
                'pve': {'magpie': 'https://pve.tailone.ts.net:8446/'},
                'grok-bot': {'magpie': 'https://grok-bot.tailone.ts.net:8443/'},
            }))
            with patch.object(machine_services, '_CONFIG', path), \
                 patch.object(machine_services, '_read_tailscale_status', side_effect=fake_read), \
                 patch.object(machine_services.os.path, 'exists', return_value=True):
                result = machine_services.links()

        self.assertEqual([e['id'] for e in result['pve']], ['magpie', 'tailscale', 'tailscale-second'])
        self.assertEqual(result['pve'][1]['url'], f'https://login.tailscale.com/admin/machines/{ip_pve}')
        self.assertEqual(result['pve'][1]['name'], 'Tailscale · pve')
        self.assertEqual(result['pve'][2]['url'], f'https://login.tailscale.com/admin/machines/{ip_pve2}')
        self.assertEqual(result['pve'][2]['name'], 'Tailscale · pve-second')
        self.assertEqual([e['id'] for e in result['grok-bot']], ['magpie', 'tailscale'])
        self.assertEqual(result['grok-bot'][1]['url'], f'https://login.tailscale.com/admin/machines/{ip_grok}')
        self.assertEqual(result['grok-bot'][1]['name'], 'Tailscale · grok-bot')

    def test_rejects_non_serve_and_invalid_tailscale_admin_links(self):
        ip_ok = '.'.join(('100', '64', '0', '9'))
        ip_lan = '.'.join(('192', '168', '1', '1'))
        for url in ('http://pve.tailtest.ts.net/', 'https://pve.tailtest.ts.net.evil.example/',
                    'https://x@pve.tailtest.ts.net/', 'https://192.0.2.1/',
                    'https://pve.tailtest.ts.net:99999/', 'https://pve.tailtest.ts.net/#foo'):
            self.assertIsNone(machine_services._serve_url('pve', url), url)
        for bad_ts in (f'http://login.tailscale.com/admin/machines/{ip_ok}',
                       f'https://login.tailscale.com/admin/machines/{ip_lan}',
                       f'https://login.tailscale.com/admin/machines/{ip_ok}?q=1',
                       f'https://evil.example/admin/machines/{ip_ok}',
                       'https://login.tailscale.com/admin/settings'):
            self.assertIsNone(machine_services._tailscale_admin_url(bad_ts), bad_ts)
        self.assertEqual(
            machine_services._tailscale_admin_url(f'https://login.tailscale.com/admin/machines/{ip_ok}'),
            f'https://login.tailscale.com/admin/machines/{ip_ok}',
        )

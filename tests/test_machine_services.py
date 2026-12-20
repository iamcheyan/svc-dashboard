import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from svcdash import machine_services


class MachineServicesTest(unittest.TestCase):
    def test_only_configured_tailnet_root_links_for_the_correct_machine(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'machine-services.json'
            with patch.object(machine_services, '_CONFIG', path):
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

    def test_rejects_non_serve_links(self):
        for url in ('http://pve.tailtest.ts.net/', 'https://pve.tailtest.ts.net.evil.example/',
                    'https://x@pve.tailtest.ts.net/', 'https://192.0.2.1/',
                    'https://pve.tailtest.ts.net:99999/', 'https://pve.tailtest.ts.net/#foo'):
            self.assertIsNone(machine_services._serve_url('pve', url), url)

import unittest
from unittest.mock import patch

from svcdash import local_model_probe as probe, local_models
from svcdash.handler import Handler


class ModelProbeTest(unittest.TestCase):
    def test_openai_metadata_and_projection(self):
        data = {'data': [{'id': 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL',
                          'context_length': 32768, 'input_modalities': ['text', 'image'],
                          'secret': 'must not be returned'}, {'id': 'other'}]}
        with patch.object(probe, '_get', return_value=data) as get:
            row = probe.openai_models()
        get.assert_called_once_with(8002, '/v1/models')
        self.assertEqual(row, {'status': 'ready', 'models': [
            {'name': data['data'][0]['id'], 'context': 32768, 'vision': True},
            {'name': 'other', 'context': None, 'vision': None}]})

    def test_ollama_reports_residency_separately(self):
        with patch.object(probe, '_get', side_effect=[{'models': [{'name': 'one'}, {'name': 'two'}]},
                                                     {'models': [{'name': 'one', 'context_length': 4096}]}]):
            models = probe.ollama_models()['models']
        self.assertEqual([(m['name'], m['loaded'], m['context']) for m in models],
                         [('one', True, 4096), ('two', False, None)])

    def test_status_does_not_confuse_absence_timeout_or_auth(self):
        for error, expected in [(ConnectionRefusedError(), 'not_listening'),
                                (TimeoutError(), 'unavailable'), (probe.AuthRequired(), 'auth')]:
            with patch.object(probe, '_get', side_effect=error):
                self.assertEqual(probe.openai_models(), {'status': expected, 'models': []})

    def test_fleet_only_probes_enrolled_devices(self):
        local = dict(name='Local', os='linux', online=True, local=True)
        mac = dict(name='Mac', os='macOS', online=True, macReadOnly=True)
        remote = dict(name='Linux', os='linux', online=True, manageable=True,
                      id=local_models.console_remote.NODE)
        unsupported = dict(name='Other', os='windows', online=True)
        offline = dict(name='Offline', os='linux', online=False, manageable=True)
        result = {'openai': {'status': 'not_listening', 'models': []},
                  'ollama': {'status': 'not_listening', 'models': []}}
        with patch.object(local_models, '_cache', (0, None)), \
             patch.object(local_models.console_devices, 'inventory', return_value=(200, {'devices': [local, mac, remote, unsupported, offline]})), \
             patch.object(local_models, '_read_local', return_value=result) as own, \
             patch.object(local_models.console_remote, '_read_script', return_value=result) as ssh:
            status, payload = local_models.inventory()
            self.assertEqual(local_models.inventory(), (status, payload))
        self.assertEqual(status, 200)
        self.assertEqual([d['status'] for d in payload['devices']], ['empty', 'empty', 'empty', 'unsupported', 'offline'])
        own.assert_called_once()
        self.assertCountEqual([item.kwargs['mac'] for item in ssh.call_args_list], [True, False])

    def test_inventory_blocks_public_peers_and_allows_private_peers(self):
        handler = object.__new__(Handler)
        handler.client_address = ('8.8.8.8', 45000)
        handler.headers = {}
        with patch.object(handler, '_send_json') as send, patch.object(local_models, 'inventory') as collect:
            handler._handle_get('/api/extensions/local-models')
        send.assert_called_once_with(403, {'ok': False, 'code': 'origin_rejected'})
        collect.assert_not_called()

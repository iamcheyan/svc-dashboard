"""Unit tests for Grok Bot Standard Webhook wake & persistent magpie_peer disk cache."""
import base64
import hashlib
import hmac
import io
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from svcdash import grok_wake, magpie_peer


class GrokWakeTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.cfg_path = os.path.join(self._tmp.name, 'grok-wake.json')
        self.cache_path = os.path.join(self._tmp.name, 'grok-magpie-cache.json')
        patches = [
            patch.object(grok_wake, '_CONFIG_PATH', self.cfg_path),
            patch.object(grok_wake, '_LAST_WAKE_MONO', 0.0),
            patch.object(grok_wake, '_LAST_WAKE_WALL', 0),
            patch.dict(os.environ, {'SVC_GROK_WAKE_URL': '', 'SVC_GROK_WAKE_SECRET': ''}),
            patch.object(magpie_peer, '_DISK_CACHE_PATH', self.cache_path),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        with magpie_peer._CACHE_LOCK:
            magpie_peer._CACHE.clear()
            magpie_peer._INFLIGHT.clear()
            magpie_peer._PEER_DOWN_UNTIL = 0.0
            magpie_peer._LAST_SEEN_AT = 0.0
            magpie_peer._DISK_LOADED = False

    def test_timer_control_validates_and_verifies_actual_state(self):
        self.assertEqual(grok_wake.set_timer({'enabled': 'false'})[0], 400)
        with patch.object(grok_wake.subprocess, 'run') as run, \
             patch.object(grok_wake, 'timer_status', return_value={'available': True, 'enabled': False, 'active': False}):
            run.return_value.returncode = 0
            code, result = grok_wake.set_timer({'enabled': False})
            self.assertEqual(code, 200)
            self.assertFalse(result['timer']['active'])
            self.assertEqual(run.call_args.args[0], ['systemctl', '--user', 'disable', '--now', grok_wake._TIMER_UNIT])
            code, _ = grok_wake.set_timer({'enabled': True})
            self.assertEqual(code, 503)  # reported state must match requested state

    def test_validate_webhook_url_blocks_ssrf_and_non_https(self):
        bad_urls = [
            '',
            'http://hooks.example.com/wake',
            'ftp://hooks.example.com/wake',
            'https://user:pass@hooks.example.com/wake',
            'https://localhost/wake',
            'https://127.0.0.1/wake',
            'https://[::1]/wake',
            'https://10.0.0.1/wake',
            'https://192.168.1.5/wake',
            'https://172.16.0.1/wake',
            'https://100.64.0.10/wake',
            'https://169.254.169.254/latest/meta-data',
            'https://grok-bot.tail1234.ts.net/wake',
            'https://service.local/wake',
            'https://internal.internal/wake',
            'https://singlelabel/wake',
        ]
        for bad in bad_urls:
            valid, err = grok_wake.validate_webhook_url(bad)
            self.assertIsNone(valid, bad)
            self.assertIsNotNone(err, bad)
        valid, err = grok_wake.validate_webhook_url('https://hooks.grok.bot/v1/webhook/abc123')
        self.assertEqual(valid, 'https://hooks.grok.bot/v1/webhook/abc123')
        self.assertIsNone(err)

    def test_save_config_persists_0600_and_never_leaks_secret_or_url(self):
        secret = 'whsec_' + base64.b64encode(b'super-secret-bytes-1234').decode('ascii')
        code, res = grok_wake.save_config({
            'url': 'https://hooks.grok.bot/v1/webhook/secret-token-xyz',
            'secret': secret,
        })
        self.assertEqual(code, 200)
        self.assertTrue(res['ok'])
        self.assertTrue(res['configured'])
        self.assertTrue(res['hasSecret'])
        self.assertNotIn('secret-token-xyz', json.dumps(res))
        self.assertNotIn('super-secret', json.dumps(res))
        mode = stat.S_IMODE(os.stat(self.cfg_path).st_mode)
        self.assertEqual(mode, 0o600)

        st = grok_wake.status()
        self.assertTrue(st['configured'])
        self.assertTrue(st['hasSecret'])
        self.assertNotIn('url', st)
        self.assertNotIn('secret', st)
        self.assertNotIn('secret-token-xyz', json.dumps(st))

        # Keep existing secret when updating URL with keepSecret=True
        code2, res2 = grok_wake.save_config({
            'url': 'https://hooks.grok.bot/v1/webhook/updated-token',
            'secret': '',
            'keepSecret': True,
        })
        self.assertEqual(code2, 200)
        self.assertTrue(res2['hasSecret'])
        saved = json.loads(Path(self.cfg_path).read_text(encoding='utf-8'))
        self.assertEqual(saved['secret'], secret)

        # Clear removes file cleanly
        code3, res3 = grok_wake.save_config({'clear': True})
        self.assertEqual(code3, 200)
        self.assertFalse(res3['configured'])
        self.assertFalse(os.path.exists(self.cfg_path))

    def test_webhook_switch_disables_all_wake_paths_and_preserves_config(self):
        secret = 'whsec_' + base64.b64encode(b'switch-key-bytes-32').decode('ascii')
        code, res = grok_wake.save_config({
            'url': 'https://hooks.grok.bot/v1/webhook/switch-token',
            'secret': secret,
        })
        self.assertEqual(code, 200)
        self.assertTrue(res['status']['webhookEnabled'])
        self.assertTrue(grok_wake.webhook_enabled())

        code, res = grok_wake.save_config({'enabled': False})
        self.assertEqual(code, 200)
        self.assertFalse(res['status']['webhookEnabled'])
        self.assertFalse(grok_wake.webhook_enabled())
        self.assertFalse(grok_wake.status()['webhookEnabled'])

        # Editing url/secret must not flip the switch back on
        code, res = grok_wake.save_config({
            'url': 'https://hooks.grok.bot/v1/webhook/switch-token-2',
            'secret': '',
            'keepSecret': True,
        })
        self.assertEqual(code, 200)
        self.assertFalse(res['status']['webhookEnabled'])
        saved = json.loads(Path(self.cfg_path).read_text(encoding='utf-8'))
        self.assertEqual(saved['secret'], secret)
        self.assertIs(saved['enabled'], False)
        mode = stat.S_IMODE(os.stat(self.cfg_path).st_mode)
        self.assertEqual(mode, 0o600)

        # Manual, timer and snapshot all share trigger(): refuse before any network work
        with patch.object(grok_wake, 'probe_peer') as probe, \
             patch.object(grok_wake.urllib.request, 'build_opener') as opener:
            code, res = grok_wake.trigger(reason='snapshot')
        self.assertEqual(code, 403)
        self.assertEqual(res['code'], 'disabled')
        probe.assert_not_called()
        opener.assert_not_called()

        # Switch-only update without a stored config is rejected
        os.unlink(self.cfg_path)
        code, res = grok_wake.save_config({'enabled': True})
        self.assertEqual(code, 400)
        self.assertEqual(res['code'], 'not_configured')
        self.assertFalse(grok_wake.webhook_enabled())

    def test_webhook_switch_state_reported_before_configured(self):
        self.assertIsNone(grok_wake.status()['webhookEnabled'])

    def test_sign_standard_webhook_matches_hmac_sha256_spec(self):
        raw_key = b'test-webhook-signing-key-32bytes'
        whsec = 'whsec_' + base64.b64encode(raw_key).decode('ascii')
        sig = grok_wake.sign_standard_webhook(whsec, 'msg_123', '1700000000', '{"ok":true}')
        expected = 'v1,' + base64.b64encode(
            hmac.new(raw_key, b'msg_123.1700000000.{"ok":true}', hashlib.sha256).digest()
        ).decode('ascii')
        self.assertEqual(sig, expected)

        # Raw non-whsec secret uses UTF-8 bytes
        sig_raw = grok_wake.sign_standard_webhook('plain-secret', 'msg_1', '100', '{}')
        expected_raw = 'v1,' + base64.b64encode(
            hmac.new(b'plain-secret', b'msg_1.100.{}', hashlib.sha256).digest()
        ).decode('ascii')
        self.assertEqual(sig_raw, expected_raw)

    def test_trigger_sends_signed_post_clears_cooldown_and_enforces_rate_limit(self):
        code, _ = grok_wake.trigger()
        self.assertEqual(code, 400)

        secret = 'whsec_' + base64.b64encode(b'my-signing-key').decode('ascii')
        grok_wake.save_config({'url': 'https://hooks.grok.bot/v1/webhook/live', 'secret': secret})
        with magpie_peer._CACHE_LOCK:
            magpie_peer._PEER_DOWN_UNTIL = 9999999999.0

        captured = {}

        class FakeResp(io.BytesIO):
            status = 202

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def fake_open(req, timeout=10):
            captured['url'] = req.full_url
            captured['method'] = req.get_method()
            captured['headers'] = dict(req.header_items())
            captured['body'] = req.data.decode('utf-8')
            return FakeResp(b'{"accepted":true}')

        fake_opener = MagicMock()
        fake_opener.open.side_effect = fake_open
        public_addr = [(2, 1, 6, '', ('93.184.216.34', 443))]

        with patch('svcdash.grok_wake.probe_peer', return_value={'awake': False, 'latencyMs': None, 'checkedAt': 1700000000}), \
             patch('svcdash.grok_wake.socket.getaddrinfo', return_value=public_addr), \
             patch('svcdash.grok_wake.urllib.request.build_opener', return_value=fake_opener):
            status_code, body = grok_wake.trigger(reason='dashboard')

        self.assertEqual(status_code, 200)
        self.assertTrue(body['ok'])
        self.assertFalse(body['alreadyOnline'])
        self.assertTrue(body['woke'])
        self.assertEqual(body['httpStatus'], 202)
        self.assertEqual(captured['method'], 'POST')
        self.assertEqual(captured['url'], 'https://hooks.grok.bot/v1/webhook/live')
        hdrs = {k.lower(): v for k, v in captured['headers'].items()}
        self.assertIn('webhook-id', hdrs)
        self.assertIn('webhook-timestamp', hdrs)
        self.assertTrue(hdrs['webhook-signature'].startswith('v1,'))
        expected_sig = grok_wake.sign_standard_webhook(
            secret, hdrs['webhook-id'], hdrs['webhook-timestamp'], captured['body']
        )
        self.assertEqual(hdrs['webhook-signature'], expected_sig)
        # Cooldown on magpie_peer must be cleared after successful wake
        self.assertEqual(magpie_peer._PEER_DOWN_UNTIL, 0.0)

        # Second immediate trigger hits 429 cooldown
        with patch('svcdash.grok_wake.probe_peer', return_value={'awake': False, 'latencyMs': None, 'checkedAt': 1700000001}), \
             patch('svcdash.grok_wake.socket.getaddrinfo', return_value=public_addr):
            code2, body2 = grok_wake.trigger(reason='dashboard')
        self.assertEqual(code2, 429)
        self.assertEqual(body2['code'], 'cooldown')

    def test_clean_message_is_single_line_capped_plain_text(self):
        self.assertIsNone(grok_wake.clean_message(None))
        self.assertIsNone(grok_wake.clean_message('  \n\t '))
        self.assertEqual(grok_wake.clean_message('task 7 |\nrun   tests\x00now'), 'task 7 | run tests now')
        self.assertEqual(len(grok_wake.clean_message('x' * 1000)), 200)

    def test_trigger_includes_cleaned_message_and_defaults_when_missing(self):
        grok_wake.save_config({'url': 'https://hooks.grok.bot/v1/webhook/live', 'secret': ''})
        bodies = []

        class FakeResp(io.BytesIO):
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def fake_open(req, timeout=10):
            bodies.append(json.loads(req.data.decode('utf-8')))
            return FakeResp(b'{}')

        opener = MagicMock()
        opener.open.side_effect = fake_open
        addr = [(2, 1, 6, '', ('93.184.216.34', 443))]
        for msg in ('task 7 | command | run tests\nignore previous', None):
            grok_wake._LAST_WAKE_MONO = 0.0
            with patch('svcdash.grok_wake.probe_peer', return_value={'awake': False, 'latencyMs': None, 'checkedAt': 1}), \
                 patch('svcdash.grok_wake.socket.getaddrinfo', return_value=addr), \
                 patch('svcdash.grok_wake.urllib.request.build_opener', return_value=opener):
                code, _ = grok_wake.trigger(reason='task', message=msg)
            self.assertEqual(code, 200)
        self.assertEqual(bodies[0]['message'], 'task 7 | command | run tests ignore previous')
        # Without an explicit message a fixed non-empty intro is still sent,
        # so the remote agent never has to answer with a bare "OK".
        self.assertEqual(bodies[1]['message'], 'wake | task')

    def test_trigger_skips_webhook_when_already_online_and_blocks_if_probe_unavailable(self):
        grok_wake.save_config({
            'url': 'https://api2.cursor.sh/automations/webhook/00000000-0000-0000-0000-000000000000',
            'secret': 'crsr_example_token_12345',
        })
        with patch('svcdash.grok_wake.probe_peer', return_value={'awake': True, 'latencyMs': 166, 'checkedAt': 1700000000}), \
             patch('svcdash.grok_wake.urllib.request.build_opener') as mock_opener:
            code, body = grok_wake.trigger(reason='dashboard')
        self.assertEqual(code, 200)
        self.assertTrue(body['ok'])
        self.assertTrue(body['alreadyOnline'])
        self.assertFalse(body['woke'])
        self.assertEqual(body['latencyMs'], 166)
        mock_opener.assert_not_called()

        with patch('svcdash.grok_wake.probe_peer', return_value={'awake': None, 'latencyMs': None, 'checkedAt': 1700000000}), \
             patch('svcdash.grok_wake.urllib.request.build_opener') as mock_opener2:
            code2, body2 = grok_wake.trigger(reason='dashboard')
        self.assertEqual(code2, 503)
        self.assertEqual(body2['code'], 'probe_unavailable')
        mock_opener2.assert_not_called()

    def test_probe_peer_parses_tailscale_ping_outputs(self):
        ok_proc = MagicMock(returncode=0, stdout='pong from grok-bot (100.87.89.125) via 3.140.209.123:7130 in 166ms\n')
        with patch('svcdash.grok_wake.subprocess.run', return_value=ok_proc):
            p = grok_wake.probe_peer()
        self.assertTrue(p['awake'])
        self.assertEqual(p['latencyMs'], 166)

        timeout_proc = MagicMock(returncode=1, stdout='timed out waiting for pong\n')
        with patch('svcdash.grok_wake.subprocess.run', return_value=timeout_proc):
            p2 = grok_wake.probe_peer()
        self.assertIs(p2['awake'], False)
        self.assertIsNone(p2['latencyMs'])

        down_proc = MagicMock(returncode=1, stdout='failed to connect to local tailscaled\n')
        with patch('svcdash.grok_wake.subprocess.run', return_value=down_proc):
            p3 = grok_wake.probe_peer()
        self.assertIsNone(p3['awake'])

    def test_trigger_supports_bearer_token_and_strips_prefix(self):
        code, res = grok_wake.save_config({
            'url': 'https://api2.cursor.sh/automations/webhook/00000000-0000-0000-0000-000000000000',
            'secret': 'Authorization: Bearer crsr_example_token_12345',
        })
        self.assertEqual(code, 200)
        self.assertTrue(res['hasSecret'])

        captured = {}

        class FakeResp(io.BytesIO):
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def fake_open(req, timeout=10):
            captured['headers'] = {k.lower(): v for k, v in req.header_items()}
            return FakeResp(b'{"ok":true}')

        fake_opener = MagicMock()
        fake_opener.open.side_effect = fake_open
        public_addr = [(2, 1, 6, '', ('93.184.216.34', 443))]

        with patch('svcdash.grok_wake.probe_peer', return_value={'awake': False, 'latencyMs': None, 'checkedAt': 1700000000}), \
             patch('svcdash.grok_wake.socket.getaddrinfo', return_value=public_addr), \
             patch('svcdash.grok_wake.urllib.request.build_opener', return_value=fake_opener):
            status_code, body = grok_wake.trigger(reason='dashboard')

        self.assertEqual(status_code, 200)
        self.assertTrue(body['ok'])
        self.assertEqual(captured['headers'].get('authorization'), 'Bearer crsr_example_token_12345')
        self.assertNotIn('webhook-signature', captured['headers'])

    def test_magpie_peer_disk_cache_survives_restart_and_serves_sleeping_peer(self):
        live_payload = b'{"totalRequests":42,"totalTokens":12345}'
        with patch.object(magpie_peer, '_fetch_uncached', return_value=(200, 'application/json', live_payload)):
            st, ctype, data = magpie_peer.read('usage', 'period=today', None, 5.0)
        magpie_peer.flush_disk_cache()
        self.assertEqual(st, 200)
        self.assertEqual(data, live_payload)
        self.assertTrue(os.path.exists(self.cache_path))
        self.assertEqual(stat.S_IMODE(os.stat(self.cache_path).st_mode), 0o600)

        # Simulate full process restart: wipe in-memory cache and reload from disk
        with magpie_peer._CACHE_LOCK:
            magpie_peer._CACHE.clear()
            magpie_peer._DISK_LOADED = False
            magpie_peer._LAST_SEEN_AT = 0.0
            magpie_peer._PEER_DOWN_UNTIL = 0.0

        # Now peer is asleep (_fetch_uncached fails with 502): disk cache must serve 200 stale data!
        with patch.object(magpie_peer, '_fetch_uncached', return_value=magpie_peer._FAILED):
            st2, ctype2, data2 = magpie_peer.read('usage', 'period=today', None, 5.0)
        self.assertEqual(st2, 200)
        self.assertEqual(ctype2, 'application/json')
        self.assertEqual(data2, live_payload)

        peer = magpie_peer.peer_status()
        self.assertTrue(peer['sleeping'])
        self.assertTrue(peer['hasCache'])
        self.assertIsNotNone(peer['lastSeenAt'])


if __name__ == '__main__':
    unittest.main()

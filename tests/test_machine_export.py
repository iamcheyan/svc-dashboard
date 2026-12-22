import gzip
import json
import os
from pathlib import Path
import tempfile
import unittest
from contextlib import ExitStack
from unittest.mock import patch

from svcdash import export, repos
from svcdash.privacy import red


class MachineExportTest(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.dest = root / 'output'
        self.state = root / 'state'
        self.private_ip = '.'.join(('10', '1', '2', '3'))
        self.other_private_ip = '.'.join(('100', '100', '2', '3'))
        self.synthetic_secret = 'sk-' + 'a' * 32
        self.lan_ip = '.'.join(('192', '168', '1', '2'))
        self.nas_path = '/'.join(('', 'data', 'NAS', 'private'))
        self.nas_root = '/'.join(('', 'data', 'NAS'))
        stack.enter_context(patch.dict(os.environ, {'SVC_DASHBOARD_STATIC_STATE': str(self.state)}))
        stack.enter_context(patch('svcdash.console_desktop.blurred_preview', return_value=None))
        self.services = stack.enter_context(patch.object(export.procscan, 'gather', return_value=[{
            'name': 'test-service', 'port': 80, 'ip': self.private_ip, 'cmdline': 'sensitive command',
            'cwd': self.nas_path,
        }]))
        self.system = stack.enter_context(patch.object(export.sysinfo, 'sys_info', return_value={
            'cpu_usage': 2, 'test': self.synthetic_secret + ' ' + self.nas_path + ' ' + self.other_private_ip,
        }))
        stack.enter_context(patch.object(export.machines, '_REMOTE_CACHE_PATH', str(root / 'remote.json')))
        stack.enter_context(patch.object(export.machines, '_REMOTE_HISTORY_PATH', str(root / 'remote-history.json')))
        stack.enter_context(patch('svcdash.grok_wake._CONFIG_PATH', str(root / 'grok-wake.json')))
        self.home_usage = stack.enter_context(patch('svcdash.home_magpie.collect', return_value={'ok': False}))
        self.remote_machine = stack.enter_context(patch.object(export.machines, '_remote', return_value=None))
        stack.enter_context(patch.object(export, '_machine_chart_history', return_value=[{'t': 1000, 'cpu': 5}]))
        stack.enter_context(patch.object(export, '_remote_chart_history', return_value=[]))
        stack.enter_context(patch.object(export.goals, 'scan_goals', return_value=[]))
        stack.enter_context(patch.object(export.goals, 'parse_completed_goals', return_value=[]))
        stack.enter_context(patch.object(export.goals, 'parse_watchdog_events', return_value=[{
            'kind': 'commit', 'ts': 1, 'time': '', 'gid': '', 'name': '', 'text': 'private commit',
        }]))
        stack.enter_context(patch.object(export.repos, 'parse_repo_commits', side_effect=AssertionError('GitHub read')))
        self.repo_stats = stack.enter_context(patch.object(export.repos, 'repo_stats', return_value={'repos': []}))
        stack.enter_context(patch.object(export.tasks, 'scan_tasks', return_value=[]))
        stack.enter_context(patch.object(export.agents, 'scan_tmux_full', return_value={
            'panes': [{'preview': ['private terminal']}],
        }))
        stack.enter_context(patch.object(export, 'tools_conf', return_value={'hosts': {'lan': self.lan_ip}}))
        stack.enter_context(patch('svcdash.runtimes.scan_runtimes', return_value={}))
        stack.enter_context(patch('svcdash.runtimes.REGISTRY', []))
        stack.enter_context(patch('svcdash.runtimes.refresh_quota'))
        stack.enter_context(patch('svcdash.runtimes.quota_snapshot', return_value={'running': False, 'providers': {}}))
        stack.enter_context(patch('svcdash.magpie.get_magpie_usage', return_value={'ok': True, 'calls': 1}))
        stack.enter_context(patch('svcdash.magpie.get_magpie_routing', return_value={'ok': True, 'routes': []}))
        stack.enter_context(patch('svcdash.magpie.get_magpie_providers', return_value={'ok': True, 'providers': []}))
        self.inventory = stack.enter_context(patch.object(export, 'public_inventory', return_value=(200, {
            'ok': True, 'nodes': [], 'sampledAt': 1796033821,
        })))
        self.pve = stack.enter_context(patch('svcdash.pve.get_pve_vms', return_value={'ok': True, 'vms': []}))
        self.native = stack.enter_context(patch('svcdash.magpie_native.public_snapshot', return_value={
            'trace': {'routes': []}, 'groups': {'groups': []}, 'usage': {}, 'homeQuotas': [],
        }))
        stack.enter_context(patch.object(export, '_start_native_magpie_process', return_value=object()))
        stack.enter_context(patch.object(export, '_wait_native_magpie_process', side_effect=lambda job, timeout: self.native()))
        stack.enter_context(patch('svcdash.magpie_native.public_home_quotas', return_value=[{'label': 'test'}]))
        stack.enter_context(patch('svcdash.masking_snapshot.collect', return_value={'sampledAt': 1796050000, 'periods': {}}))
        self.catalog = stack.enter_context(patch('svcdash.extension_snapshot.collect', return_value={
            'ok': True, 'sampledAt': 1796033821, 'agents': [], 'mcp': [], 'skills': [],
            'hidden': {'mcp': 0, 'skills': 0}, 'skillUsage': {},
        }))

    def test_export_retains_previous_remote_card_when_no_remote_cache_exists(self):
        old_card = {
            'id': 'grok-bot', 'status': 'online', 'cpu_model': 'AMD EPYC', 'cpu_cores': 16,
            'cpu_percent': 42, 'memory_total': 100, 'memory_used': 70, 'memory_percent': 70,
            'disk_total': 200, 'disk_used': 80, 'disk_percent': 40,
            'uptime_seconds': 86400, 'sampled_at': 1700000100, 'region': 'US · Ohio (AWS)',
            'country_code': 'US', 'lan_ip': None, 'tailscale_ip': None,
        }
        previous = {'ok': True, 'pages': {'en': {'machinesData': {'machines': [old_card]}}}}
        def read_previous(dest, filename, previous_data_dir=None):
            return previous if filename == 'machine.json' else None
        with patch.object(export, '_read_previous_json', side_effect=read_previous):
            export.export_machine_snapshot(self.dest)
        for page in self.read('machine.json')['pages'].values():
            remote = next(m for m in page['machinesData']['machines'] if m['id'] == 'grok-bot')
            self.assertEqual(remote['status'], 'unknown')
            self.assertEqual(remote['cpu_percent'], 42)
            self.assertEqual(remote['memory_used'], 70)
            self.assertEqual(remote['sampled_at'], 1700000100)

    def test_blurred_tailremote_preview_is_saved_as_a_separate_image(self):
        image = b'\xff\xd8' + b'jpeg-preview' + b'\xff\xd9'
        with patch('svcdash.console_desktop.blurred_preview', return_value=image):
            export.export_machine_snapshot(self.dest)
        self.assertEqual((self.dest / 'tailremote-preview.jpg').read_bytes(), image)

    def test_machine_cards_export_collects_and_projects_remote(self):
        self.remote_machine.return_value = {'cpu_model': 'AMD EPYC 7763', 'cpu_count': 64,
            'cpu_usage': 12, 'mem': {'total': 100, 'percent': 40},
            'disk': {'total': 200, 'percent': 50}, 'uptime': 123,
            'sampled_at': 1700000123, 'hostname': 'private-host', 'path': '/home/private'}
        export.export_machine_snapshot(self.dest)
        self.remote_machine.assert_called_once()
        for page in self.read('machine.json')['pages'].values():
            remote = page['machinesData']['machines'][1]
            self.assertEqual(remote['status'], 'online')
            self.assertEqual(remote['cpu_cores'], 64)
            self.assertEqual(remote['sampled_at'], 1700000100)
            self.assertNotIn('private', repr(remote))

    def test_update_status_is_a_small_read_only_machine_page_projection(self):
        raw = {'state': 'ready', 'current': '0.1.1', 'latest': '0.1.2',
               'notes': 'private release notes', 'url': 'https://example.invalid/private'}
        with patch('svcdash.magpie_update._request', return_value=raw) as upstream:
            from svcdash import magpie_update
            with patch.object(magpie_update, '_cached', None), patch.object(magpie_update, '_starting', False):
                export.export_machine_snapshot(self.dest)
        machine = self.read('machine.json')
        for page in machine['pages'].values():
            self.assertEqual(page['magpieUpdate'], {'available': True, 'current': '0.1.1',
                                                   'latest': '0.1.2', 'state': 'ready'})
        self.assertNotIn('private release notes', (self.dest / 'machine.json').read_text())
        upstream.assert_called_once_with('GET', 'update')

    def test_recent_masking_rows_are_exported_only_from_fresh_projected_trace(self):
        snapshot = self.native.return_value
        rows = [{'minute': 1796049480, 'agent': 'pi', 'provider': 'opencode-go', 'count': 4, 'kinds': ['secret']}]
        snapshot['maskingRecent'] = rows
        export.export_machine_snapshot(self.dest)
        published = self.read('magpie.json')['snapshot']
        self.assertEqual(published['masking']['recent'], rows)
        self.assertNotIn('maskingRecent', published)
        snapshot.update(stale=True, maskingRecent=rows)
        export.export_machine_snapshot(self.dest)
        self.assertNotIn('recent', self.read('magpie.json')['snapshot']['masking'])
        snapshot.update(stale=False, maskingRecent=[dict(rows[0], key='not-for-publication')])
        export.export_machine_snapshot(self.dest)
        published = self.read('magpie.json')['snapshot']
        self.assertNotIn('maskingRecent', published)
        self.assertNotIn('masking', published)

    def test_magpie_export_scrubs_credential_shaped_strings_before_the_gate(self):
        from svcdash.privacy import scan_for_secrets
        fake = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'
        self.native.return_value['trace']['routes'] = [{
            'id': 1, 'time': '2026-12-01T08:00:00+09:00', 'done': True,
            'agent': 'pi', 'provider': 'codex', 'callerKeyName': fake, 'tokens': 10,
        }]
        with patch('svcdash.masking_snapshot.collect', return_value={'sampledAt': 1796050000, 'periods': {}}):
            export.export_machine_snapshot(self.dest)
        text = (self.dest / 'magpie.json').read_text()
        self.assertNotIn(fake, text)
        self.assertEqual(scan_for_secrets(text), [])
        self.assertEqual(self.read('magpie.json')['snapshot']['trace']['routes'][0]['tokens'], 10)

    def test_magpie_collector_keeps_a_floor_after_a_slow_earlier_stage(self):
        self.assertEqual(export._magpie_wait_budget(0), export.MAGPIE_BUDGET_SECONDS)
        self.assertEqual(export._magpie_wait_budget(97), export.MAGPIE_MIN_WAIT_SECONDS)
        self.assertEqual(export._magpie_wait_budget(120), export.MAGPIE_MIN_WAIT_SECONDS)
        self.assertLess(export._magpie_wait_budget(60), export._magpie_wait_budget(30))
        self.assertGreater(export.MAGPIE_MIN_WAIT_SECONDS, 0)

    def test_magpie_collector_starts_before_the_slow_system_scan(self):
        order = []
        real_system = export.sysinfo.sys_info
        with patch.object(export, '_start_native_magpie_process', side_effect=lambda: (order.append('magpie'), object())[1]), \
             patch.object(export.sysinfo, 'sys_info', side_effect=lambda: (order.append('sysinfo'), real_system())[1]):
            export.export_machine_snapshot(self.dest)
        self.assertLess(order.index('magpie'), order.index('sysinfo'))

    def test_degenerate_native_cache_is_not_reused(self):
        degenerate = {'usage': {'today': {'calls': None}}, 'trace': {'routes': [{'id': 1}]}}
        with patch('svcdash.magpie.read_public_cache', return_value=degenerate), \
             patch.object(export.os.path, 'getmtime', return_value=export.time.time()):
            self.assertIsNone(export._reusable_native_magpie())

    def test_empty_native_allowances_fall_back_to_the_live_projection(self):
        self.native.return_value['homeQuotas'] = []
        export.export_machine_snapshot(self.dest)
        page = self.read('machine.json')['pages']['en']
        self.assertEqual(page['homeQuotas'], [{'label': 'test'}])

    def test_recent_masking_is_rebuilt_from_trace_when_a_cache_lacks_it(self):
        self.native.return_value['trace']['routes'] = [
            {'id': 1, 'time': '2026-12-02T08:00:00+09:00', 'done': True,
             'agent': 'pi', 'provider': 'codex', 'masked': {'n': 3, 'distinct': 1}},
        ]
        with patch('svcdash.masking_snapshot.collect', return_value={'sampledAt': 1796166000, 'periods': {}}):
            export.export_machine_snapshot(self.dest)
        recent = self.read('magpie.json')['snapshot']['masking']['recent']
        self.assertEqual(len(recent), 1)
        self.assertEqual(recent[0]['count'], 3)

    def test_missing_magpie_periods_are_unavailable_even_with_last_24_hours(self):
        self.native.return_value['usage'] = {
            'today': {'calls': 12}, 'last:24h': {'period': 'last:24h', 'calls': 24},
        }
        export.export_machine_snapshot(self.dest)
        periods = self.read('machine.json')['pages']['en']['magpieUsagePeriods']
        self.assertEqual(periods['today']['calls'], 12)
        for period in ('7d', '30d', 'all'):
            with self.subTest(period=period):
                self.assertEqual(periods[period], {'ok': False})

    def test_partial_magpie_refresh_retains_only_valid_previous_periods(self):
        self.native.return_value['usage'] = {
            'today': {'calls': 12}, '7d': {'period': '7d', 'calls': 70},
            '30d': {'period': '30d', 'calls': 300}, 'all': {'calls': 500},
        }
        export.export_machine_snapshot(self.dest)
        # Seed a legacy projection where the exporter had substituted last:24h.
        previous = self.read('machine.json')
        for page in previous['pages'].values():
            page['magpieUsagePeriods']['all'] = {'ok': True, 'period': 'last:24h', 'calls': 24}
        (self.dest / 'machine.json').write_text(json.dumps(previous))
        self.native.return_value['usage'] = {
            'today': {'calls': 13}, 'last:24h': {'calls': 25},
            '30d': {'ok': False, 'calls': 999}, 'all': {'ok': True, 'calls': None},
        }
        export.export_machine_snapshot(self.dest)
        for page in self.read('machine.json')['pages'].values():
            periods = page['magpieUsagePeriods']
            self.assertEqual(periods['today'], {'ok': True, 'calls': 13})
            self.assertEqual(page['magpieUsage'], periods['today'])
            self.assertEqual(periods['7d'], {'ok': True, 'period': '7d', 'calls': 70, 'stale': True})
            self.assertEqual(periods['30d'], {'ok': True, 'period': '30d', 'calls': 300, 'stale': True})
            self.assertEqual(periods['all'], {'ok': False})

    def test_routing_uses_trace_sample_time_when_usage_is_missing(self):
        self.native.return_value['trace'] = {
            'now': '2026-12-02T08:00:00.123456+09:00', 'routes': [{'id': 1, 'done': True}],
        }
        with patch.object(export.time, 'time', return_value=1796169600):
            export.export_machine_snapshot(self.dest)
        machine = self.read('machine.json')
        routing = machine['pages']['en']['magpieRouting']
        self.assertEqual(routing['fetched_at'], 1796166000)
        self.assertNotEqual(routing['fetched_at'], machine['generated_at'])
        self.assertFalse(routing.get('stale', False))
        self.assertEqual(routing['routes'], [{'id': 1, 'done': True}])

    def test_routing_preserves_native_stale_marker_and_retained_sample_time(self):
        self.native.return_value.update(
            stale=True, trace={'now': '2026-12-01T23:00:00Z', 'routes': [{'id': 1, 'done': True}]},
            usage={'today': {'calls': 12}},
        )
        export.export_machine_snapshot(self.dest)
        first_page = self.read('machine.json')['pages']['en']
        self.assertEqual(first_page['magpieRouting']['fetched_at'], 1796166000)
        self.assertTrue(first_page['magpieRouting']['stale'])
        self.assertTrue(first_page['magpieUsage']['stale'])
        self.native.return_value = {'usage': {'today': {'calls': 13}}}
        export.export_machine_snapshot(self.dest)
        self.assertEqual(self.read('machine.json')['pages']['en']['magpieRouting'], first_page['magpieRouting'])

    def test_unfinished_routing_reuses_last_completed_sample(self):
        previous_time = '2026-12-02T08:00:00+09:00'
        self.native.return_value['usage'] = {'today': {'calls': 12}}
        self.native.return_value['trace'] = {
            'now': previous_time,
            'routes': [{'seq': 7, 'done': True, 'served': 'prior-model', 'time': previous_time}],
        }
        export.export_machine_snapshot(self.dest)
        previous = self.read('machine.json')['pages']['en']['magpieRouting']
        self.native.return_value['trace'] = {
            'now': '2026-12-02T09:00:00+09:00',
            'routes': [{'seq': 8, 'done': False, 'served': '', 'time': '2026-12-02T09:00:00+09:00'}],
        }
        export.export_machine_snapshot(self.dest)
        current = self.read('machine.json')['pages']['en']['magpieRouting']
        self.assertEqual(current['routes'], previous['routes'])
        self.assertEqual(current['fetched_at'], previous['fetched_at'])
        self.assertTrue(current['stale'])

    def test_invalid_trace_sample_time_is_not_published(self):
        for value in ('garbage', '2026-12-01T23:00:00', None):
            with self.subTest(value=value):
                summary = export._magpie_summary_from_native({'trace': {
                    'now': value, 'time': 1796169600, 'routes': [],
                }})
                self.assertIsNone(summary['routing'].get('fetched_at'))

    def test_empty_magpie_summary_keeps_previous_pages_instead_of_zeroes(self):
        self.native.return_value['usage'] = {'today': {'ok': True, 'calls': None}}
        self.native.return_value['trace'] = {'routes': []}
        export.export_machine_snapshot(self.dest)
        page = self.read('machine.json')['pages']['en']
        self.assertNotEqual(page.get('magpieUsage', {}).get('ok'), True)
        self.assertNotEqual(page['magpieUsagePeriods']['today'].get('ok'), True)

    def test_empty_summary_keeps_the_previous_populated_page(self):
        self.native.return_value['usage'] = {'today': {'ok': True, 'calls': 42}}
        export.export_machine_snapshot(self.dest)
        self.assertEqual(self.read('machine.json')['pages']['en']['magpieUsage']['calls'], 42)
        self.native.return_value['usage'] = {'today': {'ok': True, 'calls': None}}
        self.native.return_value['trace'] = {'routes': []}
        export.export_machine_snapshot(self.dest)
        page = self.read('machine.json')['pages']['en']
        self.assertEqual(page['magpieUsage']['calls'], 42, 'the previous counts must survive')
        self.assertTrue(page['magpieUsage'].get('stale'))

    def read(self, name):
        return json.loads((self.dest / name).read_bytes())

    def test_exports_only_machine_fields_and_localized_placeholders(self):
        export.export_machine_snapshot(self.dest)
        result = self.read('machine.json')
        self.assertTrue(result['ok'])
        self.assertIsInstance(result['generated_at'], int)
        self.assertEqual(set(result['pages']), {'zh', 'en', 'ja'})
        expected = {'ok', 'generated_at', 'pages', 'chartData', 'grokChartData', 'pveChartData', 'extensionCatalog'}
        if isinstance(result.get('workbenchSnapshot'), dict):
            expected.add('workbenchSnapshot')
        self.assertEqual(set(result), expected)
        catalog = result['extensionCatalog']
        self.assertTrue(catalog['ok'])
        self.assertEqual(catalog, self.catalog.return_value)
        self.assertNotIn('/home/', json.dumps(catalog))
        self.services.assert_called_once()
        self.repo_stats.assert_called_once_with(cached_only=True)
        for lang, page in result['pages'].items():
            self.assertTrue(set(page).isdisjoint({'pullrequests', 'githubContributions', 'chezmoiIssues', 'thTasks', 'activity'}))
            self.assertEqual(page['goalsData']['events'], [])
            self.assertEqual(page['apiData']['services'][0]['cmdline'], red('cmd', lang))
            self.assertFalse(page['magpieUsagePeriods']['today'].get('ok'))
            self.assertIn(red('term', lang), page['tmuxData']['panes'][0]['preview'][0])
            self.assertEqual(page['tl']['hosts']['lan'], '192.168.*.*')
        text = (self.dest / 'machine.json').read_text()
        for private in ('sensitive command', 'private terminal', self.synthetic_secret, self.nas_root, self.other_private_ip, self.private_ip):
            self.assertNotIn(private, text)
        self.assertTrue(self.read('magpie.json')['ok'])

    def test_unavailable_extensions_inventory_keeps_previous_public_sample(self):
        previous = {'ok': True, 'nodes': [{'name': 'Node 1', 'tools': []}], 'sampledAt': 1796033821}
        self.inventory.return_value = (200, previous)
        export.export_machine_snapshot(self.dest)
        self.inventory.return_value = (503, {'ok': False})
        export.export_machine_snapshot(self.dest)
        for page in self.read('machine.json')['pages'].values():
            self.assertEqual(page['extensionsData'], previous)

    def test_repository_names_and_authors_mask_local_identity(self):
        source = {'repos': [{'name': 'example-owner/rime', 'path': '~/development/example-owner/rime',
                             'last': {'author': 'example-owner'}, 'commits': 12}]}
        for lang in ('zh', 'en', 'ja'):
            result = export._mask_local_identities(source, ('example-owner',), lang)
            repo = result['repos'][0]
            self.assertEqual(repo['name'], red('content', lang))
            self.assertEqual(repo['path'], red('content', lang))
            self.assertEqual(repo['last']['author'], red('content', lang))
            self.assertEqual(repo['commits'], 12)

    def test_both_core_failures_abort_without_output(self):
        self.services.side_effect = OSError('private error')
        self.system.side_effect = OSError('private error')
        with self.assertRaisesRegex(RuntimeError, 'system and services'):
            export.export_machine_snapshot(self.dest)
        self.assertFalse(self.dest.exists())

    def test_reuses_previous_pve_and_magpie_fields_without_emitting_magpie(self):
        self.pve.return_value['vms'] = [{'vmid': 12, 'name': 'vm', 'ips': [self.private_ip]}]
        self.native.return_value['homeQuotas'] = [{'label': 'test'}]
        with patch('svcdash.pve.get_pve_vm_detail', return_value={'ok': False, 'updated': 1, 'rrd': []}):
            export.export_machine_snapshot(self.dest)
        self.dest = self.dest.parent / 'next-output'
        self.pve.side_effect = TimeoutError
        self.native.side_effect = TimeoutError
        export.export_machine_snapshot(self.dest)
        self.assertFalse((self.dest / 'magpie.json').exists())
        page = self.read('machine.json')['pages']['en']
        self.assertTrue(page['vmsData']['stale'])
        self.assertEqual(page['vmsData']['vms'], [{'name': 'vm', 'vmid': 12}])
        self.assertEqual(page['homeQuotas'], [{'label': 'test'}])

    def test_oversized_native_ledger_keeps_recent_rows(self):
        self.native.return_value['ledgers'] = {'today': {'rows': [
            {'time': 3, 'id': 'newest'}, {'time': 2, 'id': 'old', 'label': 'x' * 4096},
            {'time': 1, 'id': 'oldest', 'label': 'x' * 4096},
        ], 'total': 3}}
        with patch.object(export, '_MAGPIE_JSON_LIMIT', 1024):
            export.export_machine_snapshot(self.dest)
        data = (self.dest / 'magpie.json').read_bytes()
        self.assertLess(len(data), 1024)
        self.assertLess(len(gzip.compress(data)), 1024)
        self.assertEqual(self.read('magpie.json')['snapshot']['ledgers']['today']['rows'][0]['id'], 'newest')



class RepoCacheTest(unittest.TestCase):
    def test_cached_repos_never_start_a_refresh(self):
        with patch.object(repos, 'agent_repos', side_effect=AssertionError('repo discovery')), \
             patch.object(repos, '_refresh_repo_stats', side_effect=AssertionError('repo refresh')), \
             patch.object(repos, '_repo_stats_cache', {'data': {'repos': [{'name': 'test'}]}, 't': 0}):
            self.assertEqual(repos.repo_stats(cached_only=True)['repos'], [{'name': 'test'}])


class ChartExportTest(unittest.TestCase):
    def test_captures_contiguous_recording_and_retains_it_on_failure(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {'SVC_DASHBOARD_STATIC_STATE': root}):
            path = Path(root) / 'chart.json'
            previous = [{'t': 1, 'cpu': 2}]
            path.write_text(json.dumps(previous))
            sample = {'cpu_usage': 9, 'loadavg': [0.2], 'mem': {'percent': 10, 'swap_percent': 1}}
            with patch.object(export.sysinfo, 'sys_chart_info', side_effect=[{'cpu_usage': None}] + [sample] * 32), \
                 patch.object(export.time, 'time', side_effect=range(100, 132)), patch.object(export.time, 'sleep') as sleep:
                history = export._machine_chart_history()
            self.assertEqual(sleep.call_count, 32)
            self.assertEqual(len(history), 32)
            self.assertEqual([p['t'] for p in history], list(range(100000, 132000, 1000)))
            self.assertTrue(all(p['cpu'] == 9 for p in history))
            self.assertEqual(json.loads(path.read_text()), history)
            with patch.object(export.sysinfo, 'sys_chart_info', side_effect=[sample, {'cpu_usage': None}]), \
                 patch.object(export.time, 'sleep'):
                self.assertEqual(export._machine_chart_history(), history)
            self.assertEqual(json.loads(path.read_text()), history)

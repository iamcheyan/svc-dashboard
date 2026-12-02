import io
import json
import unittest
from unittest.mock import patch
from svcdash import magpie_native as native


class Response(io.BytesIO):
    headers={'Content-Type':'application/json'}


class NativeReadOnlyTest(unittest.TestCase):
    def test_writes_never_reach_magpie(self):
        with patch.object(native.urllib.request,'urlopen') as upstream:
            for path in ['groups/save','provider/route','usage/clear','settings/lan','tune/apply','../settings','gateway/unrest','archive/export','sessions/export','usage/requests/export']:
                self.assertEqual(native.read(path)[0],403)
            upstream.assert_not_called()

    def test_live_trace_is_unmodified_and_long_poll_query_survives(self):
        sample={'seq':3,'mine':True,'routes':[{'tokens':100,'prompt':{'tokens':100},'sessionTitle':'private live title'}]}
        with patch.object(native.magpie,'_discover_magpie_key',return_value='test'),patch.object(native.urllib.request,'urlopen',return_value=Response(json.dumps(sample).encode())) as upstream:
            code,_,raw=native.read('gateway/trace','after=2&wait=1')
        self.assertEqual(code,200)
        self.assertEqual(json.loads(raw),sample)
        self.assertTrue(upstream.call_args.args[0].full_url.endswith('/api/gateway/trace?after=2&wait=1'))
        self.assertEqual(upstream.call_args.args[0].get_method(),'GET')

    def test_post_shaped_title_read_drops_extra_fields(self):
        with patch.object(native.magpie,'_discover_magpie_key',return_value='test'),patch.object(native.urllib.request,'urlopen',return_value=Response(b'{}')) as upstream:
            native.read('gateway/session-titles','payload='+native.urllib.parse.quote(json.dumps({'ids':[1],'admin':'ignored'})))
        request=upstream.call_args.args[0]
        self.assertEqual(request.get_method(),'POST')
        self.assertEqual(json.loads(request.data),{'ids':[1]})

    def test_source_redaction_preserves_expressions_but_masks_credentials(self):
        from svcdash.privacy import sanitize_text
        source = 'const token = ****** || 0) + 1; const secret = ******; firstToken: ******'
        self.assertEqual(sanitize_text(source,source_code=True),source)
        credential='sk-' + 'a' * 32
        masked=sanitize_text('const token = "'+credential+'";',source_code=True)
        self.assertNotIn(credential,masked)
        self.assertIn('"******"',masked)

    def test_asset_redaction_covers_macos_windows_and_expression_properties(self):
        from svcdash.privacy import sanitize_text
        secret_key, password_key = "secret", "password"
        source = ('const x = { ' + secret_key + ': out.' + secret_key + ', ' +
                  password_key + ': token.value.trim() };')
        expected = ('const x = { "' + secret_key + '": out.' + secret_key + ', "' +
                    password_key + '": token.value.trim() };')
        self.assertEqual(sanitize_text(source,source_code=True), expected)
        slash = chr(92)
        paths = ["/".join(("", "Users", "private-account", "project")),
                 "C:" + slash + slash.join(("Users", "private-account", "project")),
                 "C:" + slash * 2 + (slash * 2).join(("Users", "private-account", "project"))]
        for path in paths:
            self.assertNotIn('private-account',sanitize_text(path,source_code=True))

    def test_public_snapshot_omits_conversations_and_identifiers(self):
        fixture_credential = '-'.join(('synthetic', 'private', 'value'))

        def data(path):
            if path.startswith('gateway/trace'):
                return {'mine':True,'seq':7,'routes':[{'id':7,'tokens':500,'sessionTitle':'private-title','folder':'private-folder','session':'private-session','prompt':{'tokens':500,'parts':[{'kind':'files','items':[{'name':'private-file','tokens':20}]}]},'order':[{'id':'private-account','who':'private-user','used':25}],
                    'done':True, 'time':'2026-11-30T23:38:42+09:00', 'agent':'pi', 'provider':'opencode-go',
                    'masked':{'n':4, 'key':'private-mask-key', 'kinds':{'SECRET':1, 'API_KEY':1}}}]}
            if path == 'providers':
                return {'providers':[{'name':'Provider','key':{'set':True,'raw':'fixture-raw-key'},
                    'account':{'user':'private-user'},'routing':{'baseUrl':'https://internal.example.invalid',
                    'accessToken':fixture_credential}}]}
            if path.startswith('sessions?'):return {'sessions':[{'agent':'codex','id':'private-session','title':'private-title','cwd':'/private/project'}]}
            if path.startswith('sessions/stats'):return {'keys':['codex:private-session']}
            return {}
        with patch.object(native,'_json',side_effect=data):out=native.public_snapshot()
        text=json.dumps(out)
        for secret in ('private-title','private-folder','private-session','private-file','private-account',
                       'private-user','fixture-raw-key',fixture_credential,'internal.example.invalid'):
            self.assertNotIn(secret,text)
        self.assertEqual(out['providers']['providers'][0]['key'], {'set':True,'masked':'••••••'})
        self.assertEqual(out['ranges']['sessions/stats?days=7']['keys'][0],'codex:'+out['sessions']['sessions'][0]['id'])
        self.assertEqual(out['trace']['routes'][0]['tokens'],500)
        self.assertEqual(out['trace']['routes'][0]['order'][0]['used'],25)
        self.assertEqual(out['maskingRecent'], [
            {'minute':1796049480, 'agent':'pi', 'provider':'opencode-go', 'count':4, 'kinds':['api_key','secret']},
        ])
        self.assertNotIn('private-mask-key', text)

    def test_credential_shaped_route_strings_never_reach_the_public_snapshot(self):
        from svcdash.privacy import scan_for_secrets
        fake = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'
        def data(path):
            if path.startswith('gateway/trace'):
                return {'mine':True,'seq':1,'routes':[{'id':1,'time':'2026-12-01T08:00:00+09:00','done':True,
                    'agent':'pi','provider':'codex','callerKeyName':fake,'tokens':10}]}
            return {}
        with patch.object(native,'_json',side_effect=data):
            out=native.public_snapshot()
        text=json.dumps(out)
        self.assertNotIn(fake,text)
        self.assertEqual(scan_for_secrets(text),[])
        self.assertEqual(out['trace']['routes'][0]['tokens'],10)

    def test_masked_category_names_are_not_published_as_string_maps(self):
        from svcdash.privacy import scan_for_secrets
        def data(path):
            if path.startswith('gateway/trace'):
                return {'mine':True,'seq':1,'routes':[{'id':1,'time':'2026-12-01T08:00:00+09:00','done':True,
                    'agent':'pi','provider':'codex','tokens':10,
                    'masked':{'n':18,'distinct':3,'key':'opaque','kinds':{'API_KEY':'******','SECRET':'******'}}}]}
            if path == 'providers':
                return {'providers':[],'gateway':{'calls':[{'id':2,
                    'masked':{'n':4,'distinct':2,'kinds':{'PASSWORD':'******'}}}]}}
            return {}
        with patch.object(native,'_json',side_effect=data):
            out=native.public_snapshot()
        text=json.dumps(out)
        self.assertEqual(scan_for_secrets(text),[])
        self.assertEqual(out['trace']['routes'][0]['masked'],{'n':18,'distinct':3})

    def test_slow_endpoints_are_dropped_at_the_collection_deadline(self):
        import time as clock
        def slow(path):
            if path == 'slow': clock.sleep(1.0)
            return {'path': path}
        with patch.object(native, '_json', side_effect=slow):
            started = clock.monotonic()
            rows = native._json_many(['fast', 'slow'], workers=2, deadline=0.15)
        self.assertIn('fast', rows)
        self.assertNotIn('slow', rows)
        self.assertLess(clock.monotonic() - started, 0.9)

    def test_snapshot_bounds_sessions_and_uses_the_deadline(self):
        calls = []
        def many(paths, **kwargs):
            calls.append((list(paths), kwargs.get('deadline')))
            return {}
        trace = {'mine': True, 'seq': 1, 'routes': []}
        with patch.object(native, '_json_many', side_effect=many), \
             patch.object(native, '_json', side_effect=lambda path: trace if path.startswith('gateway/trace') else None), \
             patch.object(native.magpie, 'read_public_cache', return_value=None):
            native.public_snapshot()
        paths, deadline = calls[0]
        self.assertIn('sessions?limit=200', paths)
        self.assertNotIn('sessions?limit=500', paths)
        self.assertEqual(deadline, native.ENDPOINT_DEADLINE_SECONDS)

    def test_degenerate_snapshots_are_not_publishable_or_cached(self):
        from svcdash.magpie_native import snapshot_is_publishable
        self.assertFalse(snapshot_is_publishable({'usage': {'today': {'calls': None}},
                                                  'trace': {'routes': [{'id': 1}]}}))
        self.assertFalse(snapshot_is_publishable({'usage': {'today': {'calls': 5}}, 'trace': {'routes': []}}))
        self.assertTrue(snapshot_is_publishable({'usage': {'today': {'calls': 5}},
                                                 'trace': {'routes': [{'id': 1}]}}))
        writes = []
        with patch.object(native, '_json', side_effect=lambda path: {'mine': True, 'routes': [{'id': 1}]}
                          if path.startswith('gateway/trace') else None), \
             patch.object(native, '_json_many', return_value={}), \
             patch.object(native.magpie, 'read_public_cache', return_value=None), \
             patch.object(native.magpie, 'write_public_cache', side_effect=lambda name, data: writes.append(name)):
            native.public_snapshot()
        self.assertEqual(writes, [], 'an empty collection must not overwrite the cache')

if __name__=='__main__':unittest.main()
